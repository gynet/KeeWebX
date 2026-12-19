import type { Network } from '@keewebx/p2p/transport';
import { heartbeat, type HeartbeatEvent, type PeerRole } from './heartbeat';

export interface PeerSessionEvents {
    role?: PeerRole;
    negotiating?(): void;
    timeout?(): void;
    heartbeat?(event: HeartbeatEvent, latency?: number): void;
}

// Discovery may wait indefinitely for an offline peer. Once the peer answers,
// the direct attempt and any relay fallback share one negotiation deadline.
export function peerSession(network: Network, events: PeerSessionEvents, interrupt: () => void) {
    let phase: 'waiting' | 'negotiating' | 'ready' | 'stopped' = 'waiting';
    let expiresAt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let monitor: ReturnType<typeof heartbeat> | undefined;

    function stop() {
        phase = 'stopped';
        clearTimeout(timer);
        monitor?.stop();
    }
    function expire() {
        if (phase !== 'negotiating') return;
        stop();
        try { events.timeout?.(); }
        finally { interrupt(); }
    }
    function negotiating() {
        if (phase !== 'waiting') return;
        phase = 'negotiating';
        const timeout = network.requestRelay ? 75_000 : 45_000;
        expiresAt = Date.now() + timeout;
        timer = setTimeout(expire, timeout);
        events.negotiating?.();
    }
    function listed(ping?: () => Promise<number>) {
        if (phase !== 'negotiating') return false;
        // A queued listing can run before its overdue timer after wake.
        if (Date.now() >= expiresAt) {
            expire();
            return false;
        }
        clearTimeout(timer);
        phase = 'ready';
        if (ping) monitor = heartbeat(ping, () => {
            stop();
            interrupt();
        }, events.heartbeat, events.role);
        return true;
    }
    return {
        get waitingForPeer() { return phase === 'waiting'; },
        get ready() { return phase === 'ready'; },
        negotiating, listed, stop,
        probe() { monitor?.probe(); }
    };
}
