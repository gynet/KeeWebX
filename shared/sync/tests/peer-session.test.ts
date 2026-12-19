import { afterEach, beforeEach, expect, jest, mock, setSystemTime, test } from 'bun:test';
import { network } from '../../p2p/tests/link';
import { presenceStaleMs } from '../src/catalog';
import { peerSession } from '../src/peer-session';

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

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
