import type { FileModel } from 'models/file-model';
import type { VaultReportEvents } from '@keewebx/sync/catalog';
import type { Device } from './store';
import { isRosterMember } from './device-groups';
import { describeAudience, readAudience, type Audience, type Recipient } from './vault-audience';

export interface ReportedMember {
    device: Device;
    head?: string;
    confirmed?: number;
}

interface BackupCatalog {
    ownerReports?(owner: Device, received?: ReadonlyMap<string, Audience>): void;
    missing(owner: Device, id: string, members: Audience['members']): boolean;
    recheck(fileId: string): void;
}

type Send = Parameters<VaultReportEvents['ready']>[0];
interface Channel {
    peer: Device;
    current(): boolean;
    send: Send;
    received: Map<string, Audience>;
    requested: Set<string>;
    checked: Set<string>;
    sent: Map<FileModel, { id: string; text?: string }>;
}

const encoder = new TextEncoder();
// JSON arrays describe the owner's current audience. A single zero byte
// requests a recheck without naming a node, a recipient or any new grants.
const recheck = 0;

// Transferring the Mesh role preserves an existing pairing, but a replacement
// pairing cannot inherit its reports. Admissions are checked against the latest
// directory when rendering, including introductions that arrive after a report.
function bound(channel: Channel, device: Device) {
    return channel.current() && channel.peer.secret === device.secret &&
        channel.peer.networkId === device.networkId && isRosterMember(device) && device.kind !== 'headless';
}

/** One read-only view per owner/recipient link. No indirect member can start a
 * replication, grant a share or supply a backup receipt through this channel. */
export class VaultReports {
    private readonly channels = new Map<string, Channel>();
    private readonly suspended = new WeakSet<FileModel>();
    private readonly tracked = new Set<FileModel>();
    private readonly pending = new Map<FileModel, AbortController>();

    constructor(private readonly read: (file: FileModel) => Promise<Recipient[]>, private readonly notify: () => void,
        private readonly online: (key: string) => boolean) {}

    members(id: string, owner: Device, directory: readonly Device[]): ReportedMember[] {
        const channel = this.channels.get(owner.key);
        const snapshot = channel?.received.get(id);
        if (!channel || !snapshot || !bound(channel, owner) || snapshot.ownerKey !== owner.ownerKey) return [];
        const live = this.online(owner.key);
        const members: ReportedMember[] = [];
        for (const device of directory) {
            const row = snapshot.members.get(device.key);
            if (!row || device.key === owner.key || !isRosterMember(device) || device.networkId !== owner.networkId ||
                device.ownerKey !== snapshot.ownerKey || row.admission !== device.admission) continue;
            members.push(live && device.kind !== 'headless' ?
                { device, head: row.head, confirmed: row.confirmed } : { device });
        }
        return members;
    }

    // Either the owner's report or the node's catalog can arrive first.
    // Only request once per shared vault per session, never on heartbeats.
    private checkBackup(link: Channel, id: string, audience: Audience, catalog: BackupCatalog) {
        if (!link.current() || link.requested.has(id) || !catalog.missing(link.peer, id, audience.members)) return;
        link.requested.add(id);
        void link.send(id, Uint8Array.of(recheck).buffer).catch(() => link.requested.delete(id));
    }

    nodeListed(catalog: BackupCatalog) {
        for (const link of this.channels.values()) {
            for (const [id, audience] of link.received) this.checkBackup(link, id, audience, catalog);
        }
    }

    session(peer: Device, current: () => boolean, catalog: BackupCatalog): VaultReportEvents | undefined {
        if (peer.kind === 'headless' || !isRosterMember(peer)) return;
        let link: Channel | undefined;
        return {
            ready: send => {
                if (!current()) return;
                catalog.ownerReports?.(peer);
                link = { peer, current, send, received: new Map(), sent: new Map(),
                    requested: new Set(), checked: new Set() };
                this.channels.set(peer.key, link);
                this.refresh();
            },
            message: (id, payload) => {
                if (!link || !current() || this.channels.get(peer.key) !== link) return;
                if (payload.byteLength === 1 && new Uint8Array(payload)[0] === recheck) {
                    if (link.checked.has(id)) return;
                    for (const [file, sent] of link.sent) {
                        if (sent.id !== id || !this.tracked.has(file) || this.suspended.has(file)) continue;
                        link.checked.add(id);
                        catalog.recheck(file.id);
                        break;
                    }
                    return;
                }
                if (!link.received.has(id) && link.received.size >= 128) return;
                const audience = readAudience(payload);
                if (audience.members.size) {
                    link.received.set(id, audience);
                    this.checkBackup(link, id, audience, catalog);
                } else {
                    link.received.delete(id);
                    link.requested.delete(id);
                }
                this.notify();
            },
            closed: () => {
                if (!link || this.channels.get(peer.key) !== link) return;
                this.channels.delete(peer.key);
                catalog.ownerReports?.(peer, link.received);
                if (link.received.size) this.notify();
            }
        };
    }

    reset() {
        for (const job of this.pending.values()) job.abort();
        this.pending.clear();
        this.tracked.clear();
        this.channels.clear();
    }

    suspend(file: FileModel) {
        this.suspended.add(file);
        this.pending.get(file)?.abort();
        this.pending.delete(file);
    }

    resume(file: FileModel) {
        this.suspended.delete(file);
        if (this.tracked.has(file) || [...this.channels.values()].some(c => c.sent.has(file))) this.schedule(file);
    }

    track(file: FileModel, shared: boolean) {
        if (shared) this.tracked.add(file);
        else if (!this.tracked.delete(file)) return;
        this.schedule(file);
    }

    refresh(file?: FileModel) {
        if (!file) {
            for (const active of this.tracked) this.schedule(active);
        } else if (this.tracked.has(file)) this.schedule(file);
    }

    // Coalesce changes from the same commit. A slow read or a frame queued
    // behind a transfer must never restore an earlier grant or confirmation.
    private schedule(file: FileModel) {
        this.pending.get(file)?.abort();
        this.pending.delete(file);
        if (this.suspended.has(file) || !this.channels.size) return;
        const job = new AbortController();
        this.pending.set(file, job);
        queueMicrotask(async () => {
            if (job.signal.aborted) return;
            try {
                const audience = this.tracked.has(file) ? await this.read(file).catch(() => []) : [];
                if (job.signal.aborted) return;
                const targets = new Map(audience.map(member => [member.device.key, member]));
                const writes = [];
                for (const [key, channel] of this.channels) {
                    if (!channel.current()) continue;
                    const target = targets.get(key);
                    if (target && bound(channel, target.device)) {
                        writes.push(this.publish(channel, file, target.id, describeAudience(target.device, audience), job.signal));
                    } else {
                        const previous = channel.sent.get(file);
                        if (previous) writes.push(this.publish(channel, file, previous.id, undefined, job.signal));
                    }
                }
                await Promise.all(writes);
            } finally {
                if (this.pending.get(file) === job) this.pending.delete(file);
            }
        });
    }

    private async publish(channel: Channel, file: FileModel, id: string, text: string | undefined, signal: AbortSignal) {
        const previous = channel.sent.get(file);
        if (text && previous?.id === id && previous.text === text) return;
        // Keep the target for withdrawal even when cancellation races delivery.
        // A cancelled send can resolve without dispatching a frame.
        const pending = { id };
        channel.sent.set(file, pending);
        try {
            await channel.send(id, encoder.encode(text ?? describeAudience(channel.peer, [])).buffer, signal);
        } catch {
            // On reconnect the new channel receives a complete snapshot.
            return;
        }
        if (signal.aborted || channel.sent.get(file) !== pending) return;
        if (text) channel.sent.set(file, { id, text });
        else {
            channel.sent.delete(file);
            channel.checked.delete(id);
        }
    }
}
