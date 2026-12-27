import {
    ChannelInterrupted, type Channel, type ChannelEvents, type DiscoveryMode, type PairTransport, type Route
} from './transport';

const directMs = 10_000;
export const pairingDirectMs = 4_000;
// Bound the wait for a local answer by Trystero's bundled ICE gathering budget.
const answerMs = 15_000;
const relayMs = 45_000;

/** The local TURN room opened, but no remote description arrived in it. */
export class UnansweredRelay extends ChannelInterrupted {}

interface Attempt {
    readonly pairing: boolean;
    current(): void;
    relaying?(): void;
    select(route: Route): void;
}

// Only switch before the first binding reaches the session. Each side starts
// its own deadline when a remote description arrives, so a silent peer or
// passive pairing listener never requests a relay.
export function openChannel(transport: PairTransport, route: Route, events: ChannelEvents,
    mode: DiscoveryMode | undefined, attempt: Attempt): Channel {
    if (!route.relayRoute || route.turn) return transport.open(route, events, mode);
    const { relayRoute, ...direct } = route;

    const controller = new AbortController();
    const { signal } = controller;
    let active: Channel | undefined;
    let retireDirectOffers: Channel['retireOffers'];
    let leaving = Promise.resolve();
    let matched = false, relayMatched = false, connected = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function leave() {
        const previous = active;
        active = undefined; // Ignore the retiring channel's close and any late callbacks.
        if (previous) leaving = previous.close();
        return leaving;
    }

    function stop(error?: unknown) {
        if (signal.aborted) return leaving;
        clearTimeout(timer);
        controller.abort();
        const done = leave();
        events.closed(error);
        return done;
    }

    function fail(error: unknown) {
        // The session receives the original failure even if room teardown fails.
        void stop(error).catch(() => {});
    }

    async function fallback() {
        if (!active || signal.aborted || connected || !matched) return;
        clearTimeout(timer);
        timer = setTimeout(() => fail(active && !relayMatched
            ? new UnansweredRelay('relay unanswered')
            : new ChannelInterrupted('relay timeout')), relayMs);
        try {
            attempt.current();
            attempt.relaying?.();
            if (signal.aborted) return;
            retireDirectOffers = active.retireOffers;
            const [, next] = await Promise.all([leave(), relayRoute(signal)]);
            if (signal.aborted) return;
            attempt.current();
            attempt.select(next);
            open(next, true);
        } catch (error) {
            fail(error);
        }
    }

    function open(address: Route, relayed: boolean) {
        const current = () => active === channel && !signal.aborted;
        const channel: Channel = transport.open(address, {
            liveCatalog: events.liveCatalog,
            interactiveCatalog: events.interactiveCatalog,
            vaultReports: events.vaultReports,
            revisionOrigin: events.revisionOrigin,
            deviceNames: events.deviceNames,
            deviceVersions: events.deviceVersions,
            componentVersions: events.componentVersions,
            ownerTransfer: events.ownerTransfer,
            offlineVaults: events.offlineVaults,
            offlineRole: events.offlineRole,
            negotiating(localAnswer) {
                if (!current() || connected) return;
                if (relayed) {
                    relayMatched = true;
                    return;
                }
                if (matched) return;
                matched = true;
                if (attempt.pairing && localAnswer) {
                    // The offerer cannot start its direct window until we send the answer.
                    let waiting = true;
                    function startDirect() {
                        if (!waiting || !current() || connected) return;
                        waiting = false;
                        clearTimeout(timer);
                        timer = setTimeout(fallback, pairingDirectMs);
                    }
                    timer = setTimeout(startDirect, answerMs);
                    void localAnswer.then(startDirect, startDirect);
                } else timer = setTimeout(fallback, attempt.pairing ? pairingDirectMs : directMs);
                events.negotiating?.();
            },
            unreachable(reason) {
                if (!current() || connected) return;
                if (relayed) fail(new ChannelInterrupted('relay unavailable'));
                else if (reason === 'peer' && matched) void fallback();
                else events.unreachable?.(reason);
            },
            async connected(local, remote) {
                if (!current()) return;
                connected = true;
                clearTimeout(timer);
                if (relayed) retireDirectOffers?.();
                await events.connected(local, remote);
            },
            async message(frame, bytes) {
                if (current()) await events.message(frame, bytes);
            },
            closed(error) {
                if (!current()) return;
                // ICE can break while the adapter advertises capabilities,
                // before it hands the first channel binding to the session.
                if (!relayed && matched && !connected && error instanceof ChannelInterrupted) {
                    void fallback();
                    return;
                }
                active = undefined;
                fail(error);
            }
        }, mode);
        active = channel;
    }

    async function ping() {
        const channel = active;
        if (!connected || !channel?.ping) throw new ChannelInterrupted('channel unavailable');
        const elapsed = await channel.ping();
        if (active !== channel) throw new ChannelInterrupted('channel unavailable');
        return elapsed;
    }
    open(direct, false);
    return {
        get pendingLocalOffer() { return !matched && !connected && active?.pendingLocalOffer === true; },
        get liveCatalog() { return connected && active?.liveCatalog === true; },
        get interactiveCatalog() { return connected && active?.interactiveCatalog === true; },
        get vaultReports() { return connected && active?.vaultReports === true; },
        get revisionOrigin() { return connected && active?.revisionOrigin === true; },
        get deviceNames() { return connected && active?.deviceNames === true; },
        get deviceVersions() { return connected && active?.deviceVersions === true; },
        get componentVersions() { return connected && active?.componentVersions === true; },
        get ownerTransfer() { return connected && active?.ownerTransfer === true; },
        get offlineVaults() { return connected && active?.offlineVaults === true; },
        get ping() { return active?.ping && ping; },
        async send(frame, bytes, beforeDispatch) {
            if (!active || !connected) throw new ChannelInterrupted('channel unavailable');
            await active.send(frame, bytes, beforeDispatch);
        },
        close: stop
    };
}
