import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import { catalogTransferTimeoutMs, presenceStaleMs, type CatalogState, type Offer } from '@keewebx/sync/catalog';
import { backoffDelay } from '@keewebx/sync/retry';
import { openCatalog } from './discovery';
import type { SessionPresence } from './member-state';
import { devices, type Device, type VaultState } from './store';

type Channel = Awaited<ReturnType<typeof openCatalog>>;
export type CatalogSession = Readonly<CatalogState & {
    request(offer: Offer): Promise<void>;
    cancel(): void;
}>;
interface Observer {
    // A first import may target just the device paired on this screen,
    // even when the profile's existing pairings cannot be enumerated.
    firstImport?(): boolean;
    changed(view?: CatalogSession): void;
    received(offer: Offer, bytes: ArrayBuffer): void;
}
interface Node {
    device: Device;
    failures: number;
    retryAt: number;
    openedAt?: number;
    lastWakeRestart?: number;
    stop?: () => void;
    listed?: boolean;
    deferred?: Set<string>;
    awaitingUnlock?: string;
    negotiating?: boolean;
    seen?: number;
    refresh?: (id: string) => void;
    channel?: Channel;
    view?: CatalogSession;
}

interface Confirmation {
    database: FileModel['db'];
    stamp: number;
    head: string;
}

const staleAfter = presenceStaleMs('browser');
const scanDelay = 5000;

// A catalog belongs to the unlocked app session. Mounting, collapsing or
// leaving the settings panel only changes who observes that session.
export class PeerCatalogs {
    private nodes = new Map<string, Node>();
    private observers = new Map<string, Observer & { device: Device }>();
    private managed = false;
    private holds = new Map<string, number>();
    private saved = new WeakMap<FileModel, { stamp: number; keys: Map<string, string> }>();
    private receipts = new WeakMap<FileModel, Map<string, Confirmation>>();
    private scan?: { started: number };
    private nextScan = 0;
    private nextForegroundScan = 0;
    private lastTick?: number;

    constructor(private notify: () => void, private connected: (key: string) => void,
        private named: (device: Device, name: string, current: () => boolean) => Promise<void>) {}

    rename(name: string) {
        for (const node of this.nodes.values()) void node.channel?.rename(name).catch(() => {});
    }

    status(key: string): SessionPresence {
        const node = this.nodes.get(key);
        if (node?.view?.ready && node.seen !== undefined && Date.now() - node.seen < staleAfter) return 'online';
        return node?.negotiating ? 'connecting' : 'disconnected';
    }

    confirmed(key: string, file: FileModel, head: string): boolean {
        const receipt = this.receipts.get(file)?.get(key);
        return !!head && receipt?.head === head && receipt.database === file.db && receipt.stamp === file.editSeq;
    }

    wake(networkChanged = false) {
        const now = Date.now();
        const slept = this.lastTick !== undefined && now - this.lastTick > staleAfter;
        this.lastTick = now;
        // Another tab may have changed the pairings. Supersede even a stuck
        // read, but coalesce pageshow, visibility and focus on the same return.
        if (this.managed && (slept || (!networkChanged && now >= this.nextForegroundScan))) {
            this.nextForegroundScan = now + scanDelay;
            this.scan = undefined;
            if (this.nextScan === Infinity) this.nextScan = 0;
        }
        for (const node of this.nodes.values()) {
            if (node.view?.ready) {
                node.channel?.probe();
                continue;
            }
            if (!node.stop) continue; // Keep the failure backoff.
            if (!slept) {
                // Network quality updates can arrive faster than TURN fallback.
                // Once a peer has answered, let negotiation use its own deadline.
                if (node.negotiating) continue;
                // A network change can invalidate even a new discovery socket.
                // Coalesce further hints, and refresh on focus only if stale.
                const since = networkChanged ? node.lastWakeRestart : node.openedAt;
                if (since !== undefined && now - since < staleAfter) continue;
            }
            node.lastWakeRestart = now;
            this.restart(node.device.key);
        }
    }

    observe(device: Device, observer: Observer) {
        const { key } = device;
        const subscription = { ...observer, device };
        // A delivered offer is single-use. If the unlock was cancelled,
        // fetch a fresh grant on the next visit to this device's picker.
        if (this.nodes.get(key)?.awaitingUnlock) this.restart(key);
        this.observers.set(key, subscription);
        observer.changed(this.nodes.get(key)?.view);
        return () => {
            if (this.observers.get(key) !== subscription) return;
            this.observers.delete(key);
            // A queued import belongs to the panel that requested it.
            if (!this.managed) this.relabel(key);
            else if (this.nodes.get(key)?.view?.requested) this.restart(key);
        };
    }

    accepted(key: string, id: string) {
        const node = this.nodes.get(key);
        if (node?.awaitingUnlock === id) node.awaitingUnlock = undefined;
    }

    // Reconcile the saved list on the next tick without restarting channels.
    rescan() {
        this.scan = undefined;
        this.nextScan = 0;
    }

    reset() {
        this.rescan();
        this.nextForegroundScan = 0;
        this.lastTick = undefined;
        for (const node of this.nodes.values()) node.stop?.();
        this.nodes.clear();
    }

    relabel(key: string) {
        this.rescan();
        this.nodes.get(key)?.stop?.();
        this.nodes.delete(key);
    }

    restart(key: string) {
        const node = this.nodes.get(key);
        if (!node) return;
        node.stop?.();
        node.retryAt = 0;
    }

    // Multiple vaults can withdraw grants for one peer concurrently. Keep
    // only that peer stopped until the last transaction has settled.
    hold(key: string) {
        this.holds.set(key, (this.holds.get(key) ?? 0) + 1);
        this.restart(key);
        return () => {
            const remaining = this.holds.get(key)! - 1;
            if (remaining) this.holds.set(key, remaining);
            else this.holds.delete(key);
        };
    }

    // Save notifications only wake a previously authorized listing. The
    // catalog still checks the actual pairing, root and grant at each read.
    track(file: FileModel, grants: VaultState['copyGrants']) {
        const keys = new Map(grants?.map(grant => [grant.key, grant.id]));
        const previous = this.saved.get(file);
        this.saved.set(file, { stamp: file.editSeq, keys });
        for (const [key, id] of keys) {
            const node = this.nodes.get(key);
            if (node?.device.kind === 'headless' || previous?.keys.get(key) !== id) node?.refresh?.(id);
        }
    }

    forgetGrant(file: FileModel, key: string) {
        this.receipts.get(file)?.delete(key);
        this.saved.get(file)?.keys.delete(key);
    }

    added(file: FileModel, key: string, id: string) {
        this.receipts.get(file)?.delete(key);
        this.saved.get(file)?.keys.set(key, id);
        this.nodes.get(key)?.refresh?.(id);
    }

    savedVersion(file: FileModel) {
        const saved = this.saved.get(file);
        if (!saved) return;
        const edited = saved.stamp !== file.editSeq;
        saved.stamp = file.editSeq;
        for (const [key, id] of saved.keys) {
            const node = this.nodes.get(key);
            // The initial listing can race a draft. Once the vault is clean,
            // offer it even if cancelling the draft left the version unchanged.
            if (node && (node.deferred?.delete(id) || (edited && node.device.kind === 'headless'))) {
                node.refresh?.(id);
            }
        }
    }

    private include(device: Device) {
        if (!this.nodes.has(device.key)) {
            this.nodes.set(device.key, { device, failures: 0, retryAt: 0 });
        }
    }

    private reconcile(model: AppModel, list: Device[]) {
        const additions = new Map(list.map(device => [device.key, device]));
        let removed = false;
        for (const [key, node] of this.nodes) {
            const next = additions.get(key);
            // Aliases and display labels can change on a live connection.
            // Pairing and backup capabilities are fixed at the handshake.
            if (next && next.secret === node.device.secret &&
                (next.kind === 'headless') === (node.device.kind === 'headless')) {
                additions.delete(key);
                continue;
            }
            removed = true;
            this.nodes.delete(key);
            for (const file of model.files) this.receipts.get(file)?.delete(key);
            node.stop?.();
        }
        for (const device of additions.values()) this.include(device);
        if (removed || additions.size) this.notify();
    }

    tick(model: AppModel, transport: PairTransport, network: Network, allowed: () => boolean, canManage: () => boolean) {
        if (!allowed()) return this.reset();
        const managed = canManage();
        if (this.managed !== managed) this.reset();
        this.managed = managed;
        if (!managed) {
            for (const [key, observer] of this.observers) {
                if (observer.firstImport?.()) this.include(observer.device);
                else if (this.nodes.has(key)) this.relabel(key);
            }
        }
        if (this.lastTick !== undefined && Date.now() - this.lastTick > staleAfter) this.wake(true);
        this.lastTick = Date.now();
        const connect = () => {
            for (const node of this.nodes.values()) {
                if (node.stop || this.holds.has(node.device.key) || node.retryAt > Date.now()) continue;
                const current = () => allowed() && (managed ? canManage() :
                    !!this.observers.get(node.device.key)?.firstImport?.());
                void this.open(node, model, transport, network, current);
            }
        };
        if (!managed || this.nextScan === Infinity) return connect();
        // Wait for the latest list before reopening a previously known peer.
        // A suspended IndexedDB request may never complete.
        const now = Date.now();
        if (this.nextScan > now || (this.scan && now - this.scan.started < staleAfter)) return;
        const scan = this.scan = { started: now };
        void devices().then(list => {
            if (this.scan !== scan || !allowed() || !canManage()) return;
            this.reconcile(model, list);
            if (this.scan !== scan) return;
            this.nextScan = Infinity;
            connect();
        }).catch(() => {
            if (this.scan === scan) this.nextScan = Date.now() + scanDelay;
        }).finally(() => { if (this.scan === scan) this.scan = undefined; });
    }

    private async open(node: Node, model: AppModel, transport: PairTransport, network: Network, allowed: () => boolean) {
        const { device } = node;
        const { key } = device;
        let channel: Channel | undefined;
        let importTimeout: number | undefined;
        const queued = new Set<string>();
        const current = () => node.stop === stop && allowed();
        const stop = () => {
            if (node.stop !== stop) return;
            node.stop = undefined;
            node.listed = false;
            node.deferred = undefined;
            node.awaitingUnlock = undefined;
            node.negotiating = false;
            node.refresh = undefined;
            node.seen = undefined;
            node.view = undefined;
            node.channel = undefined;
            clearTimeout(importTimeout);
            channel?.stop();
            this.observers.get(key)?.changed();
            this.notify();
        };
        const retry = () => {
            if (node.stop !== stop) return;
            node.retryAt = Date.now() + backoffDelay(++node.failures);
            stop();
        };
        node.stop = stop;
        node.openedAt = Date.now();
        const refresh = node.refresh = (id: string) => {
            if (!current() || !node.listed) return;
            if (!node.view?.ready && channel?.refresh) queued.add(id);
            else if (channel?.streaming) void channel.refresh(id).catch(retry);
            else this.restart(key);
        };
        try {
            channel = await openCatalog(model, transport, network, device, {
                current,
                // An absent peer is normal. Only bound the wait once it is found.
                negotiating: () => {
                    if (!current() || node.negotiating || node.view?.ready) return;
                    node.negotiating = true;
                    this.notify();
                },
                unreachable: retry,
                named: name => this.named(device, name, current),
                listing() { if (current()) node.listed = true; },
                deferred(ids) { if (current()) node.deferred = ids; },
                heartbeat: event => {
                    if (!current()) return;
                    if (event === 'ack') {
                        const wasOnline = this.status(key) === 'online';
                        node.seen = Date.now();
                        if (!wasOnline) this.notify();
                    } else if (event === 'sleep_gap') this.notify();
                },
                stored: device.kind === 'headless' ? (file, head) => {
                    if (!current()) return;
                    const receipts = this.receipts.get(file) ?? new Map<string, Confirmation>();
                    receipts.set(key, { database: file.db, stamp: file.editSeq, head });
                    this.receipts.set(file, receipts);
                    this.notify();
                } : undefined,
                changed: state => {
                    if (!current() || !channel) return;
                    if (state.ready && !node.view?.ready) {
                        node.negotiating = false;
                        node.seen = Date.now();
                        node.failures = 0;
                        this.connected(key);
                    }
                    const requested = state.requested;
                    const cancel = () => {
                        if (requested && current() && node.view?.requested === requested) this.restart(key);
                    };
                    // Other offers and heartbeat replies must never extend
                    // the deadline for an outstanding import.
                    if (requested !== node.view?.requested) {
                        clearTimeout(importTimeout);
                        if (requested) importTimeout = window.setTimeout(cancel, catalogTransferTimeoutMs);
                    }
                    node.channel = channel;
                    node.view = { ...state, request: channel.request, cancel };
                    this.observers.get(key)?.changed(node.view);
                    this.notify();
                    if (state.ready) {
                        for (const id of queued) refresh(id);
                        queued.clear();
                    }
                },
                received: (offer, bytes) => {
                    if (!current()) return;
                    node.awaitingUnlock = offer.id;
                    this.observers.get(key)?.received(offer, bytes);
                },
                closed: retry
            });
            // A superseded open owns only its late channel. If access changed
            // during this open, release the slot as well as the channel.
            if (node.stop !== stop) channel.stop();
            else if (!allowed()) stop();
        } catch { retry(); }
    }
}
