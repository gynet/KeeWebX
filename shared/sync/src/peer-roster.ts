import { presenceStaleMs, type HeartbeatEvent, type PeerRole } from './heartbeat';
import { createPeerRetry } from './retry';
import type { DiscoveryRecovery } from './peer-session';

export type PeerPresence = 'online' | 'connecting' | 'disconnected';

export interface PeerLink {
    probe(): void;
    stop(): void;
}

/** Callbacks belong to one attempt. A late callback cannot replace a newer link. */
export interface PeerAttempt {
    readonly recovery: DiscoveryRecovery;
    readonly peerSlot: number;
    current(): boolean;
    idle(): void;
    negotiating(): void;
    ready(): void;
    heartbeat(event: HeartbeatEvent): void;
    failed(): void;
}

export interface PeerRosterOptions<Member> {
    role: PeerRole;
    read(): Promise<readonly Member[]>;
    samePair(previous: Member, next: Member): boolean;
    changed(): void;
    connected?(key: string): void;
    /** Only the initial ready event and acknowledged probes count. */
    seen?(member: Member, time: number): void;
    stopped?(key: string): void;
    retry?(peerSlot: number, retryMs: number): void;
    now?(): number;
}

type OpenPeer<Member, Link> = (member: Member, events: PeerAttempt) => Promise<Link>;

interface Attempt<Link> {
    openedAt: number;
    negotiating?: boolean;
    seen?: number;
    link?: Link;
}

interface Entry<Member, Link> {
    member: Member;
    peerSlot: number;
    recovery: DiscoveryRecovery;
    failures: number;
    retryAt: number;
    connectionFailed?: boolean;
    retryDelay: ReturnType<typeof createPeerRetry>;
    lastWakeRestart?: number;
    lastManualRetry?: number;
    unconfirmed?: boolean;
    attempt?: Attempt<Link>;
}

interface ManualRefresh {
    promise: Promise<void>;
    resolve(): void;
    timer: ReturnType<typeof setTimeout>;
    // The slot survives retries and renames but changes on re-pairing.
    waiting: Set<number>;
    scanned: boolean;
}

const scanDelay = 5000;
const manualRetryInterval = 15_000;

/**
 * Maintains one live session per paired device. The host drives tick and
 * supplies discovery. Only a ready link or its own heartbeat can prove
 * presence. Roster updates and wake events never assert connectivity.
 */
export class PeerRoster<Member extends { key: string }, Link extends PeerLink = PeerLink> {
    private entries = new Map<string, Entry<Member, Link>>();
    private refreshing?: ManualRefresh;
    private holds = new Map<string, number>();
    private scan?: { started: number };
    private nextScan = 0;
    private nextForegroundScan = 0;
    private lastTick?: number;
    private nextPeerSlot = 0;
    private readonly staleAfter: number;

    constructor(private readonly options: PeerRosterOptions<Member>) {
        this.staleAfter = presenceStaleMs(options.role);
    }

    private now() { return this.options.now?.() ?? Date.now(); }

    link(key: string) { return this.entries.get(key)?.attempt?.link; }

    *links() {
        for (const entry of this.entries.values()) {
            if (entry.attempt?.link) yield entry.attempt.link;
        }
    }

    status(key: string): PeerPresence {
        const attempt = this.entries.get(key)?.attempt;
        if (attempt?.seen !== undefined && this.now() - attempt.seen < this.staleAfter) return 'online';
        return attempt?.negotiating ? 'connecting' : 'disconnected';
    }

    /** A display hint only. A silent discovery room cannot prove a device is offline. */
    activity(key: string) {
        const status = this.status(key);
        const entry = this.entries.get(key);
        if (status !== 'disconnected' || !entry) return status;
        if (entry.attempt?.seen === undefined && !this.holds.has(key) &&
            (entry.attempt || entry.retryAt <= this.now())) return 'discovering';
        return entry.connectionFailed ? 'failed' : status;
    }

    wake(networkChanged = false, focusOnly = false) {
        const now = this.now();
        const slept = this.lastTick !== undefined && now - this.lastTick > this.staleAfter;
        this.lastTick = now;
        // Coalesce focus, resume and visibility events. A suspended read
        // must not prevent a fresh read after a long sleep.
        if (slept || (!networkChanged && now >= this.nextForegroundScan)) {
            this.nextForegroundScan = now + scanDelay;
            this.scan = undefined;
            if (this.nextScan === Infinity) this.nextScan = 0;
        }
        for (const [key, entry] of this.entries) {
            const { attempt } = entry;
            if (!attempt) {
                // Keep the retry budget. A deadline calculated on the previous
                // network must not shorten or lengthen the next subscription.
                if (slept || networkChanged) {
                    entry.recovery.silentAttempts = 0;
                    entry.recovery.firstDeadline = undefined;
                }
                continue;
            }
            if (attempt.seen !== undefined) {
                attempt.link?.probe();
                continue;
            }
            if (!slept) {
                // Frequent network hints must not starve relay fallback.
                if (attempt.negotiating) continue;
                // A foreground return can restore a dropped subscription
                // long before an established peer would be considered stale.
                const since = networkChanged ? entry.lastWakeRestart : attempt.openedAt;
                const minimumAge = networkChanged || focusOnly ? this.staleAfter : scanDelay;
                if (since !== undefined && now - since < minimumAge) continue;
            }
            entry.lastWakeRestart = now;
            entry.recovery.silentAttempts = 0;
            entry.recovery.firstDeadline = undefined;
            this.restart(key);
        }
    }

    // Manual refresh should never replace a live channel or an outstanding
    // offer. Reuse the same per-peer retry budget as the individual button.
    refresh(canRetry: (key: string) => boolean, timeoutMs: number): Promise<void> {
        if (this.refreshing) return this.refreshing.promise;
        let resolve!: () => void;
        const promise = new Promise<void>(done => { resolve = done; });
        const waiting = new Set(Array.from(this.entries.values(), entry => entry.peerSlot));
        const timer = setTimeout(() => {
            if (this.refreshing?.promise !== promise) return;
            // This is a display deadline. Leave the authenticated session
            // and its independent heartbeat timeout intact.
            for (const entry of this.entries.values()) {
                if (waiting.has(entry.peerSlot)) entry.unconfirmed = true;
            }
            this.cancelRefresh();
            if (waiting.size) this.options.changed();
        }, timeoutMs);
        this.refreshing = { promise, resolve, timer, waiting, scanned: false };
        this.rescan();
        for (const [key, entry] of this.entries) {
            if (this.refreshing?.promise !== promise) break;
            if (entry.attempt?.seen !== undefined) entry.attempt.link?.probe();
            else if (canRetry(key)) this.retry(key);
        }
        return promise;
    }

    unconfirmed(key: string) { return this.entries.get(key)?.unconfirmed === true; }

    cancelRefresh() {
        const refresh = this.refreshing;
        if (!refresh) return;
        this.refreshing = undefined;
        clearTimeout(refresh.timer);
        refresh.resolve();
    }

    private finishIfConfirmed() {
        if (this.refreshing?.scanned && !this.refreshing.waiting.size) this.cancelRefresh();
    }

    private confirm(entry: Entry<Member, Link>) {
        entry.unconfirmed = false;
        this.refreshing?.waiting.delete(entry.peerSlot);
        this.finishIfConfirmed();
    }

    rescan() {
        if (this.refreshing) this.refreshing.scanned = false;
        this.scan = undefined;
        this.nextScan = 0;
    }

    reset() {
        this.cancelRefresh();
        this.rescan();
        this.nextForegroundScan = 0;
        this.lastTick = undefined;
        for (const entry of this.entries.values()) this.stop(entry);
        this.entries.clear();
    }

    invalidate(key: string) {
        this.rescan();
        const entry = this.entries.get(key);
        if (entry) {
            this.refreshing?.waiting.delete(entry.peerSlot);
            this.stop(entry);
        }
        this.entries.delete(key);
    }

    restart(key: string) {
        const entry = this.entries.get(key);
        if (!entry) return;
        this.stop(entry);
        entry.retryAt = 0;
    }

    /** Renew one silent subscription or retry a failed connection. An expired
     * presence timestamp alone must never tear down an established channel. */
    retry(key: string) {
        const entry = this.entries.get(key);
        if (!entry || this.holds.has(key)) return false;
        const now = this.now();
        const { attempt, lastManualRetry } = entry;
        if (lastManualRetry !== undefined && now - lastManualRetry < manualRetryInterval) return false;
        if (attempt && (!attempt.link || attempt.negotiating || attempt.seen !== undefined ||
            now - attempt.openedAt < scanDelay)) return false;
        entry.lastManualRetry = now;
        entry.recovery.silentAttempts = 0;
        entry.recovery.firstDeadline = undefined;
        this.restart(key);
        return true;
    }

    /** A peer stays suspended until every concurrent operation releases it. */
    hold(key: string) {
        this.holds.set(key, (this.holds.get(key) ?? 0) + 1);
        this.restart(key);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const remaining = this.holds.get(key)! - 1;
            if (remaining) this.holds.set(key, remaining);
            else this.holds.delete(key);
        };
    }

    private stop(entry: Entry<Member, Link>) {
        const { attempt } = entry;
        if (!attempt) return;
        // Retire callbacks before stop can synchronously signal a disconnect.
        entry.attempt = undefined;
        attempt.link?.stop();
        this.options.stopped?.(entry.member.key);
        this.options.changed();
    }

    private reconcile(list: readonly Member[], removed?: (key: string) => void) {
        const additions = new Map(list.map(member => [member.key, member]));
        let changed = false;
        for (const [key, entry] of this.entries) {
            const next = additions.get(key);
            if (next && this.options.samePair(entry.member, next)) {
                entry.member = next;
                additions.delete(key);
                continue;
            }
            changed = true;
            this.entries.delete(key);
            this.refreshing?.waiting.delete(entry.peerSlot);
            removed?.(key);
            this.stop(entry);
        }
        for (const [key, member] of additions) {
            const peerSlot = ++this.nextPeerSlot;
            this.refreshing?.waiting.add(peerSlot);
            this.entries.set(key, { member, peerSlot, failures: 0, retryAt: 0,
                retryDelay: createPeerRetry(), recovery: { silentAttempts: 0 } });
        }
        if (changed || additions.size) this.options.changed();
    }

    tick(allowed: () => boolean, open: OpenPeer<Member, Link>, removed?: (key: string) => void) {
        if (!allowed()) return this.reset();
        const now = this.now();
        if (this.lastTick !== undefined && now - this.lastTick > this.staleAfter) this.wake(true);
        this.lastTick = now;
        const connect = () => {
            for (const entry of this.entries.values()) {
                // Before open() returns there may be no channel and hence no
                // discovery timer, e.g. a suspended browser storage read.
                const pending = entry.attempt;
                if (pending && !pending.link && !pending.negotiating && pending.seen === undefined &&
                    this.now() - pending.openedAt >= this.staleAfter) this.stop(entry);
                if (entry.attempt || this.holds.has(entry.member.key) || entry.retryAt > this.now()) continue;
                void this.start(entry, allowed, open);
            }
        };
        if (this.nextScan === Infinity) return connect();
        if (this.nextScan > now || (this.scan && now - this.scan.started < this.staleAfter)) return;
        const scan = this.scan = { started: now };
        void this.options.read().then(list => {
            if (this.scan !== scan || !allowed()) return;
            this.reconcile(list, removed);
            if (this.scan !== scan) return;
            this.nextScan = Infinity;
            // A cold roster can be empty until the async read adds peers.
            // Also retire removed pairings before accepting an all-clear.
            if (this.refreshing) {
                this.refreshing.scanned = true;
                this.finishIfConfirmed();
            }
            connect();
        }).catch(() => {
            if (this.scan === scan) this.nextScan = this.now() + scanDelay;
        }).finally(() => { if (this.scan === scan) this.scan = undefined; });
    }

    private async start(entry: Entry<Member, Link>, allowed: () => boolean, open: OpenPeer<Member, Link>) {
        const { key } = entry.member;
        const attempt: Attempt<Link> = { openedAt: this.now() };
        entry.attempt = attempt;
        entry.connectionFailed = false;
        // Initial discovery and wake already announce a roster change.
        if (entry.retryAt) this.options.changed();
        entry.retryAt = 0;
        const current = () => entry.attempt === attempt && allowed();
        let idle = false;
        const failed = () => {
            if (entry.attempt !== attempt) return;
            // The discovery window already backs off. Keep the gap between
            // subscriptions short, even if the other device was away for days.
            const reason = idle ? 'idle' : attempt.seen !== undefined ? 'disconnected' : 'failure';
            const retry = entry.retryDelay(reason, idle ? 1 : ++entry.failures, this.now());
            entry.connectionFailed = reason === 'failure';
            entry.retryAt = this.now() + retry;
            this.stop(entry);
            this.options.retry?.(entry.peerSlot, retry);
        };
        try {
            const link = await open(entry.member, {
                current, failed, recovery: entry.recovery, peerSlot: entry.peerSlot,
                idle: () => { idle = true; },
                negotiating: () => {
                    // A parked page can miss this one-shot transition. Keep
                    // the attempt phase, never grant presence while suspended.
                    if (entry.attempt !== attempt || attempt.negotiating || attempt.seen !== undefined) return;
                    attempt.negotiating = true;
                    if (current()) this.options.changed();
                },
                ready: () => {
                    if (!current() || attempt.seen !== undefined) return;
                    attempt.negotiating = false;
                    attempt.seen = this.now();
                    entry.failures = 0;
                    this.confirm(entry);
                    this.options.seen?.(entry.member, attempt.seen);
                    this.options.connected?.(key);
                    this.options.changed();
                },
                heartbeat: event => {
                    if (!current() || attempt.seen === undefined) return;
                    if (event === 'ack') {
                        const notify = entry.unconfirmed || this.status(key) !== 'online';
                        attempt.seen = this.now();
                        this.confirm(entry);
                        this.options.seen?.(entry.member, attempt.seen);
                        if (notify) this.options.changed();
                    } else if (event === 'sleep_gap') this.options.changed();
                }
            });
            if (entry.attempt !== attempt) return link.stop();
            attempt.link = link;
            if (!allowed()) this.stop(entry);
        } catch { failed(); }
    }
}
