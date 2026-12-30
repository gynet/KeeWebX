import type { Identity } from '@keewebx/crypto';
import type { Pair } from '@keewebx/p2p/pairing';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import { catalog, catalogTransferTimeoutMs, type CatalogRoster, type CatalogState,
    type DiscoveryRecovery, type Offer } from '@keewebx/sync/catalog';
import type { waitForRetry } from '@keewebx/sync/retry';
import { saveCatalogCopy } from './catalog-backup';
import type { Diagnostic } from './diagnostics';
import { storageError } from './errors';
import { KdbxBackupError, type KdbxBackup } from './kdbx-backups';
import type { offlineVaults } from './offline-vaults';
import { pairingNetwork } from './pair-device';
import { retrySession } from './retry-session';
import type { HeadlessStore } from './store';
import { version } from '../package.json';

export interface PeerOptions {
    transport: PairTransport;
    network?: Network;
    deviceName?: string;
    local: Identity;
    peer: Pair;
    signal: AbortSignal;
    connectivity?: EventTarget;
    roster?: CatalogRoster & { changes: EventTarget; admitted(): boolean };
    offline?: ReturnType<typeof offlineVaults>;
    current(): void;
    store?: HeadlessStore;
    backup?: KdbxBackup;
    diagnostic?: Diagnostic;
    log(message: string): void;
}

type Channel = Awaited<ReturnType<typeof catalog>>;
type Waiter<T> = ReturnType<typeof Promise.withResolvers<T>>;
type PeerRecovery = DiscoveryRecovery & { wasOnline: boolean };

// One instance per connection attempt. Only recovery and blocked exports
// survive a retry. A late callback can never resolve the next session's work.
class PeerSession {
    private readonly started = performance.now();
    private readonly listed = Promise.withResolvers<boolean>();
    private readonly offers: Offer[] = [];
    private active = true;
    private online = false;
    private idle = false;
    private receivedList = false;
    private channel?: Channel;
    private waiting?: Waiter<void>;
    private pending?: Waiter<ArrayBuffer | undefined>;
    private confirming?: Waiter<boolean>;
    private deadline?: ReturnType<typeof setTimeout>;
    private requestedAt = 0;

    constructor(private readonly options: PeerOptions, private readonly restart: () => void,
        private readonly recovery: PeerRecovery, private readonly deferred: Set<string>) {}

    private elapsed() { return performance.now() - this.started; }
    private duration() { return performance.now() - this.requestedAt; }

    private readonly stop = () => {
        if (!this.active) return;
        this.active = false;
        this.listed.resolve(false);
        this.waiting?.resolve();
        this.pending?.resolve(undefined);
        this.confirming?.resolve(false);
    };

    private readonly available = () => {
        const { signal, current } = this.options;
        if (!this.active || signal.aborted) return false;
        current();
        return true;
    };

    private readonly changedNetwork = () => {
        // Probe an established channel in place. Discovery needs a fresh
        // subscription when the sockets belong to the old network.
        if (this.online) this.channel?.probe();
        else {
            this.restart();
            this.stop();
        }
    };

    private readonly refreshRoster = () => {
        this.waiting?.resolve();
        if (this.active) void this.channel?.refreshRoster().catch(this.stop);
    };

    private readonly requestTimeout = () => {
        if (!this.active || !this.pending) return;
        this.options.diagnostic?.('snapshot.timeout', { durationMs: this.duration() });
        this.stop();
    };

    private changed(state: CatalogState) {
        if (state.declined) {
            this.options.diagnostic?.('snapshot.declined');
            this.pending?.resolve(undefined);
        }
        if (!state.ready || this.receivedList) return;
        this.receivedList = true;
        if (this.options.store) {
            // The wire allows one outstanding receipt. Move blocked exports
            // to the back so the peer's other vaults can still be saved.
            const queue = new Map(state.available.map(item => [item.id, item]));
            for (const id of this.deferred) {
                const item = queue.get(id);
                if (!item) this.deferred.delete(id);
                else {
                    queue.delete(id);
                    queue.set(id, item);
                }
            }
            this.offers.push(...queue.values());
        }
        this.listed.resolve(true);
    }

    private open(network: Network) {
        const { transport, local, peer, deviceName, roster, offline, diagnostic, log, store } = this.options;
        return catalog(transport, local, network, peer, {
            role: 'headless', current: this.available, deviceName, deviceVersion: version, roster, recovery: this.recovery,
            // Match the browser's Headless discovery cap. A silent subscription
            // may have stopped forwarding while the phone was away.
            maxDiscoveryMs: 90_000,
            offline: roster && offline?.session(peer.key, this.available, diagnostic),
            negotiating: () => diagnostic?.('discovery.negotiating', { durationMs: this.elapsed() }),
            idle: () => {
                this.idle = true;
                diagnostic?.('discovery.idle', { durationMs: this.elapsed() });
                this.stop();
            },
            timeout: () => {
                diagnostic?.('discovery.timeout', { durationMs: this.elapsed() });
                this.stop();
            },
            unreachable: reason => {
                diagnostic?.('discovery.unavailable', { reason, durationMs: this.elapsed() });
                if (reason === 'relay') log('Mesh discovery unavailable. Retrying.');
                this.stop();
            },
            heartbeat(event, durationMs) {
                diagnostic?.(event === 'sleep_gap' ? 'peer.sleep_gap' : `heartbeat.${event}`, { durationMs });
            },
            async list() { return []; },
            async read() { throw Error('No outbound offers'); },
            offered: store ? offer => {
                this.offers.push(offer);
                this.waiting?.resolve();
            } : undefined,
            requestTimeout: this.requestTimeout,
            changed: state => this.changed(state),
            received: (_offer, bytes) => this.pending?.resolve(bytes),
            closed: () => {
                if (this.active) diagnostic?.(this.online ? 'peer.disconnected' : 'peer.interrupted',
                    { durationMs: this.elapsed() });
                this.stop();
            }
        });
    }

    private request(channel: Channel, offer: Offer) {
        this.requestedAt = performance.now();
        this.pending = Promise.withResolvers<ArrayBuffer | undefined>();
        this.deadline = setTimeout(this.requestTimeout, catalogTransferTimeoutMs);
        this.options.diagnostic?.('snapshot.requested');
        void channel.request(offer).catch(this.stop);
        return this.pending.promise;
    }

    private save(store: HeadlessStore, offer: Offer, bytes: ArrayBuffer) {
        const { local, peer, backup, roster, offline } = this.options;
        const save = () => saveCatalogCopy(store, local, peer, offer, bytes, () => {
            if (!this.available()) throw Error('Session closed');
        }, backup);
        return roster && offline ? offline.backup(peer.key, offer.id, bytes, save) : save();
    }

    private confirm(channel: Channel, offer: Offer, bytes: ArrayBuffer) {
        const done = Promise.withResolvers<boolean>();
        this.confirming = done;
        this.deadline = setTimeout(this.stop, catalogTransferTimeoutMs);
        void channel.confirm(offer, bytes).then(() => done.resolve(true), this.stop);
        return done.promise;
    }

    private dispose() {
        const { signal, connectivity, roster, diagnostic, log } = this.options;
        clearTimeout(this.deadline);
        signal.removeEventListener('abort', this.stop);
        connectivity?.removeEventListener('change', this.changedNetwork);
        roster?.changes.removeEventListener('change', this.refreshRoster);
        this.stop();
        this.channel?.stop();
        if (this.online) {
            diagnostic?.('peer.offline', { durationMs: this.elapsed() });
            log('Peer offline.');
        }
    }

    async run() {
        const { network = pairingNetwork(), signal, connectivity, diagnostic, current, roster, log, store } = this.options;
        signal.addEventListener('abort', this.stop, { once: true });
        connectivity?.addEventListener('change', this.changedNetwork);
        diagnostic?.('discovery.started');
        try {
            try {
                this.channel = await this.open(network);
            } catch {
                current();
                diagnostic?.('discovery.unavailable', { durationMs: this.elapsed() });
                return false;
            }
            roster?.changes.addEventListener('change', this.refreshRoster);
            if (!await this.listed.promise || !this.available()) return this.idle ? 'idle' as const : false;
            this.online = true;
            if (this.recovery.wasOnline) diagnostic?.('discovery.reconnected', { durationMs: this.elapsed() });
            this.recovery.wasOnline = true;
            diagnostic?.('peer.online', { durationMs: this.elapsed() });
            log('Peer online.');
            while (this.available()) {
                // Wait for admission before requesting any copies, but keep the heartbeat running.
                const offer = !roster || roster.admitted() ? this.offers.shift() : undefined;
                if (!offer || !store) {
                    this.waiting = Promise.withResolvers<void>();
                    await this.waiting.promise;
                    this.waiting = undefined;
                    continue;
                }
                const bytes = await this.request(this.channel, offer);
                this.pending = undefined;
                clearTimeout(this.deadline);
                if (!bytes || !this.available()) continue;
                try {
                    const result = await this.save(store, offer, bytes);
                    this.deferred.delete(offer.id);
                    diagnostic?.(`snapshot.${result}`, { durationMs: this.duration() });
                    log(result === 'saved' ? 'Snapshot saved.' : 'Snapshot unchanged.');
                } catch (error) {
                    if (!this.active) break;
                    if (error instanceof KdbxBackupError) {
                        // SQLite is durable. Withhold the receipt and rotate failed exports across retries.
                        log('Stored in SQLite. KDBX file update failed (' + error.code + '). Retrying.');
                        this.deferred.delete(offer.id);
                        this.deferred.add(offer.id);
                        return false;
                    }
                    diagnostic?.('snapshot.failed', { reason: storageError(error).code, durationMs: this.duration() });
                    throw error;
                }
                if (this.channel.streaming && this.available()) {
                    const confirmed = await this.confirm(this.channel, offer, bytes);
                    clearTimeout(this.deadline);
                    this.confirming = undefined;
                    diagnostic?.(confirmed ? 'snapshot.confirmed' : 'snapshot.confirmation_failed',
                        { durationMs: this.duration() });
                }
            }
            return this.online;
        } finally {
            this.dispose();
        }
    }
}

// A process-local ordinal separates simultaneous peers without persisting an
// identifier or disclosing which account, device, or vault was involved.
let nextPeerSlot = 0;
export function servePeer(options: PeerOptions, wait?: typeof waitForRetry) {
    const { diagnostic } = options;
    if (diagnostic) {
        const peerSlot = ++nextPeerSlot;
        options = { ...options, diagnostic: (event, details) => diagnostic(event, { ...details, peerSlot }) };
    }
    const recovery: PeerRecovery = { silentAttempts: 0, wasOnline: false };
    const deferred = new Set<string>();
    // Wake can arrive in the room or between two attempts. Neither an old
    // network's idle delay nor its early-refresh deadline applies afterward.
    function onRestart() {
        recovery.silentAttempts = 0;
        recovery.firstDeadline = undefined;
    }
    return retrySession({ ...options, onRestart }, 'discovery.retry',
        restart => new PeerSession({ ...options }, restart, recovery, deferred).run(), wait);
}
