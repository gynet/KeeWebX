import type { Identity } from '@keewebx/crypto';
import type { Pair } from '@keewebx/p2p/pairing';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import { catalog, catalogTransferTimeoutMs, type CatalogRoster, type Offer } from '@keewebx/sync/catalog';
import { backoffDelay, waitForRetry } from '@keewebx/sync/retry';
import { saveCatalogCopy } from './catalog-backup';
import type { Diagnostic } from './diagnostics';
import { storageError } from './errors';
import { pairingNetwork } from './pair-device';
import type { HeadlessStore } from './store';

export interface PeerOptions {
    transport: PairTransport;
    network?: Network;
    deviceName?: string;
    local: Identity;
    peer: Pair;
    signal: AbortSignal;
    connectivity?: EventTarget;
    roster?: CatalogRoster & { changes: EventTarget; admitted(): boolean };
    current(): void;
    store?: HeadlessStore;
    diagnostic?: Diagnostic;
    log(message: string): void;
}

// The queue belongs to a single authenticated session. Only a completed
// readback can send a receipt or release the next item for processing.
async function session({ transport, network = pairingNetwork(), local, peer, signal, current, store, log,
    connectivity, diagnostic, deviceName, roster }: PeerOptions, restart: () => void) {
    const started = performance.now();
    const elapsed = () => performance.now() - started;
    const listed = Promise.withResolvers<boolean>();
    const offers: Offer[] = [];
    let waiting: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    let pending: ReturnType<typeof Promise.withResolvers<ArrayBuffer | undefined>> | undefined;
    let confirming: ReturnType<typeof Promise.withResolvers<boolean>> | undefined;
    let active = true, online = false, receivedList = false;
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
                role: 'headless', current: available, deviceName, roster,
                negotiating() {
                    diagnostic?.('discovery.negotiating', { durationMs: elapsed() });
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
                        if (store) offers.push(...state.available);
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
        if (!await listed.promise || !available()) return false;
        online = true;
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
                const result = await saveCatalogCopy(store, local, peer, offer, bytes, () => {
                    if (!available()) throw Error('Session closed');
                });
                diagnostic?.(`snapshot.${result}`, { durationMs: duration() });
                log(result === 'saved' ? 'Snapshot saved.' : 'Snapshot unchanged.');
            } catch (error) {
                if (!active) break;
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

export async function servePeer(options: PeerOptions, wait = waitForRetry) {
    const { current, signal, connectivity, diagnostic } = options;
    let failures = 0;
    while (!signal.aborted) {
        current();
        // The backoff belongs to the network where discovery failed. On a
        // new network, skip any remaining delay and start a fresh cycle.
        const retry = new AbortController();
        const restart = () => retry.abort();
        const connected = await session(options, restart);
        if (signal.aborted) break;
        current();
        if (!retry.signal.aborted) {
            failures = connected ? 1 : failures + 1;
            const retryMs = backoffDelay(failures);
            const waiting = AbortSignal.any([signal, retry.signal]);
            connectivity?.addEventListener('change', restart);
            try {
                diagnostic?.('discovery.retry', { retryMs });
                await wait(retryMs, waiting);
            } catch (error) {
                if (!waiting.aborted) throw error;
            } finally {
                connectivity?.removeEventListener('change', restart);
            }
        }
        if (retry.signal.aborted) failures = 0;
    }
}
