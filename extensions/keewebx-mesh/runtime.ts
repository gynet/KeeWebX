import { isWritableLocalVault, reconcileVaultName, vaultRoot } from 'app/vault-sync-host';
import { openedLocalHash, registerLocalSaves } from 'hooks/local-save';
import { prepareLocalRevision } from './revisions/local-save';
import { activityPort, selectHistory } from './revisions/activity-port';
import { isRosterMember } from './device-groups';
import { hasLocalVersions } from './revisions/snapshots';
import { recoverStagedParents } from './network/repair';
import { useEffect, useState } from 'preact/hooks';
import { getSessionAccess } from 'comp/app/session-access';
import { storageKey } from 'comp/settings/storage-namespace';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { check, hash, isDigest, nonce } from '@keewebx/crypto';
import { assertNetworkCurrent, Permissions } from '@keewebx/mesh';
import { createTurnGrant, type Network, type PairTransport, type TurnInput } from '@keewebx/p2p/transport';
import { offerId, ownerTag, type ShareSource } from '@keewebx/sync/catalog';
import { replicate, retryDelay, type Replication } from '@keewebx/sync/replication';
import { route } from '@keewebx/p2p/pairing';
import { allowed, canAccessDevices, clean, eligible, memberReviewStatus, ownsVault, recoveryGuard, vaultHost, reviewPlan } from './host';
import { MeshDependency } from './dependency';
import { MemberBackups } from './member-backups';
import { browserMembership } from './membership/registry';
import type { StorageTarget } from './revisions/destinations';
import { browserLabel, normalizeMemberName, type MemberLabel } from './member-state';
import { devicePairing, type DevicePairingEvents } from './device-pairing';
import { selfName, saveSelfName } from './device-name';
import { JoinCoordinator } from './join-coordinator';
import { saveJoinRequest } from './join-store';
import { vaultAudience } from './vault-audience';
import { VaultReports } from './vault-reports';
import { EditorLinks, editorSecret } from './editor-links';
import { PeerCatalogs } from './peer-catalogs';
import { connectionCacheMs } from './connection-cache';
import { connectionLog } from './connection-log';
import { beginLeave, finishLeave, hasMeshMembership, createDeviceNetwork, createMeshWithBackup, deviceDirectory, type DeviceDirectory,
    addDevice, assertDeviceLinks, findDevice, saveDeviceLabel, saveProposedName, cacheDb, Device, devices, removeDevice,
    deviceIdentity, Peer, grantSecret, state, stopGrants, update } from './store';
import type { networkSession } from './network/host';
import { observeOutbox } from './revisions/resume';
import type { ConnectionState } from './progress';
import { savedNetwork } from './services';
import { discoverySource, type DiscoverySource, readDiscoveryPreferences } from './discovery-preferences';
import { RemovalDelivery, type GrantCheck, type Disconnected } from './removals';
import { scope, enablePeer, seedBase, sourceDevice, syncGrant, trackImportedPeer } from './enrollment';

// Defer WebRTC until Mesh is enabled and the browser is online.
declare function require(module: '@keewebx/p2p/browser'): typeof import('@keewebx/p2p/browser');
declare function require(module: './revisions/publisher'): typeof import('./revisions/publisher');
declare function require(module: './network/host'): typeof import('./network/host');
const browserTransport: PairTransport = {
    get discovery() { return require('@keewebx/p2p/browser').trystero.discovery; },
    open: (...args) => require('@keewebx/p2p/browser').trystero.open(...args)
};

const preference = storageKey('deviceSync.v1');
const requestChange = storageKey('deviceSync.requests');
const rosterChange = storageKey('deviceSync.membership');
interface Link {
    file: FileModel;
    peer: Peer;
    status: ConnectionState;
    session?: Replication;
    savingReview?: boolean;
    failures?: number;
    retry?: number;
    timer?: number;
    stamp?: number;
    checkAfter?: number;
}
type VaultChange = 'add' | 'withdrawAll' | { withdraw: readonly string[]; offers?: boolean } | { review: Peer };
const preferences = () => readDiscoveryPreferences(() => localStorage.getItem(preference), value => localStorage.setItem(preference, value));

class Runtime {
    private current = preferences();
    private cancelPairing?: () => void;
    private networkManagement?: ReturnType<typeof networkSession>;
    private managementRequest = 0;
    private catalogTask = false;
    private membershipRevision = 0;
    private pauseNotSaved = false;
    get temporaryPause() { return this.pauseNotSaved; }
    get config() { return this.current; }
    get turn() { return this.current.network.turn; }
    private removals = new RemovalDelivery();
    readonly peerSessions: PeerCatalogs = new PeerCatalogs(() => this.notify(), key => {
        this.wakeFailedLinks(key);
        for (const link of this.links.values()) if (link.peer.key === key) this.reconcileName(link);
    },
        (device, name, current) => this.proposed(device, name, current),
        new VaultReports(file => this.audience(file), () => this.notify(), key => this.peerSessions.status(key) === 'online'),
        (revoked, removed, displayOnly) => {
            if (displayOnly) {
                this.directoryRevision++;
                this.peerSessions.broadcastRoster();
                this.notify();
                return;
            }
            if (removed) {
                this.peerSessions.forgetActivity();
                this.profileChanged();
                this.reset(false);
                this.tick();
                this.notify();
                return;
            }
            for (const key of revoked) {
                this.invalidateDeviceLink(key);
                this.peerSessions.relabel(key);
            }
            this.directoryRevision++;
            this.offlineVaults.changed();
            void this.joinRequests.reload();
            this.profileChanged();
            this.peerSessions.rescan();
            this.editors.refresh();
            this.peerSessions.broadcastRoster();
            this.tick();
            this.notify();
        });
    get offlineVaults() { return this.peerSessions.offlineVaults; }
    readonly joinRequests = new JoinCoordinator({
        transport: () => this.transport,
        enabled: () => !this.stopped && !this.exiting && this.config.enabled && canAccessDevices(this.model),
        connected: key => this.peerSessions.status(key) === 'online',
        network: () => this.config.network,
        changed: () => this.notify(),
        broadcast: () => {
            this.peerSessions.broadcastRoster();
            try { localStorage.setItem(requestChange, nonce()); } catch { /* Reload on focus. */ }
        },
        installed: key => this.deviceInstalled(key)
    });
    private permissions = new Permissions();
    private links = new Map<string, Link>();
    private generation = 0;
    private catalogEpoch = 0;
    private withdrawals = 0;
    private mutations = new WeakSet<FileModel>();
    private receiptVersions = new WeakMap<FileModel, number>();
    private disconnects = new Set<Disconnected>();
    onDisconnect(listener: Disconnected) {
        this.disconnects.add(listener);
        return () => { this.disconnects.delete(listener); };
    }
    private listeners = new Set<() => void>();
    private stopped = false;
    readonly dependency = new MeshDependency(
        () => this.config.enabled && !this.stopped && !this.exiting && canAccessDevices(this.model),
        () => hasMeshMembership()
    );
    private loading = new Map<FileModel, symbol>();
    private loaded = new Set<FileModel>();
    private readonly editors = new EditorLinks(
        () => this.loaded, file => this.model.fileInfos.get(file.id)?.shareSource,
        file => this.loaded.has(file) && this.active(file) && !this.mutations.has(file),
        (file, peers) => {
            if (!this.loaded.has(file) || !this.active(file) || this.mutations.has(file)) return;
            for (const link of this.links.values()) {
                if (link.file === file && link.peer.editor && !peers.some(p => p.key === link.peer.key &&
                    p.editor === link.peer.editor && !p.paused && !p.removed)) this.stopLink(link);
            }
            for (const peer of peers) if (peer.editor) this.connectPeer(file, peer);
            this.receiptVersions.set(file, (this.receiptVersions.get(file) ?? 0) + 1);
            this.notify();
        }, () => this.model.fileInfos);
    private checkedHistory = new WeakMap<FileModel, FileModel['db']>();
    private historyReads = new AbortController();
    private outboxes = new Map<FileModel, AbortController>();
    private index(file: FileModel, key: string) { return file.id + '/' + key; }
    private notify() { this.listeners.forEach(listener => listener()); }
    private readonly memberBackups: MemberBackups;
    constructor(private model: AppModel, readonly transport: PairTransport) {
        this.peerSessions.editorPolicies = this.editors;
        this.memberBackups = new MemberBackups(model, this.offlineVaults, () => this.notify(), (file, peer, review) => {
            if (review) {
                const link = this.links.get(this.index(file, peer));
                if (link) this.stopLink(link);
            }
            this.receiptVersions.set(file, (this.receiptVersions.get(file) ?? 0) + 1);
            this.peerSessions.vaultReports.refresh(file);
            this.notify();
        });
    }
    subscribe(fn: () => void) {
        this.listeners.add(fn);
        return () => { this.listeners.delete(fn); };
    }
    subscribeSelection(read: () => void) {
        let version = this.catalogEpoch;
        return this.subscribe(() => {
            if (version === this.catalogEpoch) return;
            version = this.catalogEpoch;
            read();
        });
    }
    status(file: FileModel, peer: Pick<Peer, 'key'>) {
        const link = this.links.get(this.index(file, peer.key));
        // A peer locking its vault is normal. Show a manual retry only once
        // the automatic retry cycle has finished.
        return link?.retry ? 'waiting' : link?.status;
    }
    // Existing copies can already contain a renamed database under an old
    // browser label. Both the editor receipt and owner catalog must agree;
    // either channel can become ready first.
    private reconcileName({ file, peer, status, stamp }: Link) {
        if (!peer.source || status !== 'confirmed' || stamp !== file.editSeq) return;
        const name = this.peerSessions.offeredName(peer.key, peer.source.id);
        if (name) reconcileVaultName(this.model, file, name);
    }

    private async audience(file: FileModel) {
        const owns = () => this.active(file) && ownsVault(this.model, file);
        if (!owns()) return [];
        const database = file.db, root = vaultRoot(file);
        const [record, directory] = await Promise.all([state(file.id), devices()]);
        const members = await vaultAudience(root, record, directory, peer => {
            const link = this.links.get(this.index(file, peer.key));
            return link?.status === 'confirmed' && link.stamp === file.editSeq && link.peer.secret === peer.secret &&
                link.peer.grantId === peer.grantId;
        });
        return owns() && database === file.db && root === vaultRoot(file) ? members : [];
    }
    retryFailed(file: FileModel, peer: Pick<Peer, 'key'>) {
        const link = this.links.get(this.index(file, peer.key));
        if (!link || link.status !== 'failed' || !this.active(file)) return;
        link.failures = 0;
        link.retry = Date.now();
        this.tick();
        this.notify();
    }
    refreshDevices(): Promise<void> {
        if (this.stopped || this.exiting || this.withdrawals || !this.config.enabled || !this.foreground() ||
            navigator.onLine === false || !canAccessDevices(this.model)) return Promise.resolve();
        const replies = this.peerSessions.refresh(!this.transport.discovery?.cooldownMs(this.config.network.relays));
        this.tick();
        this.notify();
        return replies;
    }
    retryDevice(key: string) {
        if (this.stopped || this.exiting || this.withdrawals || !this.config.enabled || document.hidden ||
            navigator.onLine === false || !canAccessDevices(this.model) ||
            this.transport.discovery?.cooldownMs(this.config.network.relays) || !this.peerSessions.retry(key)) return false;
        this.tick();
        this.notify();
        return true;
    }
    // A peer can return long after the vault's bounded retries have ended.
    // Schedule a fresh attempt on the normal clean-vault tick, without
    // treating device availability as confirmation of any particular save.
    private wakeFailedLinks(key?: string) {
        for (const link of this.links.values()) {
            if (link.status !== 'failed' || (key !== undefined && link.peer.key !== key)) continue;
            link.failures = 0;
            link.retry = Date.now();
        }
    }
    receiptVersion(file: FileModel) {
        return this.generation + '/' + (this.receiptVersions.get(file) ?? 0);
    }
    private replaceConfig(next: ReturnType<typeof preferences>) {
        const previous = this.turn;
        // Abort handlers run synchronously and must see the replacement.
        this.current = next;
        if (previous !== this.turn) previous?.revoke();
    }
    reloadPreferences() {
        this.pauseNotSaved = false;
        this.replaceConfig(preferences());
        this.refresh();
    }
    setRelayOnly(relayOnly: boolean) {
        const { enabled, network, discoverySource } = this.config;
        check(enabled && !this.stopped && !document.hidden && canAccessDevices(this.model) &&
            network.requestRelay && !network.turn, 'Hosted relay access required');
        if (!!network.relayOnly === relayOnly) return;
        // Reconfigure all sessions together. This choice cannot grant relay access.
        this.configure(true, { ...network, relayOnly }, discoverySource);
    }
    allowTurn(input: TurnInput) {
        check(this.config.enabled && !this.stopped && canAccessDevices(this.model), 'disabled by policy');
        const network = savedNetwork(this.config.network);
        check(input.kind === 'self-hosted' || input.kind === 'third-party', 'custom TURN required');
        const grant = createTurnGrant(input);
        grant.signal.addEventListener('abort', () => {
            if (this.turn === grant) this.directOnly();
        }, { once: true });
        this.replaceConfig({ ...this.config, network: { ...network, turn: grant } });
        this.refresh();
    }
    private forgetTurn() {
        const { relays, stun } = this.config.network;
        if (this.turn) this.replaceConfig({ ...this.config, network: { relays, stun } });
    }
    directOnly() {
        this.forgetTurn();
        this.refresh();
    }
    configure(enabled: boolean, network: Network, source?: DiscoverySource) {
        check(!enabled || allowed(this.model), 'disabled by policy');
        const next = { enabled, network: savedNetwork(network),
            discoverySource: source ?? (network === this.config.network ? this.config.discoverySource : undefined)
                ?? discoverySource(network) };
        try {
            localStorage.setItem(preference, JSON.stringify(next));
            this.pauseNotSaved = false;
            this.replaceConfig(next);
        } catch (error) {
            // A save while already paused is not a request to remove an existing opt-in.
            // Keep the previous addresses and let the editor retain the unsaved draft.
            if (!enabled && !this.config.enabled) throw error;
            this.replaceConfig({ ...next, enabled: false });
            // A full store can still allow deletion. Never leave the user
            // believing a previous opt-in was removed if storage is blocked.
            try {
                localStorage.removeItem(preference);
                this.pauseNotSaved = localStorage.getItem(preference) !== null;
            } catch {
                this.pauseNotSaved = true;
            }
            if (enabled) throw error;
        } finally {
            this.refresh();
        }
    }
    private foreground() { return !document.hidden && !this.switching; }
    active(file: FileModel) {
        return !this.stopped && this.config.enabled && this.foreground() && navigator.onLine !== false &&
            eligible(this.model, file);
    }
    async manageNetwork(onSkippedVault?: () => void) {
        const generation = this.generation;
        const request = ++this.managementRequest;
        const allowed = () => generation === this.generation && request === this.managementRequest &&
            this.config.enabled && !this.stopped &&
            !document.hidden && navigator.onLine !== false && canAccessDevices(this.model);
        this.networkManagement?.close();
        check(allowed(), 'network management unavailable');
        const [db, identity] = await Promise.all([cacheDb(), deviceIdentity()]);
        check(allowed(), 'network management unavailable');
        return this.networkManagement = require('./network/host').networkSession(db, {
            identity, allowed, transport: this.transport, network: this.config.network,
            localHistories: async () => {
                const histories = [];
                for (const file of this.model.files) {
                    if (!this.active(file)) continue;
                    if (!clean(this.model, file)) {
                        onSkippedVault?.();
                        continue;
                    }
                    const current = recoveryGuard(this.model, file, () => {
                        // An edit in one open vault must not interrupt other
                        // transfers. The immutable history never replaces edits.
                        check(allowed() && this.active(file), 'inactive history');
                    });
                    const vaultId = await scope(file);
                    current();
                    histories.push({ fileId: file.id, vaultId, current });
                }
                return histories;
            }
        });
    }
    get catalogBusy() { return this.catalogTask; }
    get membershipVersion() { return this.membershipRevision; }
    async withCatalog<T>(signal: AbortSignal, run: (session: ReturnType<typeof networkSession>) => Promise<T>,
        onSkippedVault?: () => void) {
        // Each device has its own panel, but the runtime owns one session.
        // Reserve it before the first asynchronous read to prevent supersession.
        signal.throwIfAborted();
        check(!this.catalogTask, 'catalog operation in progress');
        this.catalogTask = true;
        let session: ReturnType<typeof networkSession> | undefined;
        const stop = () => session?.close();
        try {
            this.notify();
            session = await this.manageNetwork(onSkippedVault);
            signal.throwIfAborted();
            signal.addEventListener('abort', stop, { once: true });
            return await run(session);
        } finally {
            signal.removeEventListener('abort', stop);
            stop();
            if (this.networkManagement === session) this.networkManagement = undefined;
            this.catalogTask = false;
            this.notify();
        }
    }
    finishCatalog(id: string, signal: AbortSignal) {
        return this.withCatalog(signal, async session => {
            await session.finish(id);
            // Refresh catalog controls without interrupting live vault sync.
            this.membershipRevision++;
            await session.discard(id);
        });
    }
    repairHistory(peer: string, signal: AbortSignal) {
        let skipped = 0;
        return this.withCatalog(signal, async session => {
            const network = await session.open();
            check(network, 'network not open');
            const result = await session.catalog(peer, 'with-history');
            return result && { ...result, skipped };
        }, () => { skipped++; });
    }
    // A grant belongs to one vault. Changing that vault's storage must not
    // tear down authenticated sessions or clear receipts for its siblings.
    private detachVault(file: FileModel, retained?: Link) {
        this.memberBackups.detach(file);
        this.catalogEpoch++;
        this.loading.delete(file);
        this.loaded.delete(file);
        this.outboxes.get(file)?.abort();
        this.outboxes.delete(file);
        this.receiptVersions.set(file, (this.receiptVersions.get(file) ?? 0) + 1);
        for (const [key, link] of this.links) {
            if (link.file !== file || link === retained) continue;
            this.links.delete(key);
            this.permissions.revoke(file.id, link.peer.key);
            clearTimeout(link.timer);
            void link.session?.close();
        }
    }
    private holdReview(file: FileModel, peer: Peer) {
        const link = this.links.get(this.index(file, peer.key));
        if (link?.file !== file || link.status !== 'review' || !link.session ||
            !peer.grantId || peer.grantId !== link.peer.grantId || peer.secret !== link.peer.secret) return;
        link.savingReview = true;
        return link;
    }
    private async changeVault(file: FileModel, action: VaultChange, change: () => Promise<void | Peer[]>) {
        check(!this.mutations.has(file), 'vault change in progress');
        this.mutations.add(file);
        this.peerSessions.vaultReports.suspend(file);
        if (action === 'withdrawAll') {
            this.withdrawals++;
            // Other loaded vaults keep their selections and republish to new links.
            this.peerSessions.vaultReports.track(file, false);
            this.peerSessions.reset();
        }
        const review = typeof action === 'object' && 'review' in action;
        const releases = typeof action === 'object' && 'withdraw' in action ?
            action.withdraw.map(key => action.offers ? this.peerSessions.holdLegacy(key) : this.peerSessions.hold(key)) : [];
        let added: Peer[] | void = undefined;
        let held: Link | undefined;
        let committed = false;
        try {
            if (action === 'add') {
                // Invalidate an unfinished selection read. Fully loaded vaults
                // keep their sessions, receipts and storage queues.
                this.catalogEpoch++;
                this.loading.delete(file);
            } else {
                // Only the idle review channel can survive. Block exchanges
                // until the decision and its recovery copy have committed.
                if (review) held = this.holdReview(file, action.review);
                this.detachVault(file, held);
            }
            added = await change();
            committed = true;
            if (!review) this.removals.wake();
        } finally {
            this.mutations.delete(file);
            this.peerSessions.vaultReports.resume(file);
            for (const release of releases) release?.();
            if (action === 'withdrawAll') this.withdrawals--;
            if (held && this.links.get(this.index(file, held.peer.key)) === held) {
                delete held.savingReview;
                if (committed && held.status === 'review' && this.active(file) && clean(this.model, file)) {
                    held.session?.resolved();
                } else this.detachVault(file);
            }
            if (added) {
                this.receiptVersions.set(file, (this.receiptVersions.get(file) ?? 0) + 1);
                // connectPeer refuses to run during a mutation. Open each
                // committed editor only after releasing this vault's lock.
                if (this.loaded.has(file) && this.active(file)) {
                    for (const peer of added) this.connectPeer(file, peer);
                }
            }
            this.catalogEpoch++;
            this.tick();
            this.editors.refresh();
            this.notify();
        }
    }
    private reset(resetNotices = true) {
        this.cancelPairing?.();
        this.suspendTransfers(resetNotices);
    }
    private switching?: { since: number; timer: number };
    private clearSwitch() {
        if (!this.switching) return;
        clearTimeout(this.switching.timer);
        this.switching = undefined;
    }
    // Re-read grants on resume. Each editor stops independently of the
    // other editors and the node's versioned backup receipt.
    private parkEditor(link: Link) {
        this.loaded.delete(link.file);
        this.stopLink(link);
    }
    private parkConnections() {
        if (this.switching) return;
        const since = Date.now();
        const timer = window.setTimeout(() => {
            if (this.switching?.timer !== timer) return;
            this.suspendTransfers();
            this.notify();
        }, connectionCacheMs);
        this.switching = { since, timer };
        // Guards stay closed while hidden. Preserve discovery and idle links,
        // never a pending import, active exchange or privileged operation.
        this.peerSessions.pause();
        this.memberBackups.pause();
        this.joinRequests.reset();
        this.managementRequest++;
        this.networkManagement?.close();
        this.networkManagement = undefined;
        this.removals.reset();
        this.historyReads.abort();
        this.historyReads = new AbortController();
        this.checkedHistory = new WeakMap();
        this.catalogEpoch++;
        this.loading.clear();
        for (const link of this.links.values()) {
            if (link.status !== 'confirmed' || link.stamp !== link.file.editSeq || link.savingReview) {
                this.parkEditor(link);
            }
        }
        for (const [file, outbox] of this.outboxes) {
            outbox.abort();
            this.loaded.delete(file);
        }
        this.outboxes.clear();
    }
    private suspendTransfers(resetNotices = true) {
        this.clearSwitch();
        this.memberBackups.reset();
        this.joinRequests.reset();
        this.generation++;
        this.historyReads.abort();
        this.historyReads = new AbortController();
        this.checkedHistory = new WeakMap();
        this.networkManagement?.close();
        this.networkManagement = undefined;
        this.catalogEpoch++;
        this.peerSessions.reset();
        this.peerSessions.vaultReports.reset();
        this.permissions.suspend();
        if (resetNotices) this.removals.reset();
        for (const link of this.links.values()) {
            clearTimeout(link.timer);
            void link.session?.close();
        }
        this.links.clear();
        for (const outbox of this.outboxes.values()) outbox.abort();
        this.outboxes.clear();
        this.editors.reset();
        this.loaded.clear();
        this.loading.clear();
    }
    refresh() {
        this.dependency.refresh();
        this.reset();
        this.tick();
        this.notify();
    }
    private nameRevision = 0;
    private directoryRevision = 0;
    private exiting = false;
    private profileChanged() {
        this.dependency.refresh();
        // A signal only. Other tabs must re-read their own committed profile.
        try { localStorage.setItem(rosterChange, nonce()); } catch { /* Rescan on focus. */ }
    }
    get deviceSetupActive() { return !!this.cancelPairing; }
    async createNetwork(legacy?: DeviceDirectory) {
        const generation = this.generation;
        const current = () => generation === this.generation && !this.exiting && this.config.enabled &&
            !this.stopped && canAccessDevices(this.model);
        check(current(), 'inactive');
        if (legacy) {
            await createMeshWithBackup(legacy, current);
            // Membership changed but the original backup link is still live.
            this.directoryRevision++;
            this.offlineVaults.changed();
            void this.joinRequests.reload();
            this.profileChanged();
            this.peerSessions.rescan();
            this.notify();
        } else {
            await createDeviceNetwork(current);
            this.profileChanged();
            this.refresh();
        }
    }
    async leaveNetwork(directory: DeviceDirectory) {
        check(!this.exiting && canAccessDevices(this.model), 'exit unavailable');
        this.exiting = true;
        this.dependency.refresh();
        this.reset();
        const generation = this.generation;
        const current = () => canAccessDevices(this.model) && generation === this.generation;
        try {
            const pending = await beginLeave(directory, current);
            this.peerSessions.forgetActivity();
            this.profileChanged();
            check(current(), 'exit interrupted');
            await finishLeave(pending, current);
        } finally {
            this.exiting = false;
            this.profileChanged();
            this.refresh();
        }
    }
    // Presence and transfer progress do not invalidate a device list read.
    // A session reset (including a local or remote unpair) always does.
    get deviceListVersion() { return this.generation + '/' + this.directoryRevision + '/' + this.nameRevision; }
    get deviceNameVersion() { return this.nameRevision; }
    renameSelf(value: string) {
        const name = saveSelfName(value);
        this.nameRevision++;
        this.notify();
        // The saved name will also travel with the next handshake. A peer
        // leaving during this broadcast must not undo a local edit.
        this.peerSessions.rename(name);
        this.peerSessions.broadcastRoster();
        for (const link of this.links.values()) void link.session?.rename?.(name).catch(() => {});
        return name;
    }
    async proposed(device: Device, name: string, current: () => boolean) {
        if (!current()) return;
        const changed = await saveProposedName(device, name, current);
        if (changed && current()) {
            this.nameRevision++;
            this.notify();
        }
    }
    async labelDevice(device: Device, label: MemberLabel) {
        const generation = this.generation;
        const current = () => generation === this.generation && !this.stopped && canAccessDevices(this.model);
        check(current(), 'locked');
        const change = 'name' in label ? { name: normalizeMemberName(label.name) } :
            { kind: browserLabel(device.kind, label.kind) };
        await saveDeviceLabel(device, change, current);
        if (!current()) return;
        if ('name' in change) this.nameRevision++;
        else this.directoryRevision++;
        this.notify();
    }
    async revoke(device: Device) {
        check(canAccessDevices(this.model), 'locked');
        const generation = this.generation;
        const release = this.peerSessions.hold(device.key);
        try {
            await removeDevice(device, () => generation === this.generation && canAccessDevices(this.model));
            this.memberLeft(device.key);
        } finally {
            release();
            this.tick();
            this.notify();
        }
    }
    private memberLeft(key: string, resetNotices = true) {
        this.invalidateDeviceLink(key, resetNotices);
        this.peerSessions.relabel(key);
        this.directoryRevision++;
        void this.joinRequests.reload();
        this.profileChanged();
        this.peerSessions.broadcastRoster();
        this.removals.wake();
    }
    catalogVersion() { return this.catalogEpoch; }
    async shareHistory(file: FileModel, enabled: boolean) {
        const generation = this.generation, id = file.id, root = vaultRoot(file);
        const current = recoveryGuard(this.model, file, () => {
            check(generation === this.generation && ownsVault(this.model, file) && vaultRoot(file) === root, 'vault changed');
            if (enabled) check(this.active(file) && clean(this.model, file), 'inactive');
        });
        check(!this.mutations.has(file), 'grant change in progress');
        this.mutations.add(file);
        try {
            await selectHistory(id, root, await scope(file), enabled, current);
            current();
            for (const link of this.links.values()) {
                if (link.file === file) link.session?.historyChanged?.();
            }
        } finally {
            this.mutations.delete(file);
            this.tick();
        }
    }
    async allowCopies(file: FileModel, devices: readonly Device[], enabled: boolean, revoke: readonly Device[] = []) {
        const members = [...devices, ...revoke];
        const keys = new Set(members.map(device => device.key));
        const granting = new Set(enabled ? devices.map(device => device.key) : []);
        const withdrawing = [...keys].filter(key => !granting.has(key));
        check(keys.size && keys.size === members.length, 'invalid selection');
        // Withdraw live permissions before awaiting storage. A single vault
        // transaction commits the entire selection, including removal notices.
        return this.changeVault(file, withdrawing.length ? { withdraw: withdrawing, offers: true } : 'add', async () => {
            // Catalog updates are global UI notifications. Only a session
            // change or a change to this vault invalidates this transaction.
            const generation = this.generation;
            const fileId = file.id, database = file.db;
            const loaded = this.loaded.has(file);
            const sameVault = () => generation === this.generation && file.id === fileId &&
                file.db === database && this.loaded.has(file) === loaded;
            const root = vaultRoot(file);
            const current = () => {
                check(sameVault() && eligible(this.model, file) &&
                    vaultRoot(file) === root, 'vault changed');
                if (granting.size) check(ownsVault(this.model, file) && this.active(file) && clean(this.model, file), 'inactive');
            };
            const grants = await Promise.all(members.map(async device => ({
                id: await offerId(device, root), grant: await syncGrant(file, device)
            })));
            const added: Peer[] = [];
            current();
            // Cancel a pending payload before the grant transaction can
            // yield. A failed commit republishes only still-authorized offers.
            for (const { id, grant } of grants) {
                if (!granting.has(grant.key)) this.peerSessions.withdrawOffer(grant.key, id);
            }
            try {
                await update(fileId, (record, store, read) => {
                    current();
                    assertDeviceLinks(store, read, members);
                    const retained = (record.copyGrants ?? []).filter(g => !keys.has(g.key));
                    for (const { id, grant } of grants) {
                        const { key } = grant;
                        if (granting.has(key)) {
                            retained.push({ key, id, sync: true });
                            added.push(enablePeer(record, store, grant));
                        } else if (record.copyGrants?.some(g => g.key === key && g.sync && g.id === id)) {
                            const peer = record.peers.find(p => p.key === key && p.secret === grant.secret);
                            if (peer) stopGrants(store, fileId, record, grant.scope, peer);
                        }
                    }
                    record.copyGrants = retained;
                    if (members.some(d => !granting.has(d.key) && isRosterMember(d) && d.kind !== 'headless')) {
                        delete record.historyShare;
                    }
                }, undefined, undefined, current);
            } catch (error) {
                if (sameVault()) {
                    for (const { id, grant } of grants) {
                        if (!granting.has(grant.key)) this.peerSessions.refreshOffer(grant.key, id);
                    }
                }
                throw error;
            }
            this.offlineVaults.changed();
            if (!sameVault()) return;
            for (const { id, grant } of grants) {
                if (granting.has(grant.key)) this.peerSessions.added(file, grant.key, id);
                else this.peerSessions.forgetGrant(file, grant.key);
            }
            if (granting.size) return added;
        });
    }
    // Called only for a newly received file, after a successful user unlock.
    // Never re-enable a paused/removed grant merely by reopening a stored copy.
    async acceptCopy(file: FileModel, source: ShareSource, bytes: ArrayBuffer) {
        const access = getSessionAccess(this.model), epoch = access.epoch;
        const root = vaultRoot(file);
        const device = await sourceDevice(source, root, await devices());
        const grant = await syncGrant(file, device);
        const head = await hash(bytes);
        const current = () => {
            const info = this.model.fileInfos.get(file.id);
            check(access.isCurrent(epoch) && this.config.enabled && eligible(this.model, file) &&
                vaultRoot(file) === root && info?.shareSource?.id === source.id &&
                info.shareSource.owner === source.owner, 'stale import');
        };
        const installed = await devices();
        check(installed.some(d => d.key === device.key && d.secret === device.secret), 'stale pairing');
        await update(file.id, (record, store, read) => {
            current();
            assertDeviceLinks(store, read, [device]);
            check(!record.peers.length && !record.copyGrants?.length && !record.storageGrants?.length, 'existing selection');
            const peer = enablePeer(record, store, grant);
            seedBase(peer, bytes, head);
            trackImportedPeer(store, read, file.id, record, peer, source);
        }, bytes, undefined, current);
        this.peerSessions.accepted(device.key, source.id);
        this.detachVault(file);
        this.tick();
        this.notify();
    }
    async pauseVault(file: FileModel) {
        const access = getSessionAccess(this.model), epoch = access.epoch;
        const current = () => access.state === 'open' && access.isCurrent(epoch) &&
            this.model.files.get(file.id) === file && file.active;
        check(current(), 'inactive');
        await this.changeVault(file, 'withdrawAll', async () => {
            const vault = await scope(file);
            await update(file.id, (record, store) => {
                check(current(), 'inactive');
                stopGrants(store, file.id, record, vault);
                delete record.copyGrants;
            });
        });
    }
    pause(file: FileModel, peer: Peer) {
        return this.changePeer(file, { peer });
    }
    share(file: FileModel, device: Device, enabled: boolean) {
        return this.changePeer(file, { device, enabled });
    }
    async changeStorageTarget(file: FileModel, device: Device, target: StorageTarget) {
        const { key, checkpoint, selected } = target;
        const generation = this.generation;
        const fileId = file.id, database = file.db;
        // Selecting storage needs no connection. Cancelling a selection is
        // also available while the global switch has detached the runtime.
        const current = recoveryGuard(this.model, file, () => {
            check(generation === this.generation && ownsVault(this.model, file) &&
                canAccessDevices(this.model), 'vault changed');
            if (!selected) check(!this.stopped && this.config.enabled && clean(this.model, file), 'inactive');
        });
        const [db, vaultId, directory, owner] = await Promise.all([cacheDb(), scope(file), devices(), deviceIdentity()]);
        current();
        check(key === device.key && directory.some(d => d.key === key && d.secret === device.secret), 'stale pairing');
        check(checkpoint.vaultId === vaultId && checkpoint.ownerKey === owner.publicKey, 'stale destination');
        const registry = browserMembership(db, fileId, vaultId, owner.publicKey, current);
        check(!this.mutations.has(file), 'grant change in progress');
        this.mutations.add(file);
        // A storage change must not restart live editing or unrelated catalogs.
        const previous = selected && this.outboxes.get(file);
        previous?.abort();
        try {
            if (selected) {
                check(selected.key === key && await registry.deselect(selected), 'stale destination');
            } else {
                await registry.select(owner.publicKey, key, checkpoint);
            }
        } finally {
            this.mutations.delete(file);
            if (previous && this.outboxes.get(file) === previous) this.outboxes.delete(file);
            if (generation === this.generation && file.id === fileId && file.db === database &&
                this.loaded.has(file) && this.active(file)) {
                this.resumeOutbox(db, file, vaultId);
            }
        }
    }
    private changePeer(file: FileModel, target: { peer: Peer } | { device: Device; enabled: boolean }) {
        const enabled = 'device' in target && target.enabled;
        const key = 'device' in target ? target.device.key : target.peer.key;
        return this.changeVault(file, enabled ? 'add' : { withdraw: [key] }, async () => {
            const generation = this.generation;
            const installed = await devices();
            const device = 'device' in target ? target.device : installed.find(d => d.key === target.peer.key);
            check(device, 'device removed');
            const grant = await syncGrant(file, device);
            // A conflict dialog may still refer to an earlier pairing with this key.
            if ('peer' in target) check(target.peer.secret === grant.secret, 'stale pairing');
            const source = this.model.fileInfos.get(file.id)?.shareSource;
            if (enabled && source) check(source.owner === await ownerTag(device, source.id), 'not the source device');
            let selected: Peer | undefined;
            await update(file.id, (record, store) => {
                check(generation === this.generation && eligible(this.model, file) &&
                    installed.some(d => d.key === device.key && d.secret === device.secret), 'stale device');
                const existing = record.peers.find(p => p.key === device.key);
                if (enabled) {
                    check(this.model.fileInfos.get(file.id)?.shareSource === source, 'vault changed');
                    check(!source || !existing?.removed, 'withdrawn copy');
                    check(this.active(file) && clean(this.model, file), 'stale grant');
                    selected = enablePeer(record, store, grant);
                } else if (existing) {
                    check(existing.secret === grant.secret, 'invalid device');
                    if ('peer' in target) check(existing.grantId === target.peer.grantId, 'stale grant');
                    stopGrants(store, file.id, record, grant.scope, existing);
                    if (isRosterMember(device) && device.kind !== 'headless') delete record.historyShare;
                    record.copyGrants = record.copyGrants?.filter(g => g.key !== device.key || !g.sync);
                }
            });
            if (selected) return [selected];
        });
    }
    keepLocal(file: FileModel, peer: Peer, expected: string) {
        return this.changeVault(file, { review: peer }, async () => {
            const generation = this.generation;
            const current = () => check(this.active(file) && generation === this.generation, 'changed');
            await vaultHost(this.model, file, peer, current, true).keepLocal(expected);
        });
    }
    resolve(file: FileModel, peer: Peer, expected: string, picks: ('local' | 'remote')[]) {
        return this.changeVault(file, { review: peer }, async () => {
            const generation = this.generation;
            const current = () => check(this.active(file) && generation === this.generation && clean(this.model, file), 'changed');
            const host = vaultHost(this.model, file, peer, current, true);
            const local = await host.read();
            check(local.head === expected && local.pending === peer.pendingHead, 'changed');
            const plan = await reviewPlan(this.model, file, peer, local, current, picks);
            current();
            const merged = await plan.apply();
            current();
            await host.install(local, merged);
        });
    }
    private invalidateDeviceLink(key: string, resetNotices = true) {
        this.peerSessions.forgetActivity(key);
        // Invalidate reads of the old grants without restarting live channels
        // for other devices or cancelling this pairing's final receipt.
        this.catalogEpoch++;
        this.loading.clear();
        for (const link of this.links.values()) {
            if (link.peer.key === key) this.stopLink(link);
        }
        for (const file of this.model.files) {
            this.peerSessions.forgetGrant(file, key);
            this.receiptVersions.set(file, (this.receiptVersions.get(file) ?? 0) + 1);
        }
        if (resetNotices) this.removals.reset();
    }
    private deviceInstalled(key: string) {
        this.directoryRevision++;
        this.profileChanged();
        this.peerSessions.relabel(key);
        this.peerSessions.rescan();
        this.peerSessions.broadcastRoster();
        this.removals.wake();
        this.notify();
    }
    async startDeviceSetup(invitation: string | undefined, events: DevicePairingEvents) {
        const generation = this.generation;
        const active = () => !this.exiting && !this.stopped && this.config.enabled && canAccessDevices(this.model);
        check(active() && events.current() && !document.hidden && navigator.onLine !== false, 'inactive');
        this.cancelPairing?.();
        const { network } = await deviceDirectory();
        check(generation === this.generation && active() && events.current() &&
            network.phase !== 'leaving', 'inactive pairing');
        // A member can only stage a request, regardless of which side shows the QR.
        const memberInvite = network.role === 'member';
        check(events.showJoinCode ? network.phase === 'detached' && invitation === undefined :
            network.phase === 'detached' ? invitation !== undefined : network.role === 'owner' || memberInvite,
            'invitation not allowed');
        const attempt = devicePairing({
            transport: this.transport, network: this.config.network, name: selfName(), active,
            membership: { networkId: network.networkId, ownerKey: network.ownerKey }, memberInvite,
            async verify() {
                assertNetworkCurrent(network, (await deviceDirectory()).network);
                check(active(), 'pairing stopped');
            },
            saveRequest: async (request, valid) => {
                const me = await deviceIdentity();
                await saveJoinRequest(request, me.publicKey, () => active() && valid());
            },
            identity: deviceIdentity, devices: {
                find: findDevice,
                commit: (device, current, previous, action) => addDevice(device, current, previous, network, action)
            },
            installed: (device, replaced) => {
                if (replaced) this.invalidateDeviceLink(device.key);
                // A final receipt can be interrupted after persistence. Always
                // invalidate stale discovery reads when the pairing commits.
                this.deviceInstalled(device.key);
            },
            ended: () => {
                if (this.cancelPairing === attempt.cancel) {
                    this.cancelPairing = undefined;
                    this.notify();
                }
            }
        }, {
            ...events,
            paired: device => {
                events.paired(device);
                this.tick();
                this.notify();
            }
        });
        this.cancelPairing = attempt.cancel;
        return attempt.start(invitation);
    }
    // Resume only previously staged history. Live peers never populate this
    // queue, and an empty queue must not open a publisher.
    private resumeOutbox(db: IDBDatabase, file: FileModel, vaultId: string) {
        if (this.outboxes.has(file)) return;
        const fileId = file.id, root = vaultRoot(file);
        const controller = new AbortController();
        const { signal } = controller;
        const current = () => check(!signal.aborted && this.active(file) && ownsVault(this.model, file) &&
            file.id === fileId && vaultRoot(file) === root, 'inactive outbox');
        this.outboxes.set(file, controller);
        observeOutbox(db, fileId, vaultId, signal, async key => {
            current();
            const peer = (await devices()).find(device => device.key === key);
            current();
            check(peer, 'unknown destination');
            const identity = await deviceIdentity();
            current();
            const publisher = await require('./revisions/publisher').browserRevisionPublisher(db, fileId,
                identity.publicKey, {
                    vaultId, identity, peer, signal, transport: this.transport, network: this.config.network
                }, current);
            current();
            await publisher.wake();
        });
    }
    private stopLink(link: Link) {
        const { file, peer } = link;
        const key = this.index(file, peer.key);
        if (this.links.get(key) !== link) return;
        this.links.delete(key);
        this.permissions.revoke(file.id, peer.key);
        clearTimeout(link.timer);
        void link.session?.close();
    }
    private connectPeer(file: FileModel, peer: Peer) {
        const key = this.index(file, peer.key);
        if (this.mutations.has(file) || peer.paused || peer.removed || this.links.has(key)) return;
        const link: Link = { file, peer, status: 'waiting' };
        this.links.set(key, link);
        void this.start(link);
    }
    private async start(link: Link) {
        const { file, peer } = link;
        const key = this.index(file, peer.key);
        const generation = this.generation;
        const current = () => this.links.get(key) === link && generation === this.generation && this.active(file);
        const guard = this.permissions.grant(file.id, peer.key, ['announce', 'send', 'receive', 'apply']);
        const verify = () => { check(!link.savingReview && current(), 'inactive'); guard('announce'); };
        const fail = () => {
            if (this.switching && this.links.get(key) === link) {
                this.parkEditor(link);
                return;
            }
            if (!current() || link.status === 'failed') return;
            this.permissions.revoke(file.id, peer.key);
            clearTimeout(link.timer);
            link.failures = (link.failures ?? 0) + 1;
            const delay = retryDelay(link.failures);
            link.retry = delay === undefined ? undefined : Date.now() + delay;
            link.status = 'failed';
            this.peerSessions.vaultReports.refresh(file);
            void link.session?.close();
            this.notify();
        };
        const watch = () => {
            clearTimeout(link.timer);
            link.timer = window.setTimeout(fail, 60000);
        };
        watch();
        try {
            const me = await deviceIdentity();
            const vault = await scope(file);
            // Do not reconnect using a grant cached before going offline.
            const record = await state(file.id);
            const activeGrant = ({ peers }: { peers: Peer[] }) => {
                const grant = peers.find(p => p.key === peer.key && p.secret === peer.secret);
                check(grant && !grant.paused && !grant.removed && (!grant.scope || grant.scope === vault) &&
                    grant.editor === peer.editor && grant.grantId === peer.grantId && (grant.grantId === undefined || isDigest(grant.grantId)), 'stale grant');
                return grant;
            };
            const savedPeer = activeGrant(record);
            if (savedPeer.pending && savedPeer.conflictBase && await memberReviewStatus(file, savedPeer, verify)) {
                this.stopLink(link);
                this.notify();
                return;
            }
            const device = (await devices()).find(d => d.key === peer.key);
            check(device && await grantSecret(vault, device.secret) === peer.secret, 'grant');
            // Headless accepts encrypted backups on the device catalog. It
            // never joins the per-vault editor room for the same share.
            if (device.kind === 'headless' && !peer.pending && record.copyGrants?.length) {
                const id = await offerId(device, vaultRoot(file));
                verify();
                if (record.copyGrants.some(g => g.key === peer.key && g.sync && g.id === id)) {
                    this.stopLink(link);
                    this.notify();
                    return;
                }
            }
            // Older records have no generation. Migrate only the exact active
            // grant after checking the unlocked root and the current pairing.
            if (!peer.scope || !peer.grantId) {
                const grantId = peer.grantId ?? nonce();
                await update(file.id, stored => {
                    verify();
                    const grant = activeGrant(stored);
                    grant.scope = vault;
                    grant.grantId = grantId;
                });
                peer.scope = vault;
                peer.grantId = grantId;
            }
            if (peer.confirmed && !peer.awaitingConsent) link.checkAfter = Date.now() + 10000;
            const secret = peer.editor
                ? await editorSecret(record, peer, this.model.fileInfos.get(file.id)?.shareSource ?? undefined, vaultRoot(file), vault)
                : peer.secret;
            const config = await route(secret, this.config.network, 'sync');
            verify();
            if (config.relayRoute) config.recentRelay = () => this.peerSessions.recentPath(device)?.path === 'relay';
            const source = this.model.fileInfos.get(file.id)?.shareSource;
            const history = peer.editor ? undefined : activityPort({
                fileId: file.id, root: vaultRoot(file), vaultId: vault, device, link: peer, source: source ?? undefined,
                current: () => {
                    verify();
                    check(link.status === 'confirmed' && link.stamp === file.editSeq && clean(this.model, file) &&
                        this.model.fileInfos.get(file.id)?.shareSource === source &&
                        ownsVault(this.model, file) === !source, 'stale history');
                }
            });
            link.session = replicate({
                history,
                transport: this.transport, route: config, identity: me, vault, peer: peer.key,
                deviceName: selfName(), named: name => this.proposed(device, name, current),
                guard: action => { verify(); guard(action); },
                host: () => vaultHost(this.model, file, peer, verify),
                progress: status => {
                    verify();
                    link.status = status;
                    this.peerSessions.vaultReports.refresh(file);
                    if (status === 'syncing') watch();
                    else {
                        clearTimeout(link.timer);
                        this.receiptVersions.set(file, (this.receiptVersions.get(file) ?? 0) + 1);
                        if (status === 'confirmed') {
                            link.failures = 0;
                            if (peer.awaitingConsent) this.editors.refresh();
                            peer.confirmed = Date.now();
                            delete peer.awaitingConsent;
                        }
                        link.stamp = file.editSeq;
                        this.reconcileName(link);
                    }
                    this.notify();
                },
                disconnected: fail
            });
        } catch { fail(); }
    }
    private pendingCheck(): GrantCheck | undefined {
        for (const [key, link] of this.links) {
            if (link.peer.editor || !link.checkAfter || link.checkAfter > Date.now() || link.status !== 'waiting' || !link.peer.scope) continue;
            link.checkAfter = Date.now() + 60000;
            return {
                key: link.peer.key, scope: link.peer.scope,
                current: () => this.links.get(key) === link && link.status === 'waiting' && this.active(link.file)
            };
        }
    }
    // Finish an interrupted import even while offline or when the settings
    // panel is closed. One check per open database, outside the network loop.
    private async recoverHistory(file: FileModel) {
        const { id: fileId, db: database } = file;
        this.checkedHistory.set(file, database);
        const { signal } = this.historyReads;
        const current = recoveryGuard(this.model, file, () => {
            check(!signal.aborted && this.config.enabled && !this.stopped &&
                file.db === database && file.id === fileId && eligible(this.model, file), 'inactive history');
        });
        const [db, vaultId] = await Promise.all([cacheDb(), scope(file)]);
        current();
        if (!await hasLocalVersions(db, fileId, vaultId, current)) return;
        await recoverStagedParents(db, { fileId, vaultId, current }, signal);
    }
    private tick = () => {
        if (!this.config.enabled || this.stopped || this.exiting || this.switching) return;
        this.joinRequests.tick();
        if (!this.stopMonitoring && this.transport === browserTransport && !document.hidden &&
            navigator.onLine !== false && canAccessDevices(this.model)) {
            const adapter = require('@keewebx/p2p/browser');
            const discovery = adapter.onBrowserDiscovery((event, relay) =>
                connectionLog.record(`discovery.${event}`, { relay }));
            const route = adapter.onBrowserRoute(value => connectionLog.record(`webrtc.${value}`));
            this.stopMonitoring = () => { discovery(); route(); };
            connectionLog.record('web.started');
        }
        for (const file of new Set([...this.loaded, ...this.loading.keys()])) {
            if (!this.active(file)) {
                this.peerSessions.closedVault(file);
                this.detachVault(file);
            }
        }
        const deliver = () => this.foreground() && navigator.onLine !== false && canAccessDevices(this.model);
        // A catalog spans multiple vaults. Do not reopen a room against the
        // previous grant while a device or sharing removal is still committing.
        this.peerSessions.tick(this.model, this.transport, this.config.network, () =>
            !this.withdrawals && !this.stopped && this.config.enabled && deliver());
        if (deliver()) this.removals.tick(this.transport, this.config.network, deliver, () => canAccessDevices(this.model), this.pendingCheck(), (device, id) => {
            // Stop data channels immediately, keeping the signed receipt channel
            // open until the sender acknowledges durable delivery by leaving.
            if (id) {
                if (!device.roster) this.peerSessions.restart(device.key);
                const file = this.model.files.get(id);
                if (file) this.detachVault(file);
            } else if (device.ownerKey && device.ownerKey !== device.key) {
                // The member left. Preserve other member sessions and the
                // notification channel until the final receipt is delivered.
                this.memberLeft(device.key, false);
            } else {
                this.peerSessions.forgetActivity(device.ownerKey ? undefined : device.key);
                this.profileChanged();
                this.reset(false);
            }
            this.disconnects.forEach(listener => listener(device, id));
            this.tick();
            this.notify();
        });
        for (const file of this.model.files) {
            if (document.hidden || this.mutations.has(file) || !clean(this.model, file)) continue;
            if (this.checkedHistory.get(file) !== file.db) {
                // An unavailable local copy must not block live editing. The
                // history panel can retry and report a persistent storage error.
                void this.recoverHistory(file).catch(() => this.notify());
            }
            if (!this.active(file)) continue;
            if (this.loaded.has(file)) {
                this.peerSessions.savedVersion(file);
                this.memberBackups.tick(file, () => this.loaded.has(file) && this.active(file) &&
                    !this.exiting && !this.withdrawals && !this.mutations.has(file) && clean(this.model, file));
                for (const [key, link] of this.links) {
                    if (link.file !== file || link.status === 'review') continue;
                    if (link.retry && Date.now() >= link.retry) {
                        const replacement: Link = { file, peer: link.peer, status: 'waiting', failures: link.failures };
                        this.links.set(key, replacement);
                        void this.start(replacement);
                    } else if (link.status === 'confirmed' && link.stamp !== file.editSeq) {
                        link.session?.changed();
                    }
                }
                continue;
            }
            if (this.loading.has(file)) continue;
            const attempt = Symbol();
            this.loading.set(file, attempt);
            const current = () => this.loading.get(file) === attempt && this.active(file);
            void state(file.id).then(async record => {
                if (!current()) return;
                if (record.storageGrants?.length && ownsVault(this.model, file)) {
                    const [db, vaultId] = await Promise.all([cacheDb(), scope(file)]);
                    if (!current()) return;
                    if (record.storageGrants.some(g => g.scope === vaultId)) this.resumeOutbox(db, file, vaultId);
                }
                this.loaded.add(file);
                this.peerSessions.track(file, record.copyGrants);
                this.editors.refresh();
                for (const peer of record.peers) this.connectPeer(file, peer);
                this.notify();
            }).catch(() => this.notify()).finally(() => { if (this.loading.get(file) === attempt) this.loading.delete(file); });
        }
    };
    openedContentHash(file: FileModel) {
        return openedLocalHash(this.model, file);
    }
    observeLocalSaves() {
        return registerLocalSaves(this.model, {
            hasHistory: async file => {
                const database = file.db, id = file.id;
                const [db, vaultId] = await Promise.all([cacheDb(), scope(file)]);
                // A restored history exists before the first edit establishes
                // a local head. Preserve its exact baseline across link changes.
                return hasLocalVersions(db, id, vaultId, () => {
                    check(file.db === database && file.id === id && this.model.files.get(id) === file, 'local vault changed');
                });
            },
            prepare: async (file, bytes, validSave, source) => {
                const owner = ownsVault(this.model, file);
                const enabled = () => !this.stopped && this.config.enabled && allowed(this.model) &&
                    isWritableLocalVault(this.model, file, source) && ownsVault(this.model, file) === owner;
                if (file.created || !enabled()) return;
                const fileId = file.id, database = file.db;
                const current = () => {
                    validSave();
                    check(enabled() && file.id === fileId && file.db === database, 'local vault changed');
                };
                current();
                const [db, vaultId, opened] = await Promise.all([cacheDb(), scope(file), this.openedContentHash(file)]);
                current();
                return prepareLocalRevision({
                    db, fileId, vaultId, bytes, opened, author: deviceIdentity, current, owner,
                    // A destination may have been configured after opening.
                    // Only a committed task needs an outbox observer.
                    onEnqueued: () => {
                        if (enabled() && this.active(file) && file.id === fileId && file.db === database &&
                            this.loaded.has(file)) this.resumeOutbox(db, file, vaultId);
                    }
                });
            }
        });
    }
    private stopMonitoring?: () => void;
    attach() {
        this.stopped = false;
        this.dependency.refresh();
        const stopRequests = this.joinRequests.watch();
        let resumedAt = -Infinity;
        const suspend = () => { resumedAt = -Infinity; this.reset(); this.notify(); };
        const resume = (event: Event) => {
            if (this.stopMonitoring && event.type === 'visibilitychange') {
                connectionLog.record(document.hidden ? 'web.hidden' : 'web.visible');
            }
            if (this.stopMonitoring && event.type === 'online') connectionLog.record('web.online');
            if (document.hidden) {
                if (event.type === 'visibilitychange' && canAccessDevices(this.model) &&
                    navigator.onLine !== false && !this.exiting && !this.withdrawals) this.parkConnections();
                else if (!this.switching) this.suspendTransfers();
                this.notify();
                return;
            }
            this.dependency.retryUnavailable();
            if (this.switching) {
                // Background timers can be deferred until after visibilitychange.
                const elapsed = Date.now() - this.switching.since;
                this.clearSwitch();
                if (elapsed >= 0 && elapsed < connectionCacheMs && canAccessDevices(this.model) &&
                    navigator.onLine !== false && !this.exiting && !this.withdrawals) {
                    resumedAt = Date.now();
                    this.peerSessions.resume();
                    this.tick();
                    this.notify();
                    return;
                }
                this.suspendTransfers();
                resumedAt = -Infinity;
            }
            // Some browsers deliver a focus/pageshow burst around visibilitychange.
            const since = Date.now() - resumedAt;
            if (event.type !== 'online' && since >= 0 && since < 250) return;
            this.peerSessions.wake(false, event.type === 'focus');
            this.tick();
        };
        const network = (navigator as Navigator & { connection?: EventTarget }).connection;
        const changed = () => {
            this.peerSessions.invalidateHints();
            if (this.switching) suspend();
            if (document.hidden || navigator.onLine === false) return;
            if (this.stopMonitoring) connectionLog.record('web.network_changed');
            // A network switch can leave failed channels dormant without firing online.
            this.peerSessions.wake(true);
            this.wakeFailedLinks();
            this.tick();
        };
        network?.addEventListener('change', changed);
        const invalidate = () => {
            this.dependency.refresh();
            this.peerSessions.invalidateHints();
            this.forgetTurn();
            suspend();
        };
        const pageHide = () => {
            if (!this.switching) this.peerSessions.pause();
            this.forgetTurn();
            suspend();
        };
        const unsubscribe = getSessionAccess(this.model).subscribeInvalidation(invalidate);
        let permitted = allowed(this.model);
        const policyChanged = () => {
            const next = allowed(this.model);
            if (permitted === next) return;
            permitted = next;
            if (!next) invalidate();
            else this.refresh();
        };
        this.model.settings.on('change', policyChanged);
        window.addEventListener('pagehide', pageHide);
        window.addEventListener('pageshow', resume);
        window.addEventListener('focus', resume);
        document.addEventListener('freeze', suspend);
        document.addEventListener('resume', resume);
        const offline = () => {
            this.peerSessions.invalidateHints();
            if (this.stopMonitoring) connectionLog.record('web.offline');
            suspend();
        };
        window.addEventListener('offline', offline);
        window.addEventListener('online', resume);
        document.addEventListener('visibilitychange', resume);
        const timer = setInterval(this.tick, 2000);
        this.tick();
        return () => {
            this.stopped = true;
            this.dependency.refresh();
            stopRequests();
            this.stopMonitoring?.();
            this.stopMonitoring = undefined;
            this.forgetTurn();
            this.reset();
            clearInterval(timer);
            network?.removeEventListener('change', changed);
            unsubscribe();
            this.model.settings.off('change', policyChanged);
            window.removeEventListener('pagehide', pageHide);
            window.removeEventListener('pageshow', resume);
            window.removeEventListener('focus', resume);
            document.removeEventListener('freeze', suspend);
            document.removeEventListener('resume', resume);
            window.removeEventListener('offline', offline);
            window.removeEventListener('online', resume);
            document.removeEventListener('visibilitychange', resume);
        };
    }
}
const installations = new WeakMap<AppModel, Runtime>();
export function runtime(model: AppModel) {
    if (!installations.has(model)) installations.set(model, new Runtime(model, browserTransport));
    return installations.get(model)!;
}
export function readMeshDependency(model: AppModel) {
    return installations.get(model)?.dependency.read() ?? { enabled: false, joined: false };
}
export function useMeshDependency(model: AppModel) {
    const { dependency } = runtime(model);
    const [, refresh] = useState(0);
    useEffect(() => dependency.subscribe(() => refresh(n => n + 1)), [dependency]);
    return dependency.read();
}
export function useMeshEnabled(model: AppModel) {
    const sync = runtime(model);
    const [, refresh] = useState(0);
    useEffect(() => sync.subscribe(() => refresh(n => n + 1)), [sync]);
    return sync.config.enabled;
}
export function useMesh(model: AppModel) {
    const sync = runtime(model);
    const enabled = useMeshEnabled(model);
    useEffect(() => {
        const changes = (event: StorageEvent) => {
            if (event.key === rosterChange) sync.refresh();
            else if (event.key === requestChange) {
                void sync.joinRequests.reload();
                sync.peerSessions.broadcastRoster();
            } else if (event.key === preference || !event.key) {
                sync.reloadPreferences();
            }
        };
        window.addEventListener('storage', changes);
        return () => window.removeEventListener('storage', changes);
    }, [sync]);
    useEffect(() => sync.observeLocalSaves(), [sync]);
    useEffect(() => enabled ? sync.attach() : undefined, [sync, enabled]);
    return enabled;
}
