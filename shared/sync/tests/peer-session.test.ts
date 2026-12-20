import { afterEach, beforeEach, expect, jest, mock, setSystemTime, test } from 'bun:test';
import { network } from '../../p2p/tests/link';
import { presenceStaleMs } from '../src/catalog';
import { peerSession } from '../src/peer-session';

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
