import type { Identity } from '@keewebx/crypto';
import type { Pair } from '@keewebx/p2p/pairing';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import { catalog, catalogTransferTimeoutMs, type CatalogRoster, type DiscoveryRecovery, type Offer } from '@keewebx/sync/catalog';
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

// The queue belongs to a single authenticated session. Only a completed
// readback can send a receipt or release the next item for processing.
async function session({ transport, network = pairingNetwork(), local, peer, signal, current, store, log,
    connectivity, diagnostic, deviceName, roster, offline, backup }: PeerOptions, restart: () => void,
    recovery: DiscoveryRecovery & { wasOnline: boolean }, deferred: Set<string>) {
    const started = performance.now();
    const elapsed = () => performance.now() - started;
    const listed = Promise.withResolvers<boolean>();
    const offers: Offer[] = [];
    let waiting: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    let pending: ReturnType<typeof Promise.withResolvers<ArrayBuffer | undefined>> | undefined;
    let confirming: ReturnType<typeof Promise.withResolvers<boolean>> | undefined;
    let active = true, online = false, idle = false, receivedList = false;
    let channel: Awaited<ReturnType<typeof catalog>> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let requestedAt = 0;
    const duration = () => performance.now() - requestedAt;

    function stop() {
        if (!active) return;
        active = false;
        listed.resolve(false);
        waiting?.resolve();
        pending?.resolve(undefined);
        confirming?.resolve(false);
    }
    function available() {
        if (!active || signal.aborted) return false;
        current();
        return true;
    }
    function changedNetwork() {
        // Recheck an established data channel before replacing it. Discovery
        // sockets bound to an old network need a new subscription.
        if (online) channel?.probe();
        else {
            restart();
            stop();
        }
    }
    function offered(offer: Offer) {
        offers.push(offer);
        waiting?.resolve();
    }
    function refreshRoster() {
        waiting?.resolve();
        if (active) void channel?.refreshRoster().catch(stop);
    }
    function requestTimeout() {
        if (!active || !pending) return;
        diagnostic?.('snapshot.timeout', { durationMs: duration() });
        stop();
    }
    signal.addEventListener('abort', stop, { once: true });
    connectivity?.addEventListener('change', changedNetwork);
    diagnostic?.('discovery.started');
    try {
        try {
            channel = await catalog(transport, local, network, peer, {
                role: 'headless', current: available, deviceName, deviceVersion: version, roster, recovery,
                // Match the browser's Headless discovery cap. A silent
                // subscription may have stopped forwarding while the phone
                // was away. Active handshakes and relay cooldowns are separate.
                maxDiscoveryMs: 90_000,
                offline: roster && offline?.session(peer.key, available, diagnostic),
                negotiating() {
                    diagnostic?.('discovery.negotiating', { durationMs: elapsed() });
                },
                idle() {
                    idle = true;
                    diagnostic?.('discovery.idle', { durationMs: elapsed() });
                    stop();
                },
                timeout() {
                    diagnostic?.('discovery.timeout', { durationMs: elapsed() });
                    stop();
                },
                unreachable(reason) {
                    diagnostic?.('discovery.unavailable', { reason, durationMs: elapsed() });
                    if (reason === 'relay') log('Mesh discovery unavailable. Retrying.');
                    stop();
                },
                heartbeat(event, durationMs) {
                    diagnostic?.(event === 'sleep_gap' ? 'peer.sleep_gap' : `heartbeat.${event}`, { durationMs });
                },
                async list() { return []; },
                async read() { throw Error('No outbound offers'); },
                offered: store ? offered : undefined,
                requestTimeout,
                changed(state) {
                    if (state.declined) {
                        diagnostic?.('snapshot.declined');
                        pending?.resolve(undefined);
                    }
                    if (state.ready && !receivedList) {
                        receivedList = true;
                        if (store) {
                            // The wire allows only one outstanding receipt. Do not
                            // let a blocked export starve the peer's other vaults.
                            const queue = new Map(state.available.map(item => [item.id, item]));
                            for (const id of deferred) {
                                const item = queue.get(id);
                                if (!item) deferred.delete(id);
                                else {
                                    queue.delete(id);
                                    queue.set(id, item);
                                }
                            }
                            offers.push(...queue.values());
                        }
                        listed.resolve(true);
                    }
                },
                received(_offer, bytes) { pending?.resolve(bytes); },
                closed() {
                    if (active) diagnostic?.(online ? 'peer.disconnected' : 'peer.interrupted', { durationMs: elapsed() });
                    stop();
                }
            });
        } catch {
            current();
            diagnostic?.('discovery.unavailable', { durationMs: elapsed() });
            return false;
        }
        roster?.changes.addEventListener('change', refreshRoster);
        if (!await listed.promise || !available()) return idle ? 'idle' as const : false;
        online = true;
        if (recovery.wasOnline) diagnostic?.('discovery.reconnected', { durationMs: elapsed() });
        recovery.wasOnline = true;
        diagnostic?.('peer.online', { durationMs: elapsed() });
        log('Peer online.');
        while (available()) {
            // The owner can still be publishing the first list. Keep the
            // heartbeat running, but do not request any copy before admission.
            const offer = !roster || roster.admitted() ? offers.shift() : undefined;
            if (!offer || !store) {
                waiting = Promise.withResolvers<void>();
                await waiting.promise;
                waiting = undefined;
                continue;
            }
            requestedAt = performance.now();
            pending = Promise.withResolvers<ArrayBuffer | undefined>();
            deadline = setTimeout(requestTimeout, catalogTransferTimeoutMs);
            diagnostic?.('snapshot.requested');
            void channel.request(offer).catch(stop);
            const bytes = await pending.promise;
            pending = undefined;
            clearTimeout(deadline);
            if (!bytes || !available()) continue;
            try {
                const save = () => saveCatalogCopy(store, local, peer, offer, bytes, () => {
                    if (!available()) throw Error('Session closed');
                }, backup);
                const result = roster && offline ? await offline.backup(peer.key, offer.id, bytes, save) : await save();
                deferred.delete(offer.id);
                diagnostic?.(`snapshot.${result}`, { durationMs: duration() });
                log(result === 'saved' ? 'Snapshot saved.' : 'Snapshot unchanged.');
            } catch (error) {
                if (!active) break;
                if (error instanceof KdbxBackupError) {
                    // The database is durable. Withhold the receipt and retry
                    // this peer with backoff without taking other peers offline.
                    log('Stored in SQLite. KDBX file update failed (' + error.code + '). Retrying.');
                    // Rotate failures even if more than one export is blocked.
                    deferred.delete(offer.id);
                    deferred.add(offer.id);
                    return false;
                }
                diagnostic?.('snapshot.failed', { reason: storageError(error).code, durationMs: duration() });
                throw error;
            }
            if (channel.streaming && available()) {
                confirming = Promise.withResolvers<boolean>();
                const done = confirming;
                deadline = setTimeout(stop, catalogTransferTimeoutMs);
                void channel.confirm(offer, bytes).then(() => done.resolve(true), stop);
                const confirmed = await done.promise;
                clearTimeout(deadline);
                confirming = undefined;
                diagnostic?.(confirmed ? 'snapshot.confirmed' : 'snapshot.confirmation_failed', { durationMs: duration() });
            }
        }
        return online;
    } finally {
        clearTimeout(deadline);
        signal.removeEventListener('abort', stop);
        connectivity?.removeEventListener('change', changedNetwork);
        roster?.changes.removeEventListener('change', refreshRoster);
        stop();
        channel?.stop();
        if (online) {
            diagnostic?.('peer.offline', { durationMs: elapsed() });
            log('Peer offline.');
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
    const recovery: DiscoveryRecovery & { wasOnline: boolean } = { silentAttempts: 0, wasOnline: false };
    const deferred = new Set<string>();
    // Wake can arrive in the room or between two attempts. Neither an old
    // network's idle delay nor its early-refresh deadline applies afterward.
    function onRestart() {
        recovery.silentAttempts = 0;
        recovery.firstDeadline = undefined;
    }
    return retrySession({ ...options, onRestart }, 'discovery.retry',
        restart => session(options, restart, recovery, deferred), wait);
}
