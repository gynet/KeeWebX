import { afterEach, beforeEach, expect, jest, mock, setSystemTime, test } from 'bun:test';
import { network } from '../../p2p/tests/link';
import { presenceStaleMs } from '../src/catalog';
import { peerSession, type DiscoveryRecovery } from '../src/peer-session';

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

for (const role of ['browser', 'headless'] as const) {
    test(role + ' renews silent subscriptions after startup and loss with a capped backoff, never TURN', () => {
        const recovery = { silentAttempts: 0 };
        const interrupted = mock(() => {}), timeout = mock(() => {}), idle = mock(() => {});
        const requestRelay = mock(async () => { throw Error('unexpected TURN request'); });
        const start = () => {
            const session = peerSession({ ...network, requestRelay }, { role, recovery, timeout, idle }, interrupted);
            session.watchDiscovery();
            return session;
        };
        for (const [index, seconds] of [30, 90, 240, 600, 600].entries()) {
            const silent = start();
            jest.advanceTimersByTime(seconds * 1000 - 1);
            silent.watchDiscovery();
            expect(interrupted).toHaveBeenCalledTimes(index);
            jest.advanceTimersByTime(1);
            expect(interrupted).toHaveBeenCalledTimes(index + 1);
            expect(idle).toHaveBeenCalledTimes(index + 1);
            expect(silent.waitingForPeer).toBe(false);
            silent.negotiating();
            expect(silent.listed()).toBe(false);
        }
        const live = start();
        live.negotiating();
        expect(live.listed()).toBe(true);
        expect(recovery.silentAttempts).toBe(0);
        jest.advanceTimersByTime(3_600_000);
        expect(live.ready).toBe(true);
        live.stop();
        start();
        jest.advanceTimersByTime(30_000);
        expect(idle).toHaveBeenCalledTimes(6);
        expect(timeout).not.toHaveBeenCalled();
        expect(requestRelay).not.toHaveBeenCalled();
        start().stop();
        expect(jest.getTimerCount()).toBe(0);
    });
}

test('the last second of recovery cannot truncate a new negotiation or delay its own timeout', () => {
    const interrupted = mock(() => {});
    const session = peerSession(network, { recovery: { silentAttempts: 0 } }, interrupted);
    session.watchDiscovery();
    jest.advanceTimersByTime(29_999);
    session.negotiating();
    jest.advanceTimersByTime(44_999);
    expect(interrupted).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
});

test('a short discovery cap still honors relay cooldown, a pending answer and the full TURN window', () => {
    const interrupted = mock(() => {});
    const requestRelay = mock(async () => { throw Error('unexpected relay request'); });
    const recovery = { silentAttempts: 3 };
    const start = () => peerSession({ ...network, requestRelay }, { role: 'browser', recovery, maxDiscoveryMs: 90_000 }, interrupted);
    const idle = start();
    idle.watchDiscovery();
    jest.advanceTimersByTime(89_999);
    expect(idle.waitingForPeer).toBe(true);
    jest.advanceTimersByTime(1);
    expect(interrupted).toHaveBeenCalledTimes(1);
    const retry = start();
    const until = Date.now() + 120_000;
    retry.watchDiscovery({ cooldownMs: () => Math.max(0, until - Date.now()), reserveEarlyRefresh: () => false },
        { pendingLocalOffer: true });
    jest.advanceTimersByTime(129_999);
    expect(retry.waitingForPeer).toBe(true);
    retry.negotiating();
    jest.advanceTimersByTime(74_999);
    expect(retry.listed()).toBe(true);
    retry.stop();
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(requestRelay).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
});

for (const relay of [false, true]) {
    test(`only a matched peer gets a single ${relay ? 75 : 45}s negotiation deadline`, () => {
        const requestRelay = mock(async () => { throw Error('unexpected relay request'); });
        const negotiating = mock(() => {}), timeout = mock(() => {}), closed = mock(() => {});
        const session = peerSession(relay ? { ...network, requestRelay } : network, { negotiating, timeout }, closed);
        jest.advanceTimersByTime(3_600_000);
        expect(session.waitingForPeer).toBe(true);
        expect(jest.getTimerCount()).toBe(0);
        session.negotiating();
        expect(session.waitingForPeer).toBe(false);
        jest.advanceTimersByTime(relay ? 74_999 : 44_999);
        session.negotiating();
        expect(negotiating).toHaveBeenCalledTimes(1);
        expect(timeout).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(timeout).toHaveBeenCalledTimes(1);
        expect(closed).toHaveBeenCalledTimes(1);
        expect(session.listed()).toBe(false);
        session.negotiating();
        session.probe();
        expect(session.ready).toBe(false);
        expect(requestRelay).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
    });
}

test('a listing queued beyond the deadline cannot win the race with a suspended timer', () => {
    const timeout = mock(() => {}), closed = mock(() => {});
    const session = peerSession(network, { timeout }, closed);
    session.negotiating();
    setSystemTime(Date.now() + 45_000);
    expect(session.listed()).toBe(false);
    jest.advanceTimersByTime(60_000);
    expect(timeout).toHaveBeenCalledTimes(1);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(session.ready).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
});

test('stopping during negotiation suppresses both timeout and late activation', () => {
    const timeout = mock(() => {}), closed = mock(() => {});
    const session = peerSession(network, { timeout }, closed);
    session.negotiating();
    session.stop();
    expect(session.listed()).toBe(false);
    jest.advanceTimersByTime(60_000);
    expect(timeout).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
});

test.each(['reply', 'rejection'])('pause drops queued probes and ignores an old %s after resume', async outcome => {
    const stale = Promise.withResolvers<number>(), fresh = Promise.withResolvers<number>();
    const ping = mock(() => fresh.promise).mockImplementationOnce(() => stale.promise);
    const closed = mock(() => {});
    const replies: number[] = [];
    const session = peerSession(network, {
        role: 'browser', heartbeat(event, ms) { if (event === 'ack') replies.push(ms!); }
    }, closed);
    const settle = () => new Promise<void>(resolve => setImmediate(resolve));
    try {
        session.negotiating();
        session.listed(ping);
        session.probe();
        session.pause();
        await settle();
        expect(ping).not.toHaveBeenCalled();
        session.probe();
        await settle();
        expect(ping).toHaveBeenCalledTimes(1);
        session.pause();
        expect(jest.getTimerCount()).toBe(0);
        session.probe();
        await settle();
        expect(ping).toHaveBeenCalledTimes(2);
        if (outcome === 'reply') stale.resolve(99);
        else stale.reject(Error('before pause'));
        await settle();
        expect(replies).toEqual([]);
        fresh.resolve(7);
        await settle();
        expect(replies).toEqual([7]);
        expect(closed).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(1);
    } finally { session.stop(); }
});

test('a timed-out neighbor and its late reply do not disturb another peer or its replacement', async () => {
    const late = Promise.withResolvers<number>();
    const closed = mock(() => {});
    const healthy = peerSession(network, { role: 'browser' }, closed);
    const lost = mock(() => {});
    const stale = peerSession(network, { role: 'browser' }, lost);
    const replacement = peerSession(network, { role: 'browser' }, closed);
    const ping = mock(async () => 5);
    const nextPing = mock(async () => 3);
    const settle = () => new Promise<void>(resolve => setImmediate(resolve));
    try {
        healthy.negotiating();
        stale.negotiating();
        healthy.listed(ping);
        stale.listed(() => late.promise);
        jest.advanceTimersByTime(25_000);
        await settle();
        jest.advanceTimersByTime(12_000);
        expect(lost).toHaveBeenCalledTimes(1);
        expect(healthy.ready).toBe(true);
        replacement.negotiating();
        replacement.listed(nextPing);
        late.resolve(2);
        await settle();
        expect(stale.ready).toBe(false);
        expect(jest.getTimerCount()).toBe(2);
        jest.advanceTimersByTime(13_000);
        await settle();
        expect(ping).toHaveBeenCalledTimes(2);
        expect(nextPing).not.toHaveBeenCalled();
        jest.advanceTimersByTime(12_000);
        await settle();
        expect(nextPing).toHaveBeenCalledTimes(1);
        expect(closed).not.toHaveBeenCalled();
    } finally {
        healthy.stop();
        stale.stop();
        replacement.stop();
    }
    expect(jest.getTimerCount()).toBe(0);
});

for (const role of ['browser', 'headless'] as const) {
    test(`${role} starts its own cadence only after listing and wake probes share one deadline`, async () => {
        const interval = role === 'browser' ? 25_000 : 15_000;
        expect(presenceStaleMs(role)).toBe(role === 'browser' ? 45_000 : 35_000);
        const timeout = mock(() => {}), closed = mock(() => {});
        const events: string[] = [];
        const session = peerSession(network, { role, timeout, heartbeat: event => events.push(event) }, closed);
        session.negotiating();
        session.probe();
        jest.advanceTimersByTime(40_000);
        expect(events).toEqual([]);
        const ack = Promise.withResolvers<number>();
        const ping = mock(() => ack.promise);
        expect(session.listed(ping)).toBe(true);
        jest.advanceTimersByTime(interval - 1);
        expect(events).toEqual([]);
        jest.advanceTimersByTime(1);
        session.probe();
        await Promise.resolve();
        expect(ping).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(11_999);
        expect(session.ready).toBe(true);
        jest.advanceTimersByTime(1);
        expect(session.ready).toBe(false);
        ack.resolve(5);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(events).toEqual(['sent', 'timeout']);
        expect(timeout).not.toHaveBeenCalled();
        expect(closed).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(0);
    });
}

for (const role of ['browser', 'headless'] as const) {
    test(role + ' takes one early refresh and preserves the original silent deadline', () => {
        const recovery: DiscoveryRecovery = { silentAttempts: 0 };
        const policy = { cooldownMs: () => 0, reserveEarlyRefresh: mock(() => true) };
        const idle = mock(() => {}), interrupted = mock(() => {});
        const requestRelay = mock(async () => { throw Error('unexpected TURN request'); });
        const start = () => {
            const session = peerSession({ ...network, requestRelay }, { role, recovery, idle }, interrupted);
            session.watchDiscovery(policy);
            return session;
        };
        const original = start();
        jest.advanceTimersByTime(2999);
        expect(original.waitingForPeer).toBe(true);
        jest.advanceTimersByTime(1);
        expect(interrupted).toHaveBeenCalledTimes(1);
        expect(idle).toHaveBeenCalledTimes(1);
        expect(recovery.silentAttempts).toBe(0);
        jest.advanceTimersByTime(750);
        start();
        jest.advanceTimersByTime(26_249);
        expect(idle).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1);
        expect(idle).toHaveBeenCalledTimes(2);
        expect(recovery.silentAttempts).toBe(1);
        start();
        jest.advanceTimersByTime(90_000);
        expect(interrupted).toHaveBeenCalledTimes(3);
        expect(policy.reserveEarlyRefresh).toHaveBeenCalledTimes(1);
        expect(requestRelay).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
    });
}

test('a matched peer cancels the early refresh and keeps its full TURN window', () => {
    const policy = { cooldownMs: () => 0, reserveEarlyRefresh: mock(() => true) };
    const interrupted = mock(() => {});
    const session = peerSession({ ...network, requestRelay: async () => { throw Error(); } },
        { recovery: { silentAttempts: 0 } }, interrupted);
    session.watchDiscovery(policy);
    jest.advanceTimersByTime(2999);
    session.negotiating();
    jest.advanceTimersByTime(74_999);
    expect(policy.reserveEarlyRefresh).not.toHaveBeenCalled();
    expect(interrupted).not.toHaveBeenCalled();
    expect(session.listed()).toBe(true);
    session.stop();
    expect(jest.getTimerCount()).toBe(0);
});

test('one unanswered offer delays early renewal once and preserves the original deadline', () => {
    const recovery: DiscoveryRecovery = { silentAttempts: 0 };
    const policy = { cooldownMs: () => 0, reserveEarlyRefresh: mock(() => true) };
    const interrupted = mock(() => {});
    const start = Date.now();
    const session = peerSession(network, { recovery }, interrupted);
    session.watchDiscovery(policy, { pendingLocalOffer: true });
    jest.advanceTimersByTime(12_999);
    expect(interrupted).not.toHaveBeenCalled();
    expect(policy.reserveEarlyRefresh).not.toHaveBeenCalled();
    expect(session.waitingForPeer).toBe(true);
    expect(session.ready).toBe(false);
    jest.advanceTimersByTime(1);
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(policy.reserveEarlyRefresh).toHaveBeenCalledTimes(1);
    expect(recovery).toEqual({ silentAttempts: 0, firstDeadline: start + 30_000 });
    expect(jest.getTimerCount()).toBe(0);
});

test('a late offer at the ordinary deadline gets one bounded grace period before backoff', () => {
    const recovery: DiscoveryRecovery = { silentAttempts: 0 };
    const policy = { cooldownMs: () => 0, reserveEarlyRefresh: mock(() => true) };
    const interrupted = mock(() => {});
    const first = peerSession(network, { recovery }, interrupted);
    first.watchDiscovery(policy);
    jest.advanceTimersByTime(3500);
    expect(interrupted).toHaveBeenCalledTimes(1);
    const replacement = peerSession(network, { recovery }, interrupted);
    const channel = { pendingLocalOffer: false };
    replacement.watchDiscovery(policy, channel);
    jest.advanceTimersByTime(26_499);
    channel.pendingLocalOffer = true;
    jest.advanceTimersByTime(10_000);
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(replacement.waitingForPeer).toBe(true);
    jest.advanceTimersByTime(1);
    expect(interrupted).toHaveBeenCalledTimes(2);
    expect(recovery.silentAttempts).toBe(1);
    expect(recovery.firstDeadline).toBeUndefined();
    expect(policy.reserveEarlyRefresh).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
});

test('a rate limit during offer grace still blocks refresh and cannot grant a second grace period', () => {
    const interrupted = mock(() => {});
    let limitedUntil = 0;
    const policy = {
        cooldownMs: () => Math.max(0, limitedUntil - Date.now()),
        reserveEarlyRefresh: mock(() => true)
    };
    const session = peerSession(network, { recovery: { silentAttempts: 0 } }, interrupted);
    session.watchDiscovery(policy, { pendingLocalOffer: true });
    jest.advanceTimersByTime(3000);
    limitedUntil = Date.now() + 60_000;
    jest.advanceTimersByTime(59_999);
    expect(interrupted).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(policy.reserveEarlyRefresh).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
});

test('a rate limit preserves the existing subscription and extends if the provider asks again', () => {
    let blockedUntil = Date.now() + 60_000;
    const policy = {
        cooldownMs: () => Math.max(0, blockedUntil - Date.now()),
        reserveEarlyRefresh: mock(() => true)
    };
    const interrupted = mock(() => {});
    const session = peerSession(network, { recovery: { silentAttempts: 0 } }, interrupted);
    session.watchDiscovery(policy);
    jest.advanceTimersByTime(59_000);
    blockedUntil += 60_000;
    jest.advanceTimersByTime(60_999);
    expect(session.waitingForPeer).toBe(true);
    expect(interrupted).not.toHaveBeenCalled();
    expect(policy.reserveEarlyRefresh).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
});

test('a denied early refresh retains the regular deadline and a stopped listener stays stopped', () => {
    const policy = { cooldownMs: () => 0, reserveEarlyRefresh: mock(() => false) };
    const interrupted = mock(() => {});
    const start = () => {
        const session = peerSession(network, { recovery: { silentAttempts: 0 } }, interrupted);
        session.watchDiscovery(policy);
        return session;
    };
    const active = start();
    const cancelled = start();
    jest.advanceTimersByTime(3000);
    cancelled.stop();
    jest.advanceTimersByTime(26_999);
    expect(active.waitingForPeer).toBe(true);
    jest.advanceTimersByTime(1);
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
});

test('detached catalog callbacks retain their session and interrupt even if a timeout listener throws', () => {
    const closed = mock(() => {});
    const session = peerSession(network, {
        recovery: { silentAttempts: 0 },
        timeout() { throw Error('listener failure'); }
    }, closed);
    const { watchDiscovery, negotiating, listed, stop } = session;
    watchDiscovery();
    negotiating();
    expect(session.waitingForPeer).toBe(false);
    setSystemTime(Date.now() + 45_000);
    expect(() => listed()).toThrow('listener failure');
    expect(closed).toHaveBeenCalledTimes(1);
    expect(session.ready).toBe(false);
    stop();
    expect(jest.getTimerCount()).toBe(0);
});
