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
    const session = new PeerLifecycle(network, events, interrupt);
    // Catalog passes these callbacks to the transport independently.
    return {
        get waitingForPeer() { return session.phase === 'waiting'; },
        get ready() { return session.phase === 'ready'; },
        watchDiscovery: session.watchDiscovery.bind(session),
        negotiating: session.negotiating.bind(session),
        listed: session.listed.bind(session),
        stop: session.stop.bind(session),
        pause: session.pause.bind(session),
        probe: session.probe.bind(session)
    };
}

interface DiscoveryWindow {
    policy?: DiscoveryPolicy;
    session?: Pick<Session, 'pendingLocalOffer'>;
    recovery: DiscoveryRecovery;
    index: number;
    early: boolean;
    deadline: number;
    graceUsed: boolean;
}

class PeerLifecycle {
    phase: 'waiting' | 'negotiating' | 'ready' | 'stopped' = 'waiting';
    private expiresAt = 0;
    private timer?: ReturnType<typeof setTimeout>;
    private monitor?: ReturnType<typeof heartbeat>;

    constructor(private readonly network: Network, private readonly events: PeerSessionEvents,
        private readonly interrupt: () => void) {}

    stop() {
        this.phase = 'stopped';
        clearTimeout(this.timer);
        this.monitor?.stop();
    }

    private disconnect(reason?: 'idle' | 'timeout') {
        const { interrupt } = this;
        this.stop();
        try { if (reason) this.events[reason]?.(); }
        finally { interrupt(); }
    }

    private expire() {
        if (this.phase === 'negotiating') this.disconnect('timeout');
    }

    watchDiscovery(policy?: DiscoveryPolicy, session?: Pick<Session, 'pendingLocalOffer'>) {
        const { recovery } = this.events;
        if (!recovery || this.phase !== 'waiting' || this.timer !== undefined) return;
        const index = recovery.silentAttempts;
        const early = !!policy && index === 0 && recovery.firstDeadline === undefined;
        const now = Date.now();
        const windowMs = Math.min(discoveryWindows[index], this.events.maxDiscoveryMs ?? Infinity);
        const deadline = Math.min(recovery.firstDeadline ?? Infinity, now + windowMs);
        const room = { policy, session, recovery, index, early, deadline, graceUsed: false };
        this.schedule(room, early ? earlyRefreshMs : Math.max(0, deadline - now));
    }

    private schedule(room: DiscoveryWindow, delay: number) {
        this.timer = setTimeout(() => this.renew(room), delay);
    }

    private renew(room: DiscoveryWindow) {
        if (this.phase !== 'waiting') return;
        const { policy, session, recovery, index, deadline } = room;
        const remaining = deadline - Date.now();
        const cooldown = policy?.cooldownMs(this.network.relays) ?? 0;
        // Keep listening throughout a rate limit. A real negotiation can
        // still win and cancel this timer without reopening any socket.
        if (cooldown > 0) return this.schedule(room, Math.max(remaining, cooldown));
        // A slow answer can outlive either refresh deadline. Preserve the
        // current offer once per room, without starting negotiation or TURN.
        if (!room.graceUsed && session?.pendingLocalOffer) {
            room.graceUsed = true;
            return this.schedule(room, localOfferGraceMs);
        }
        if (remaining > 0) {
            if (!room.early || !policy?.reserveEarlyRefresh(this.network.relays)) return this.schedule(room, remaining);
            recovery.firstDeadline = deadline;
        } else {
            recovery.firstDeadline = undefined;
            recovery.silentAttempts = Math.min(index + 1, discoveryWindows.length - 1);
        }
        this.disconnect('idle');
    }

    negotiating() {
        if (this.phase !== 'waiting') return;
        clearTimeout(this.timer);
        this.phase = 'negotiating';
        if (this.events.recovery) this.events.recovery.firstDeadline = undefined;
        const timeout = this.network.requestRelay ? 75_000 : 45_000;
        this.expiresAt = Date.now() + timeout;
        this.timer = setTimeout(() => this.expire(), timeout);
        this.events.negotiating?.();
    }

    listed(ping?: () => Promise<number>) {
        if (this.phase !== 'negotiating') return false;
        // A queued listing can run before its overdue timer after wake.
        if (Date.now() >= this.expiresAt) {
            this.expire();
            return false;
        }
        clearTimeout(this.timer);
        this.phase = 'ready';
        if (this.events.recovery) {
            this.events.recovery.silentAttempts = 0;
            this.events.recovery.firstDeadline = undefined;
        }
        if (ping) this.monitor = heartbeat(ping, () => this.disconnect(), this.events.heartbeat, this.events.role);
        return true;
    }

    pause() { this.monitor?.pause(); }
    probe() { this.monitor?.probe(); }
}
