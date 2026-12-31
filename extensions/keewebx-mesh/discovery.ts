import { vaultRoot } from 'app/vault-sync-host';
import { seedBase, syncGrant } from './enrollment';
import { catalog, offerId, validName, type CatalogState, type DiscoveryRecovery, type HeartbeatEvent,
    type Offer, type VaultReportEvents } from '@keewebx/sync/catalog';
import { check } from '@keewebx/crypto';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import type { FileModel } from 'models/file-model';
import type { AppModel } from 'models/app-model';
import { canAccessDevices, clean, eligible, ownsVault, readSharedCopy } from './host';
import { deviceIdentity, devices, state, update, type Device } from './store';
import { rosterSync, type RosterChanged } from './roster-sync';
import type { OfflineVaults } from './offline-vaults';
import type { OwnershipExchange } from './ownership';
import { selfName } from './device-name';
import { RuntimeInfo } from 'const/runtime-info';
import manifest from './package.json';

// A device session can outlive any particular set of open vaults. Recompute
// identities from the current roots whenever the picker or a transfer needs them.
export async function matchOpenVaults(model: AppModel, peer: Device) {
    const matches = new Map<string, FileModel | null>();
    const byFile = new Map<FileModel, string>();
    for (const file of model.files) {
        if (!eligible(model, file)) continue;
        const id = await offerId(peer, vaultRoot(file));
        byFile.set(file, id);
        matches.set(id, matches.has(id) ? null : file);
    }
    return { matches, byFile };
}

export async function listShared(model: AppModel, peer: Device) {
    const files = new Map<string, FileModel>();
    const offers: Offer[] = [];
    const duplicates = new Set<string>();
    const deferred = new Set<string>();
    const { matches } = await matchOpenVaults(model, peer);
    for (const [id, file] of matches) {
        if (!file) { duplicates.add(id); continue; }
        files.set(id, file);
        if (!ownsVault(model, file)) continue;
        if (!clean(model, file)) { deferred.add(id); continue; }
        if (!(await state(file.id)).copyGrants?.some(g => g.key === peer.key && g.id === id)) continue;
        const name = file.name.replace(/\.kdbx$/i, '');
        if (validName(name)) offers.push({ id, name });
    }
    return { files, offers, duplicates, deferred };
}

export type DeferBackup = (stage: 'request' | 'receipt') => void;

interface CatalogHooks {
    current(): boolean;
    rosterChanged?: RosterChanged;
    ownership?: OwnershipExchange;
    offlineVaults?: OfflineVaults;
    vaultReports?: VaultReportEvents;
    editorPolicies?: VaultReportEvents;
    recovery?: DiscoveryRecovery;
    recentRelay?: () => boolean;
    idle?(): void;
    refreshRoster?(): void;
    pendingConnections?(waiting: boolean): void;
    negotiating?(): void;
    unreachable?(reason: 'relay' | 'peer'): void;
    timeout?(): void;
    heartbeat?(event: HeartbeatEvent, durationMs?: number): void;
    named?(name: string): Promise<void>;
    versioned?(version: string, meshVersion?: string): void;
    reading?(id: string, file: FileModel): DeferBackup | undefined;
    stored?(file: FileModel, head: string): void;
    listing(): void;
    deferred(ids: Set<string>): void;
    changed(state: CatalogState): void;
    received(offer: Offer, bytes: ArrayBuffer): void;
    closed(): void;
}

async function verifyPeer(device: Device, current: () => boolean) {
    const list = await devices();
    check(current() && list.some(d => d.key === device.key && d.secret === device.secret), 'removed');
}

interface SentCopy {
    file: FileModel;
    head: string;
    validate(): void;
    defer?: DeferBackup;
}

// Bind each offer to the local file and exact encrypted version sent on this
// channel. Another connection has its own bindings, even for the same device.
class CatalogFiles {
    private readonly sent = new Map<string, SentCopy>();

    constructor(private readonly model: AppModel, private readonly device: Device,
        private readonly hooks: CatalogHooks, private readonly current: () => boolean,
        private readonly local: Map<string, FileModel | null>,
        private readonly offline: ReturnType<OfflineVaults['session']> | undefined) {}

    async list() {
        const { model, device, hooks, local } = this;
        await verifyPeer(device, this.current);
        hooks.listing();
        const visible = await listShared(model, device);
        hooks.deferred(visible.deferred);
        // A newly unlocked vault can join a resident session. Preserve
        // the original binding if a second copy with the same root opens.
        for (const [id, file] of visible.files) {
            const previous = local.get(id);
            if (!previous || (previous.id === file.id &&
                (!previous.active || model.files.get(file.id) === file))) local.set(id, file);
        }
        return visible.offers.filter(offer => visible.files.get(offer.id) === local.get(offer.id));
    }

    async read(offer: Offer) {
        const { model, device, hooks, current, local } = this;
        const file = local.get(offer.id);
        check(file, 'inactive');
        // The request is already in flight. Grant restoration may finish
        // during the peer lookup, before any bytes have been read.
        const defer = hooks.reading?.(offer.id, file);
        try {
            await verifyPeer(device, current);
            check(local.get(offer.id) === file && clean(model, file), 'inactive');
            const { bytes: snapshot, head, validate } = await readSharedCopy(model, file, () => {
                check(current() && ownsVault(model, file) && file.name.replace(/\.kdbx$/i, '') === offer.name, 'no longer shared');
            });
            const id = await offerId(device, vaultRoot(file));
            const grant = await syncGrant(file, device);
            // Pin the exact bytes that leave the owner, even if the owner
            // edits again before the other device gets around to unlocking.
            await update(file.id, record => {
                validate();
                const permission = record.copyGrants?.find(g => g.key === device.key && g.id === id);
                check(permission && id === offer.id, 'no longer shared');
                if (!permission.sync) return;
                const peer = record.peers.find(p => p.key === device.key && p.secret === grant.secret);
                check(peer, 'not selected');
                seedBase(peer, snapshot, head);
            }, snapshot, undefined, validate);
            validate();
            if (hooks.stored) this.sent.set(id, { file, head, validate, defer });
            return snapshot;
        } catch (error) {
            if (current() && local.get(offer.id) === file && !clean(model, file)) defer?.('request');
            throw error;
        }
    }

    private validReceipt(copy: SentCopy) {
        // A draft or brief pause can outlive the receipt. Request fresh
        // proof when eligible again, never accept an invalidated receipt.
        if (this.current()) {
            try { copy.validate(); return true; } catch { /* Recheck below. */ }
        }
        if (!this.current() || !clean(this.model, copy.file)) copy.defer?.('receipt');
        return false;
    }

    stored(offer: Offer, head: string) {
        const copy = this.sent.get(offer.id);
        this.sent.delete(offer.id);
        if (!copy || copy.head !== head || !this.validReceipt(copy)) return;
        // Send the current sharing choice before the user sees the receipt
        // and can close the original browser. Revalidate after this async gap.
        const sentAccess = this.offline?.backedUp(offer.id, { fileId: copy.file.id, name: offer.name, head });
        const confirm = () => {
            if (this.validReceipt(copy)) this.hooks.stored?.(copy.file, head);
        };
        if (sentAccess) void sentAccess.then(confirm);
        else confirm();
    }

    received(offer: Offer, bytes: ArrayBuffer) {
        check(this.current() && !this.local.has(offer.id) &&
            !this.model.fileInfos.some(info => info.shareSource?.id === offer.id), 'already here');
        this.hooks.received(offer, bytes);
    }
}

export async function openCatalog(model: AppModel, transport: PairTransport, network: Network, device: Device, hooks: CatalogHooks) {
    const current = () => hooks.current() && canAccessDevices(model);
    await verifyPeer(device, current);
    const me = await deviceIdentity();
    const { matches: local } = await matchOpenVaults(model, device);
    const offline = hooks.offlineVaults?.session(device, me, current);
    const files = new CatalogFiles(model, device, hooks, current, local, offline);
    check(current(), 'inactive');
    return catalog(transport, me, network, device, {
        current, closed: hooks.closed, role: 'browser', interactive: device.kind !== 'headless',
        // A foreground browser should rediscover a resident backup service
        // promptly, even after the other browsers have been away for hours.
        maxDiscoveryMs: device.kind === 'headless' ? 90_000 : undefined,
        offline: offline?.events, vaultReports: hooks.vaultReports, editorPolicies: hooks.editorPolicies,
        deviceName: selfName(), named: hooks.named,
        deviceVersion: RuntimeInfo.version, componentVersion: manifest.version, versioned: hooks.versioned,
        roster: hooks.rosterChanged && rosterSync(me, device, current, hooks.rosterChanged, hooks.ownership,
            hooks.refreshRoster, offline?.rosterSent, hooks.pendingConnections,
            offer => model.fileInfos.find(info => info.shareSource?.id === offer)?.id),
        recentRelay: hooks.recentRelay, recovery: hooks.recovery, idle: hooks.idle, negotiating: hooks.negotiating, unreachable: hooks.unreachable,
        heartbeat: hooks.heartbeat, timeout: hooks.timeout,
        stored: hooks.stored && ((offer, head) => files.stored(offer, head)),
        list: () => files.list(),
        read: offer => files.read(offer),
        changed: hooks.changed,
        received: (offer, bytes) => files.received(offer, bytes)
    });
}
