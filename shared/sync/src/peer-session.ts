import type { Session } from '@keewebx/p2p/session';
import type { DiscoveryPolicy, Network } from '@keewebx/p2p/transport';
import { heartbeat, type HeartbeatEvent, type PeerRole } from './heartbeat';

/** Owned by one peer across attempts. No device identifiers or vault state. */
export interface DiscoveryRecovery {
    silentAttempts: number;
    /** Keep the ordinary first deadline across a single early renewal. */
    firstDeadline?: number;
}

// A relay can acknowledge a subscription yet stop forwarding announcements.
// Renew that room at progressively wider intervals. The host staggers retries
// across devices. No response is not evidence that a peer needs TURN.
const earlyRefreshMs = 3000;
const localOfferGraceMs = 10_000;
const discoveryWindows = [30_000, 90_000, 240_000, 600_000];

export interface PeerSessionEvents {
    role?: PeerRole;
    recovery?: DiscoveryRecovery;
    /** Optional cap for idle discovery only. Relay cooldowns and pending ICE still take precedence. */
    maxDiscoveryMs?: number;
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
    function watchDiscovery(policy?: DiscoveryPolicy, session?: Pick<Session, 'pendingLocalOffer'>) {
        const recovery = events.recovery;
        if (!recovery || phase !== 'waiting' || timer !== undefined) return;
        const index = recovery.silentAttempts;
        const early = policy && index === 0 && recovery.firstDeadline === undefined;
        const now = Date.now();
        const windowMs = Math.min(discoveryWindows[index], events.maxDiscoveryMs ?? Infinity);
        const deadline = Math.min(recovery.firstDeadline ?? Infinity, now + windowMs);
        let graceUsed = false;
        const renew = () => {
            if (phase !== 'waiting') return;
            const remaining = deadline - Date.now();
            const cooldown = policy?.cooldownMs(network.relays) ?? 0;
            // Keep listening throughout a rate limit. A real negotiation can
            // still win and cancel this timer without reopening any socket.
            if (cooldown > 0) {
                timer = setTimeout(renew, Math.max(remaining, cooldown));
                return;
            }
            // A slow answer can outlive either refresh deadline. Preserve the
            // current offer once per room, without starting negotiation or TURN.
            if (!graceUsed && session?.pendingLocalOffer) {
                graceUsed = true;
                timer = setTimeout(renew, localOfferGraceMs);
                return;
            }
            if (remaining > 0) {
                if (!early || !policy.reserveEarlyRefresh(network.relays)) {
                    timer = setTimeout(renew, remaining);
                    return;
                }
                recovery.firstDeadline = deadline;
            } else {
                recovery.firstDeadline = undefined;
                recovery.silentAttempts = Math.min(index + 1, discoveryWindows.length - 1);
            }
            stop();
            try { events.idle?.(); }
            finally { interrupt(); }
        };
        timer = setTimeout(renew, early ? earlyRefreshMs : Math.max(0, deadline - now));
    }
    function negotiating() {
        if (phase !== 'waiting') return;
        clearTimeout(timer);
        phase = 'negotiating';
        if (events.recovery) events.recovery.firstDeadline = undefined;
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
        if (events.recovery) {
            events.recovery.silentAttempts = 0;
            events.recovery.firstDeadline = undefined;
        }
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
        pause() { monitor?.pause(); },
        probe() { monitor?.probe(); }
    };
}
