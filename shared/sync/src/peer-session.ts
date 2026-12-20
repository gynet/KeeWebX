import type { Network } from '@keewebx/p2p/transport';
import { heartbeat, type HeartbeatEvent, type PeerRole } from './heartbeat';

/** Owned by one peer across attempts. No device identifiers or vault state. */
export interface DiscoveryRecovery {
    silentAttempts: number;
}

// A relay can acknowledge a subscription yet stop forwarding announcements.
// Renew that room at progressively wider intervals. The host staggers retries
// across devices. No response is not evidence that a peer needs TURN.
const discoveryWindows = [30_000, 90_000, 240_000, 600_000];

export interface PeerSessionEvents {
    role?: PeerRole;
    recovery?: DiscoveryRecovery;
    negotiating?(): void;
    idle?(): void;
    timeout?(): void;
    heartbeat?(event: HeartbeatEvent, latency?: number): void;
}

// Only resident device sessions opt in. Negotiation has its own deadline
// that includes any TURN fallback. One-shot and passive listeners stay idle.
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
    function watchDiscovery() {
        const recovery = events.recovery;
        if (!recovery || phase !== 'waiting' || timer !== undefined) return;
        const index = recovery.silentAttempts;
        timer = setTimeout(() => {
            if (phase !== 'waiting') return;
            recovery.silentAttempts = Math.min(index + 1, discoveryWindows.length - 1);
            stop();
            try { events.idle?.(); }
            finally { interrupt(); }
        }, discoveryWindows[index]);
    }
    function negotiating() {
        if (phase !== 'waiting') return;
        clearTimeout(timer);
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
        if (events.recovery) events.recovery.silentAttempts = 0;
        if (ping) monitor = heartbeat(ping, () => {
            stop();
            interrupt();
        }, events.heartbeat, events.role);
        return true;
    }
    return {
        get waitingForPeer() { return phase === 'waiting'; },
        get ready() { return phase === 'ready'; },
        watchDiscovery, negotiating, listed, stop,
        probe() { monitor?.probe(); }
    };
}
