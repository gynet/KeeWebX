import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { PeerRoster, type PeerAttempt } from '../src/peer-roster';

interface Member {
    key: string;
    revision: number;
    name?: string;
}
const first: Member = { key: 'first', revision: 1 };
const second: Member = { key: 'second', revision: 1 };

function fixture(role: 'browser' | 'headless' = 'browser') {
    let now = 0;
    let allowed = true;
    const read = mock(async (): Promise<Member[]> => [first, second]);
    const connected = mock((_key: string) => {});
    const seen = mock((_member: Member, _time: number) => {});
    const changed = mock(() => {});
    const removed = mock((_key: string) => {});
    const stopped = mock((_key: string) => {});
    const sessions: {
        member: Member;
        events: PeerAttempt;
        stop: ReturnType<typeof mock>;
        probe: ReturnType<typeof mock>;
    }[] = [];
    const roster = new PeerRoster<Member>({
        role, now: () => now, read, connected, stopped, seen, changed,
        samePair: (a, b) => a.revision === b.revision
    });
    const opening = mock(async (_member: Member) => {});
    const open = async (member: Member, events: PeerAttempt) => {
        const link = { member, events, stop: mock(events.failed), probe: mock() };
        sessions.push(link);
        await opening(member);
        return link;
    };
    async function tick(ms = 0) {
        now += ms;
        roster.tick(() => allowed, open, removed);
        await new Promise<void>(resolve => setImmediate(resolve));
    }
    return { roster, read, connected, removed, stopped, seen, changed, sessions, opening, tick,
        permit(value: boolean) { allowed = value; } };
}

test('only readiness and real acknowledgements stamp the current pairing without repainting every probe', async () => {
    const { roster, sessions, read, seen, changed, tick } = fixture();
    await tick(100);
    const [original] = sessions;
    original.events.negotiating();
    original.events.heartbeat('ack');
    roster.wake(true);
    expect(seen).not.toHaveBeenCalled();
    original.events.ready();
    expect(seen).toHaveBeenCalledWith(first, 100);
    changed.mockClear();
    await tick(25000);
    original.events.ready();
    original.events.heartbeat('sent');
    expect(seen).toHaveBeenCalledTimes(1);
    original.events.heartbeat('ack');
    expect(seen).toHaveBeenLastCalledWith(first, 25100);
    expect(changed).not.toHaveBeenCalled();

    const newer = { ...first, revision: 2 };
    read.mockResolvedValueOnce([newer, second]);
    roster.rescan();
    await tick(5000);
    original.events.heartbeat('ack');
    original.events.ready();
    expect(seen).toHaveBeenCalledTimes(2);
    sessions.at(-1)!.events.ready();
    expect(seen).toHaveBeenLastCalledWith(newer, 30100);
});

for (const role of ['browser', 'headless'] as const) {
    test(`${role} presence expires independently and only a current heartbeat restores it`, async () => {
        const { roster, sessions, connected, tick, read } = fixture(role);
        await tick();
        const [a, b] = sessions;
        a.events.negotiating();
        a.events.heartbeat('ack');
        expect(roster.status(first.key)).toBe('connecting');
        expect(roster.status(second.key)).toBe('disconnected');
        a.events.ready();
        b.events.ready();
        await tick(role === 'browser' ? 44_999 : 34_999);
        expect(roster.status(first.key)).toBe('online');
        b.events.heartbeat('ack');
        await tick(1);
        a.events.ready(); // A repeated ready callback is not a probe response.
        expect(roster.status(first.key)).toBe('disconnected');
        expect(roster.status(second.key)).toBe('online');
        roster.wake(true);
        expect(a.probe).toHaveBeenCalledTimes(1);
        expect(roster.status(first.key)).toBe('disconnected');
        a.events.heartbeat('ack');
        expect(roster.status(first.key)).toBe('online');
        expect(connected).toHaveBeenCalledTimes(2);
        expect(read).toHaveBeenCalledTimes(1);
    });
}

test('replacement retires only the previous pairing and keeps renamed members connected', async () => {
    const { roster, sessions, read, tick, removed } = fixture();
    await tick();
    const [a, b] = sessions;
    a.events.ready();
    b.events.ready();
    read.mockResolvedValueOnce([{ ...first, revision: 2 }, { ...second, name: 'renamed' }]);
    roster.rescan();
    await tick();
    expect(removed).toHaveBeenCalledWith(first.key);
    expect(a.stop).toHaveBeenCalledTimes(1);
    expect(b.stop).not.toHaveBeenCalled();
    expect(sessions).toHaveLength(3);
    const next = sessions[2];
    expect(next.member.revision).toBe(2);
    a.events.ready();
    a.events.heartbeat('ack');
    expect(roster.status(first.key)).toBe('disconnected');
    next.events.ready();
    a.events.failed();
    expect(roster.status(first.key)).toBe('online');
    expect(next.stop).not.toHaveBeenCalled();
    expect(roster.link(first.key)).toBe(next);
});

test('a suspended read can be superseded and must not resurrect a removed member', async () => {
    const { roster, sessions, read, tick } = fixture();
    const stale = Promise.withResolvers<Member[]>();
    read.mockReturnValueOnce(stale.promise);
    read.mockResolvedValueOnce([second]);
    await tick();
    await tick(46_000);
    stale.resolve([first]);
    await tick();
    expect(sessions.map(s => s.member.key)).toEqual([second.key]);
    expect(read).toHaveBeenCalledTimes(2);
    roster.reset();
    expect(sessions[0].stop).toHaveBeenCalledTimes(1);
    expect([...roster.links()]).toEqual([]);
});

test('a failed read waits for retry and a blocked runtime cannot reopen a device', async () => {
    const { tick, read, sessions, permit } = fixture();
    read.mockRejectedValueOnce(Error('temporarily unavailable'));
    await tick();
    await tick(4999);
    expect(read).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(sessions).toHaveLength(2);
    permit(false);
    await tick();
    for (const session of sessions) {
        expect(session.events.current()).toBe(false);
        expect(session.stop).toHaveBeenCalledTimes(1);
    }
    await tick(10_000);
    expect(read).toHaveBeenCalledTimes(2);
    permit(true);
    await tick();
    expect(sessions).toHaveLength(4);
});

test('a stalled local open is superseded without replacing a healthy link or a negotiating peer', async () => {
    const { roster, opening, sessions, tick } = fixture();
    const blocked = Promise.withResolvers<void>();
    opening.mockReturnValueOnce(blocked.promise);
    await tick();
    const [old, healthy] = sessions;
    healthy.events.ready();
    for (let i = 0; i < 4; i++) await tick(10_000);
    expect(sessions).toHaveLength(2);
    await tick(5000);
    expect(sessions).toHaveLength(3);
    const current = sessions[2];
    current.events.ready();
    blocked.resolve();
    await tick();
    expect(old.stop).toHaveBeenCalledTimes(1);
    expect(roster.link(first.key)).toBe(current);
    expect(roster.status(first.key)).toBe('online');
    expect(healthy.stop).not.toHaveBeenCalled();
});

test('a network change during backoff resets stale discovery deadlines without skipping backoff', async () => {
    const { roster, sessions, tick } = fixture();
    await tick();
    const [old] = sessions;
    Object.assign(old.events.recovery, { silentAttempts: 3, firstDeadline: 20 });
    old.events.failed();
    roster.wake(true);
    await tick(2500);
    expect(sessions.filter(s => s.member.key === first.key)).toHaveLength(1);
    await tick(2500);
    const retry = sessions.find(s => s !== old && s.member.key === first.key)!;
    expect(retry.events.recovery.silentAttempts).toBe(0);
    expect(retry.events.recovery.firstDeadline).toBeUndefined();
});

test('a negotiation begun while parked is retained but cannot establish presence in the background', async () => {
    const { roster, sessions, tick, permit, changed, seen } = fixture();
    await tick();
    const [peer] = sessions;
    permit(false);
    changed.mockClear();
    peer.events.negotiating();
    peer.events.ready();
    expect(seen).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    permit(true);
    expect(roster.activity(first.key)).toBe('connecting');
    await tick(10000);
    roster.wake();
    expect(peer.stop).not.toHaveBeenCalled();
    peer.events.ready();
    expect(roster.activity(first.key)).toBe('online');
});

test('a late open owns only its own link and cannot evict its replacement', async () => {
    const { roster, opening, tick, sessions, stopped } = fixture();
    const blocked = Promise.withResolvers<void>();
    opening.mockReturnValueOnce(blocked.promise);
    await tick();
    const [old, healthy] = sessions;
    healthy.events.ready();
    roster.wake(true);
    await tick();
    const latest = sessions[2];
    latest.events.ready();
    blocked.resolve();
    await tick();
    expect(old.stop).toHaveBeenCalledTimes(1);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(roster.link(first.key)).toBe(latest);
    expect(roster.status(first.key)).toBe('online');
    expect(healthy.stop).not.toHaveBeenCalled();
    expect(healthy.probe).toHaveBeenCalledTimes(1);
});

test('multiple holds and repeated releases never restart a peer prematurely', async () => {
    const { roster, sessions, tick } = fixture();
    await tick();
    const resumeA = roster.hold(first.key);
    const resumeB = roster.hold(first.key);
    resumeA();
    resumeA();
    await tick(10_000);
    expect(sessions).toHaveLength(2);
    expect(sessions[1].stop).not.toHaveBeenCalled();
    resumeB();
    await tick();
    expect(sessions).toHaveLength(3);
    expect(sessions[2].member.key).toBe(first.key);
});

test('repeated network hints preserve active negotiation and failed peers back off independently', async () => {
    const { roster, sessions, tick } = fixture();
    await tick();
    const [lost, healthy] = sessions;
    healthy.events.negotiating();
    lost.events.failed();
    roster.wake(true);
    await tick(2999);
    expect(sessions).toHaveLength(2);
    roster.wake(true);
    await tick(2001);
    expect(sessions).toHaveLength(3);
    expect(sessions[2].member.key).toBe(first.key);
    expect(healthy.stop).not.toHaveBeenCalled();
    expect(roster.status(second.key)).toBe('connecting');
    expect(lost.stop).toHaveBeenCalledTimes(1);
});

test('foreground recovery renews waiting peers after five seconds and preserves negotiating and online peers', async () => {
    const { roster, sessions, tick } = fixture();
    await tick();
    const [idle, negotiating] = sessions;
    idle.events.recovery.silentAttempts = 2;
    negotiating.events.negotiating();
    await tick(4999);
    roster.wake();
    await tick(1);
    expect(sessions).toHaveLength(2);
    roster.wake();
    await tick();
    expect(sessions).toHaveLength(3);
    expect(sessions[2].events.recovery.silentAttempts).toBe(0);
    expect(sessions[2].events.peerSlot).toBe(idle.events.peerSlot);
    expect(negotiating.stop).not.toHaveBeenCalled();
    sessions[2].events.ready();
    await tick(6000);
    roster.wake();
    await tick();
    expect(sessions).toHaveLength(3);
    expect(sessions[2].probe).toHaveBeenCalledTimes(1);
    expect(negotiating.stop).not.toHaveBeenCalled();
});

test('long idle windows do not stack new service backoff on top of discovery renewal', async () => {
    const { roster, sessions, tick } = fixture();
    await tick();
    for (let i = 0; i < 5; i++) {
        const latest = sessions.filter(link => link.member.key === first.key).at(-1)!;
        latest.events.idle();
        latest.events.failed();
        expect(roster.link(first.key)).toBeUndefined();
        await tick(5000);
        expect(roster.link(first.key)).toBeDefined();
    }
    expect(sessions[1].stop).not.toHaveBeenCalled();
});

describe('manual roster refresh', () => {
    beforeEach(() => { jest.useFakeTimers(); });
    afterEach(() => { jest.useRealTimers(); });

    test('coalesces requests until every current peer acknowledges or becomes ready', async () => {
        const { roster, sessions, tick, read } = fixture();
        await tick();
        const [a, b] = sessions;
        a.events.ready();
        b.events.negotiating();
        const pending = roster.refresh(() => true, 5000);
        expect(roster.refresh(() => true, 100)).toBe(pending);
        expect(a.probe).toHaveBeenCalledTimes(1);
        expect(b.probe).not.toHaveBeenCalled();
        const done = mock(() => {});
        void pending.then(done);
        await tick();
        expect(read).toHaveBeenCalledTimes(2);
        a.events.ready();
        a.events.heartbeat('sent');
        b.events.ready();
        jest.advanceTimersByTime(4999);
        await Promise.resolve();
        expect(done).not.toHaveBeenCalled();
        a.events.heartbeat('ack');
        expect(jest.getTimerCount()).toBe(0);
        await pending;
        expect(done).toHaveBeenCalledTimes(1);
        expect(sessions).toHaveLength(2);
        expect(roster.unconfirmed(first.key)).toBe(false);
    });

    test('the deadline only marks missing responses, and a late ack restores an online row once', async () => {
        const { roster, sessions, tick, changed } = fixture();
        await tick();
        const [a, b] = sessions;
        a.events.ready();
        b.events.ready();
        const pending = roster.refresh(() => true, 5000);
        a.events.heartbeat('ack'); // A synchronous reply can beat the membership read.
        await tick();
        changed.mockClear();
        jest.advanceTimersByTime(5000);
        await pending;
        expect(changed).toHaveBeenCalledTimes(1);
        expect(roster.status(second.key)).toBe('online');
        expect(roster.unconfirmed(first.key)).toBe(false);
        expect(roster.unconfirmed(second.key)).toBe(true);
        expect(b.stop).not.toHaveBeenCalled();
        b.events.heartbeat('sent');
        expect(roster.unconfirmed(second.key)).toBe(true);
        b.events.heartbeat('ack');
        b.events.heartbeat('ack');
        expect(roster.unconfirmed(second.key)).toBe(false);
        expect(changed).toHaveBeenCalledTimes(2);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('cold refresh waits for a real scan, tracks additions and drops removed and replaced pairings', async () => {
        const { roster, sessions, tick, read } = fixture();
        const list = Promise.withResolvers<Member[]>();
        read.mockReturnValueOnce(list.promise);
        const pending = roster.refresh(() => false, 5000);
        await tick();
        expect(jest.getTimerCount()).toBe(1);
        list.resolve([first, second]);
        await tick();
        const [a, b] = sessions;
        a.events.ready();
        expect(jest.getTimerCount()).toBe(1);
        read.mockResolvedValueOnce([{ ...first, revision: 2 }]);
        roster.rescan();
        await tick();
        a.events.heartbeat('ack');
        b.events.ready();
        expect(jest.getTimerCount()).toBe(1);
        sessions[2].events.ready();
        expect(jest.getTimerCount()).toBe(0);
        await pending;
        expect(roster.unconfirmed(second.key)).toBe(false);
    });

    test('an empty scan settles immediately and an unavailable scan is bounded', async () => {
        const { roster, tick, read } = fixture();
        read.mockResolvedValueOnce([]);
        const empty = roster.refresh(() => false, 5000);
        await tick();
        expect(jest.getTimerCount()).toBe(0);
        await empty;
        read.mockRejectedValueOnce(Error('unavailable'));
        const unavailable = roster.refresh(() => false, 5000);
        await tick();
        jest.advanceTimersByTime(5000);
        await unavailable;
        expect(jest.getTimerCount()).toBe(0);
    });

    test('cancellation and reset release waiters without marking a timeout or leaking timers', async () => {
        const { roster, tick, sessions } = fixture();
        await tick();
        const beforeHide = roster.refresh(() => false, 5000);
        roster.cancelRefresh();
        expect(jest.getTimerCount()).toBe(0);
        await beforeHide;
        expect(sessions[0].stop).not.toHaveBeenCalled();
        jest.advanceTimersByTime(4000);
        const resumed = roster.refresh(() => false, 5000);
        expect(resumed).not.toBe(beforeHide);
        await tick();
        jest.advanceTimersByTime(1000);
        expect(roster.unconfirmed(first.key)).toBe(false);
        jest.advanceTimersByTime(4000);
        await resumed;
        expect(roster.unconfirmed(first.key)).toBe(true);
        sessions[0].events.ready();
        expect(roster.unconfirmed(first.key)).toBe(false);
        const last = roster.refresh(() => false, 5000);
        roster.reset();
        await last;
        expect(jest.getTimerCount()).toBe(0);
        expect(roster.unconfirmed(second.key)).toBe(false);
    });

    test('only silent peers without pending offers can retry, with the per-peer cooldown intact', async () => {
        const { roster, tick, sessions } = fixture();
        await tick();
        await tick(5000);
        const [idle, gathering] = sessions;
        const canRetry = (key: string) => key !== second.key;
        const pending = roster.refresh(canRetry, 5000);
        await tick();
        expect(idle.stop).toHaveBeenCalledTimes(1);
        expect(gathering.stop).not.toHaveBeenCalled();
        jest.advanceTimersByTime(5000);
        await pending;
        await tick(5000);
        const next = roster.refresh(canRetry, 5000);
        await tick();
        expect(sessions).toHaveLength(3);
        idle.events.ready();
        gathering.events.ready();
        expect(jest.getTimerCount()).toBe(1);
        sessions[2].events.ready();
        await next;
        expect(jest.getTimerCount()).toBe(0);
    });
});

test('manual retry renews just one idle peer, preserving other sessions and the negotiation window', async () => {
    const { roster, sessions, tick } = fixture();
    await tick();
    const [idle, healthy] = sessions;
    healthy.events.ready();
    idle.events.recovery.silentAttempts = 3;
    idle.events.recovery.firstDeadline = 10_000;
    await tick(4999);
    expect(roster.retry(first.key)).toBe(false);
    await tick(1);
    expect(roster.retry(first.key)).toBe(true);
    expect(roster.retry(first.key)).toBe(false);
    await tick();
    const fresh = sessions[2];
    expect(fresh.events.peerSlot).toBe(idle.events.peerSlot);
    expect(fresh.events.recovery.silentAttempts).toBe(0);
    expect(fresh.events.recovery.firstDeadline).toBeUndefined();
    expect(idle.stop).toHaveBeenCalledTimes(1);
    idle.events.ready();
    expect(roster.activity(first.key)).toBe('discovering');
    await tick(14_999);
    expect(roster.retry(first.key)).toBe(false);
    fresh.events.negotiating();
    await tick(1);
    expect(roster.retry(first.key)).toBe(false);
    expect(fresh.stop).not.toHaveBeenCalled();
    fresh.events.failed();
    expect(roster.retry(first.key)).toBe(true);
    await tick();
    expect(sessions[3].member.key).toBe(first.key);
    await tick(26_000);
    expect(roster.status(second.key)).toBe('disconnected');
    expect(roster.retry(second.key)).toBe(false);
    expect(healthy.stop).not.toHaveBeenCalled();
    healthy.events.heartbeat('ack');
    expect(roster.status(second.key)).toBe('online');
});

test('retry cannot supersede opening, held or unknown peers', async () => {
    const { roster, opening, sessions, tick } = fixture();
    const blocked = Promise.withResolvers<void>();
    opening.mockReturnValueOnce(blocked.promise);
    await tick();
    const release = roster.hold(second.key);
    await tick(20_000);
    expect(roster.retry(first.key)).toBe(false);
    expect(roster.retry(second.key)).toBe(false);
    expect(roster.retry('unknown')).toBe(false);
    blocked.resolve();
    await tick();
    expect(sessions).toHaveLength(2);
    expect(sessions[0].stop).not.toHaveBeenCalled();
    release();
});

test('a dropped live session gets one quick reconnect and repeated flaps preserve backoff', async () => {
    const { sessions, roster, tick } = fixture();
    await tick();
    const [link, other] = sessions;
    link.events.ready();
    link.events.failed();
    expect(roster.status(first.key)).toBe('disconnected');
    await tick(299);
    expect(sessions).toHaveLength(2);
    await tick(501);
    expect(sessions).toHaveLength(3);
    const next = sessions[2];
    next.events.ready();
    next.events.failed();
    await tick(2999);
    expect(sessions).toHaveLength(3);
    await tick(2001);
    expect(sessions).toHaveLength(4);
    expect(other.stop).not.toHaveBeenCalled();
});

test('discovery is distinct from a failed handshake and never proves presence', async () => {
    const { roster, sessions, tick } = fixture();
    await tick();
    const [a, b] = sessions;
    expect(roster.activity(first.key)).toBe('discovering');
    expect(roster.status(first.key)).toBe('disconnected');
    a.events.negotiating();
    expect(roster.activity(first.key)).toBe('connecting');
    a.events.failed();
    expect(roster.activity(first.key)).toBe('failed');
    b.events.idle();
    b.events.failed();
    expect(roster.activity(second.key)).toBe('disconnected');
    await tick(10_000);
    expect(roster.activity(first.key)).toBe('discovering');
    a.events.ready();
    expect(roster.activity(first.key)).toBe('discovering');
    sessions.find((s, i) => i > 1 && s.member.key === first.key)!.events.ready();
    expect(roster.activity(first.key)).toBe('online');
});
