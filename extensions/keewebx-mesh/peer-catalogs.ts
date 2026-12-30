import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import { catalogTransferTimeoutMs, type CatalogState, type Offer } from '@keewebx/sync/catalog';
import { PeerRoster, type PeerAttempt, type PeerLink } from '@keewebx/sync/peer-roster';
import { openCatalog } from './discovery';
import { connectionLog } from './connection-log';
import { connectionCacheMs } from './connection-cache';
import { sameLink } from './device-groups';
import { LastSeen } from './last-seen';
import { DeviceVersions } from './device-versions';
import { VaultReports } from './vault-reports';
import { OfflineVaults } from './offline-vaults';
import { OwnershipExchange } from './ownership';
import type { RosterChanged } from './roster-sync';
import type { SessionPresence } from './member-state';
import { devices, recordDeviceActivity, type Device, type VaultState } from './store';

type Channel = Awaited<ReturnType<typeof openCatalog>>;
export type CatalogSession = Readonly<CatalogState & {
    request(offer: Offer): Promise<void>;
    cancel(): void;
}>;
interface Observer {
    changed(view?: CatalogSession): void;
    received(offer: Offer, bytes: ArrayBuffer): void;
}
interface CatalogLink extends PeerLink {
    device: Device;
    readonly pendingConnections: boolean;
    channel: Channel;
    reads: Map<string, { file: FileModel; database: FileModel['db']; stamp: number }>;
    deferred: Set<string>;
    awaitingUnlock?: string;
    refresh(id: string): void;
    withdraw(id: string): void;
    view?: CatalogSession;
}

interface Confirmation {
    database: FileModel['db'];
    stamp: number;
    head: string;
}

// Device presence belongs to the roster. This adapter binds each live
// connection to its offers, file receipts and optional UI observers.
export class PeerCatalogs {
    editorPolicies?: import('./editor-links').EditorLinks;
    private readonly roster: PeerRoster<Device, CatalogLink>;
    readonly offlineVaults: OfflineVaults = new OfflineVaults(() => {
        this.vaultReports.nodeListed(this.offlineVaults);
        this.notify();
    });
    readonly ownership = new OwnershipExchange(peer => {
        const active = this.roster.link(peer.key);
        return !!active && active.device.secret === peer.secret && this.status(peer.key) === 'online' &&
            active.channel.canTransferOwnership === true;
    }, key => this.refreshRoster(key), () => this.notify());
    private ignoreHintsThrough = 0;
    private readonly sightings = new LastSeen(recordDeviceActivity);
    private readonly versions = new DeviceVersions(recordDeviceActivity, () => this.notify());
    private observers = new Map<string, Observer>();
    private saved = new WeakMap<FileModel, { stamp: number; name: string; keys: Map<string, string> }>();
    private receipts = new WeakMap<FileModel, Map<string, Confirmation>>();

    constructor(private notify: () => void, connected: (key: string) => void,
        private named: (device: Device, name: string, current: () => boolean) => Promise<void>,
        readonly vaultReports: VaultReports, private rosterChanged?: RosterChanged) {
        this.roster = new PeerRoster<Device, CatalogLink>({
            role: 'browser', read: devices, changed: notify, connected,
            retry: (peerSlot, retryMs) => connectionLog.record('discovery.retry', { peerSlot, retryMs }),
            // Aliases are editable. Pairing and backup capabilities are fixed at the handshake.
            samePair: (a, b) => sameLink(a, b) && (a.kind === 'headless') === (b.kind === 'headless'),
            seen: (device, time) => this.sightings.observe(device, time, this.connectionPath(device)),
            stopped: key => {
                this.ownership.disconnected(key);
                this.sightings.flush();
                this.observers.get(key)?.changed();
            }
        });
    }

    private refreshRoster(key: string) {
        const link = this.roster.link(key);
        if (!link?.device.roster) return;
        void link.channel.refreshRoster().catch(() => {
            if (this.roster.link(key) === link) this.restart(key);
        });
    }

    broadcastRoster() {
        this.vaultReports.refresh();
        for (const link of this.roster.links()) this.refreshRoster(link.device.key);
    }

    rename(name: string) {
        for (const link of this.roster.links()) void link.channel.rename(name).catch(() => {});
    }

    status(key: string, detailed = false): SessionPresence {
        return detailed ? this.roster.activity(key) : this.roster.status(key);
    }
    pendingConnections(device: Device) {
        const link = this.roster.link(device.key);
        return !!link?.pendingConnections && sameLink(device, link.device);
    }
    connectionPath(device: Device) {
        const link = this.roster.link(device.key);
        if (link && sameLink(device, link.device) && this.status(device.key) === 'online') {
            return link.channel.connectionPath;
        }
    }
    recentPath(device: Device) { return this.sightings.recent(device, this.ignoreHintsThrough); }
    invalidateHints() { this.ignoreHintsThrough = Date.now(); }
    unconfirmed(key: string) { return this.roster.unconfirmed(key); }
    pause() {
        this.roster.cancelRefresh();
        for (const link of this.roster.links()) {
            if (this.status(link.device.key) === 'online') this.sightings.park(link.device, this.ignoreHintsThrough);
            if (link.view?.requested || link.awaitingUnlock) this.restart(link.device.key);
            else link.channel.pause();
        }
        this.sightings.flush();
    }
    resume() {
        for (const link of this.roster.links()) if (link.view?.ready) link.probe();
    }
    refresh(allowRetry: boolean) {
        this.invalidateHints();
        return this.roster.refresh(key => allowRetry && !this.roster.link(key)?.channel.pendingLocalOffer, connectionCacheMs);
    }
    lastSeen(device: Device) { return this.sightings.get(device); }
    onLastSeen(listener: () => void) { return this.sightings.subscribe(listener); }
    version(device: Device) { return this.versions.get(device); }
    meshVersion(device: Device) { return this.versions.meshVersion(device); }
    forgetActivity(key?: string) {
        this.sightings.forget(key);
        this.versions.forget(key);
    }
    wake(networkChanged = false, focusOnly = false) { this.roster.wake(networkChanged, focusOnly); }
    rescan() { this.roster.rescan(); }
    reset() {
        this.roster.reset();
        // A reset can follow a commit in another tab. The directory will
        // restore outstanding decisions and receipts for the next session.
        this.ownership.reset();
    }
    relabel(key: string) { this.roster.invalidate(key); }
    restart(key: string) { this.roster.restart(key); }
    retry(key: string) {
        const channel = this.roster.link(key)?.channel;
        if (channel?.pendingLocalOffer) return false;
        return this.roster.retry(key);
    }
    hold(key: string) { return this.roster.hold(key); }

    // Older peers have single-use listings. Only those peers need to stop
    // their session while a grant is being withdrawn.
    holdLegacy(key: string) {
        return this.roster.link(key)?.channel.canWithdraw ? undefined : this.hold(key);
    }

    refreshOffer(key: string, id: string) {
        this.roster.link(key)?.refresh(id);
    }

    withdrawOffer(key: string, id: string) {
        const link = this.roster.link(key);
        if (link?.channel.canWithdraw) link.withdraw(id);
    }

    confirmed(key: string, file: FileModel, head: string): boolean {
        const receipt = this.receipts.get(file)?.get(key);
        return !!head && receipt?.head === head && receipt.database === file.db && receipt.stamp === file.editSeq;
    }

    observe(device: Device, observer: Observer) {
        const { key } = device;
        const subscription = { ...observer };
        // A delivered offer is single-use. If the unlock was cancelled,
        // fetch a fresh grant on the next visit to this device's picker.
        if (this.roster.link(key)?.awaitingUnlock) this.restart(key);
        this.observers.set(key, subscription);
        observer.changed(this.roster.link(key)?.view);
        return () => {
            if (this.observers.get(key) !== subscription) return;
            this.observers.delete(key);
            // A queued import belongs to the panel that requested it.
            if (this.roster.link(key)?.view?.requested) this.restart(key);
        };
    }

    offeredName(key: string, id: string) {
        const view = this.roster.link(key)?.view;
        return view?.ready ? view.available.find(offer => offer.id === id)?.name : undefined;
    }

    accepted(key: string, id: string) {
        const link = this.roster.link(key);
        if (link?.awaitingUnlock === id) link.awaitingUnlock = undefined;
    }

    // Save notifications only wake a previously authorized listing. The
    // catalog still checks the actual pairing, root and grant at each read.
    track(file: FileModel, grants: VaultState['copyGrants']) {
        this.vaultReports.track(file, !!grants?.some(g => g.sync));
        const keys = new Map(grants?.map(grant => [grant.key, grant.id]));
        const previous = this.saved.get(file);
        this.saved.set(file, { stamp: file.editSeq, name: file.name, keys });
        for (const [key, id] of keys) {
            const link = this.roster.link(key);
            if (!link) continue;
            if (previous?.keys.get(key) === id && previous.name !== file.name) {
                this.replaceOffer(link, id);
                continue;
            }
            // The first listing reads grants directly. The runtime can finish
            // loading the same grant after Headless has requested its copy.
            const read = link.reads.get(id);
            if (read?.file === file && read.database === file.db && read.stamp === file.editSeq) continue;
            if (link.device.kind === 'headless' || previous?.keys.get(key) !== id) link.refresh(id);
        }
    }

    forgetGrant(file: FileModel, key: string) {
        this.vaultReports.refresh(file);
        this.receipts.get(file)?.delete(key);
        this.saved.get(file)?.keys.delete(key);
    }

    closedVault(file: FileModel) {
        this.vaultReports.track(file, false);
        const saved = this.saved.get(file);
        this.receipts.delete(file);
        this.saved.delete(file);
        if (!saved) return;
        for (const [key, id] of saved.keys) {
            const link = this.roster.link(key);
            if (link?.channel.canWithdraw) link.withdraw(id);
            else this.restart(key);
        }
    }

    added(file: FileModel, key: string, id: string) {
        this.vaultReports.track(file, true);
        this.receipts.get(file)?.delete(key);
        this.saved.get(file)?.keys.set(key, id);
        this.roster.link(key)?.refresh(id);
    }

    // A live offer pins its original name until consumed. A renamed vault
    // keeps the same identity but needs a fresh, revocable picker entry.
    private replaceOffer(link: CatalogLink, id: string) {
        if (!link.channel.canWithdraw) return this.restart(link.device.key);
        link.withdraw(id);
        link.refresh(id);
    }

    savedVersion(file: FileModel) {
        const saved = this.saved.get(file);
        if (!saved) return;
        const edited = saved.stamp !== file.editSeq;
        const renamed = saved.name !== file.name;
        saved.stamp = file.editSeq;
        saved.name = file.name;
        for (const [key, id] of saved.keys) {
            const link = this.roster.link(key);
            // The initial listing can race a draft. Once the vault is clean,
            // offer it even if cancelling the draft left the version unchanged.
            if (!link) continue;
            if (renamed) this.replaceOffer(link, id);
            else if (link.deferred.delete(id) || (edited && link.device.kind === 'headless')) link.refresh(id);
        }
    }

    tick(model: AppModel, transport: PairTransport, network: Network, allowed: () => boolean) {
        this.roster.tick(allowed, (device, attempt) => this.open(model, transport, network, device, attempt),
            key => {
                this.forgetActivity(key);
                for (const file of model.files) this.receipts.get(file)?.delete(key);
            });
    }

    private async open(model: AppModel, transport: PairTransport, network: Network,
        device: Device, attempt: PeerAttempt): Promise<CatalogLink> {
        const { key } = device;
        const { current, failed, peerSlot } = attempt;
        const opened = performance.now();
        const elapsed = () => ({ peerSlot, durationMs: performance.now() - opened });
        connectionLog.record('discovery.started', { peerSlot });
        if (device.kind === 'headless') connectionLog.record('peer.headless', { peerSlot });
        let link: CatalogLink | undefined;
        let listed = false;
        let pendingConnections = false;
        let importTimeout: number | undefined;
        const queued = new Set<string>();
        const reads: CatalogLink['reads'] = new Map();
        const deferred = new Set<string>();
        const refresh = (id: string) => {
            if (!current() || !link || (!listed && !link.channel.canWithdraw)) return;
            const { channel } = link;
            if (!link.view?.ready && typeof channel.refresh === 'function') queued.add(id);
            else if (channel.streaming) void channel.refresh(id).catch(failed);
            else this.restart(key);
        };
        const channel = await openCatalog(model, transport, network, device, {
            recovery: attempt.recovery,
            recentRelay: () => this.recentPath(device)?.path === 'relay',
            idle() {
                if (current()) connectionLog.record('discovery.idle', elapsed());
                attempt.idle();
            },
            offlineVaults: this.offlineVaults,
            editorPolicies: this.editorPolicies?.session(device, current),
            vaultReports: this.vaultReports.session(device, current, this.offlineVaults),
            ownership: this.ownership, refreshRoster: () => this.refreshRoster(key),
            pendingConnections: waiting => {
                if (!current() || waiting === pendingConnections) return;
                pendingConnections = waiting;
                this.notify();
            },
            current, rosterChanged: this.rosterChanged,
            negotiating() {
                if (current()) connectionLog.record('discovery.negotiating', elapsed());
                attempt.negotiating();
            },
            timeout() {
                if (current()) connectionLog.record('discovery.timeout', elapsed());
            },
            unreachable() {
                if (current()) connectionLog.record('discovery.unavailable', elapsed());
                failed();
            },
            heartbeat(event, durationMs) {
                if (current()) connectionLog.record(event === 'sleep_gap' ? 'peer.sleep_gap' :
                    `heartbeat.${event}`, { peerSlot, durationMs });
                attempt.heartbeat(event);
            },
            named: name => this.named(device, name, current),
            versioned: (version, meshVersion) => this.versions.reported(device, version, current, meshVersion),
            listing() { if (current()) listed = true; },
            deferred(ids) {
                // A refresh enumerates all vaults but publishes just one.
                // Keep other outstanding offers until each is retried or withdrawn.
                if (current()) for (const id of ids) deferred.add(id);
            },
            reading: device.kind === 'headless' ? (id, file) => {
                if (!current()) return;
                queued.delete(id);
                deferred.delete(id);
                const read = { file, database: file.db, stamp: file.editSeq };
                reads.set(id, read);
                connectionLog.record('snapshot.requested', { peerSlot });
                return stage => {
                    if (!link || this.roster.link(key) !== link || reads.get(id) !== read) return;
                    if (stage === 'request') {
                        // Cancel just this read before its rejection can tear
                        // down the authenticated channel and unrelated vaults.
                        if (!current() || !link.channel.canWithdraw || !link.channel.streaming) return;
                        void link.channel.withdraw(id).catch(failed);
                    } else if (read.database !== file.db || read.stamp !== file.editSeq) return;
                    deferred.add(id);
                    connectionLog.record('snapshot.deferred', { peerSlot });
                };
            } : undefined,
            stored: device.kind === 'headless' ? (file, head) => {
                if (!current()) return;
                const receipts = this.receipts.get(file) ?? new Map<string, Confirmation>();
                receipts.set(key, { database: file.db, stamp: file.editSeq, head });
                connectionLog.record('snapshot.confirmed', { peerSlot });
                this.receipts.set(file, receipts);
                this.notify();
            } : undefined,
            changed: state => {
                if (!current() || !link) return;
                const becameReady = state.ready && !link.view?.ready;
                const requested = state.requested;
                const cancel = () => {
                    if (requested && current() && link?.view?.requested === requested) this.restart(key);
                };
                // Other offers and heartbeat replies must never extend
                // the deadline for an outstanding import.
                if (requested !== link.view?.requested) {
                    clearTimeout(importTimeout);
                    if (requested) importTimeout = window.setTimeout(cancel, catalogTransferTimeoutMs);
                }
                link.view = { ...state, request: link.channel.request, cancel };
                this.observers.get(key)?.changed(link.view);
                if (becameReady) {
                    connectionLog.record('peer.online', elapsed());
                    attempt.ready();
                }
                else this.notify();
                if (state.ready) {
                    for (const id of queued) refresh(id);
                    queued.clear();
                }
            },
            received: (offer, bytes) => {
                if (!current() || !link) return;
                link.awaitingUnlock = offer.id;
                this.observers.get(key)?.received(offer, bytes);
            },
            closed() {
                if (current()) connectionLog.record(link?.view?.ready ? 'peer.disconnected' : 'peer.interrupted', elapsed());
                failed();
            }
        });
        link = {
            device, channel, refresh, reads, deferred,
            get pendingConnections() { return pendingConnections; },
            withdraw(id) {
                reads.delete(id);
                queued.delete(id);
                deferred.delete(id);
                void channel.withdraw(id).catch(failed);
            },
            probe: () => channel.probe(),
            stop() {
                clearTimeout(importTimeout);
                channel.stop();
            }
        };
        return link;
    }
}
