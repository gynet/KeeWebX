import { afterEach, beforeEach, expect, jest, mock, setSystemTime, test } from 'bun:test';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';
import { createDiscoveryWatch, type DiscoveryReporter } from '../src/browser/rtc-discovery';

const url = 'wss://relay.example/';
const other = 'wss://other.example/';
const advance = (seconds: number) => jest.advanceTimersByTime(seconds * 1000);

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

function relay(address = url, state = 1) {
    const socket = Object.assign(new EventTarget(), {
        url: address, readyState: state,
        open() { socket.readyState = 1; socket.dispatchEvent(new Event('open')); },
        close: mock(() => { socket.readyState = 3; socket.dispatchEvent(new Event('close')); }),
        receive(data: unknown) { socket.dispatchEvent(new MessageEvent('message', { data })); }
    });
    return socket;
}

function fixture(...initial: ReturnType<typeof relay>[]) {
    const sockets = Object.fromEntries(initial.map(socket => [socket.url, socket]));
    const { watch, policy, health, available } = createDiscoveryWatch(() => sockets as unknown as Record<string, WebSocket>);
    const report = mock<DiscoveryReporter>(() => {});
    return { sockets, watch, policy, report, health, available };
}

test('one timer observes shared URLs, protects active relays and releases the last waiter', () => {
    const silent = relay(), healthy = relay(other), unrelated = relay('wss://unrelated.example/');
    const { watch, sockets, report } = fixture(silent, healthy, unrelated);
    const first = watch([url, other], report);
    const second = watch([url], report);
    expect(jest.getTimerCount()).toBe(1);
    advance(90);
    expect(silent.close).not.toHaveBeenCalled();
    healthy.receive('["EOSE","subscription"]');
    advance(15);
    expect(silent.close).toHaveBeenCalledTimes(1);
    expect(healthy.close).not.toHaveBeenCalled();
    expect(unrelated.close).not.toHaveBeenCalled();
    expect(report.mock.calls).toEqual([['opened', 1], ['opened', 2], ['subscribed', 2], ['silent', 1], ['closed', 1]]);
    report.mockClear();
    sockets[url] = relay();
    advance(15);
    expect(report.mock.calls).toEqual([['refresh', 1], ['opened', 1]]);
    first();
    first();
    expect(jest.getTimerCount()).toBe(1);
    second();
    expect(jest.getTimerCount()).toBe(0);
    sockets[url].receive('["CLOSED","topic","rate-limited: busy"]');
    advance(300);
    expect(report.mock.calls).toEqual([['refresh', 1], ['opened', 1]]);
    expect(sockets[url].close).not.toHaveBeenCalled();
});

test('an offline peer causes no resets while its discovery service still responds', () => {
    const socket = relay();
    const { watch, report } = fixture(socket);
    const stop = watch([url], report);
    for (const data of ['["OK","x",true,""]', '["EVENT","topic",{"content":"rate-limited:"}]',
        '["OK","x",false,"duplicate: rate-limited:"]', '["CLOSED",', new Uint8Array([0])]) {
        advance(60);
        socket.receive(data);
    }
    expect(socket.close).not.toHaveBeenCalled();
    expect(report.mock.calls).toEqual([['opened', 1], ['accepted', 1], ['rejected', 1]]);
    stop();
});

test('only explicit rate limits produce one content-free warning per cooldown', () => {
    const socket = relay();
    const { watch, report } = fixture(socket);
    const badListener = watch([url], () => { throw Error('diagnostics'); });
    const stop = watch([url], report);
    socket.receive('["OK","x",false,"rate-limited: private reason"]');
    socket.receive('["CLOSED","y","rate-limited: slow down"]');
    expect(report.mock.calls).toEqual([['rate_limited', 1]]);
    advance(899);
    expect(socket.close).not.toHaveBeenCalled();
    socket.receive('["EOSE","topic"]');
    advance(2);
    socket.receive('["CLOSED","z","rate-limited: again"]');
    expect(report.mock.calls).toEqual([['rate_limited', 1], ['subscribed', 1], ['rate_limited', 1]]);
    stop();
    badListener();
});

test('a stalled connecting socket is replaced once and a new socket gets its own grace period', () => {
    const stuck = relay(url, 0);
    const { watch, sockets, report } = fixture(stuck);
    const stop = watch([url], report);
    advance(105);
    expect(stuck.close).toHaveBeenCalledTimes(1);
    const next = sockets[url] = relay();
    advance(120);
    expect(next.close).not.toHaveBeenCalled();
    stuck.receive('["CLOSED","stale","rate-limited: old"]');
    advance(60);
    expect(next.close).toHaveBeenCalledTimes(1);
    expect(report.mock.calls).toEqual([
        ['silent', 1], ['closed', 1], ['refresh', 1], ['opened', 1], ['silent', 1], ['closed', 1]
    ]);
    stop();
});

test('reusing the same socket after a room restart preserves its cooldown and never invents another open', () => {
    const socket = relay();
    const { watch, report } = fixture(socket);
    const stop = watch([url], report);
    socket.receive('["CLOSED","topic","rate-limited: slow down"]');
    stop();
    advance(120);
    const restart = watch([url], report);
    advance(120);
    expect(report.mock.calls).toEqual([['opened', 1], ['rate_limited', 1]]);
    expect(socket.close).not.toHaveBeenCalled();
    restart();
});

test('a suspended tab gets a chance to process queued responses before acting on elapsed time', () => {
    const socket = relay();
    const { watch } = fixture(socket);
    const stop = watch([url]);
    setSystemTime(Date.now() + 300_000);
    advance(15);
    socket.receive('["EOSE","subscription"]');
    advance(90);
    expect(socket.close).not.toHaveBeenCalled();
    advance(15);
    expect(socket.close).toHaveBeenCalledTimes(1);
    stop();
});

test('a bare native relay URL matches a room and a failed close emits no refresh', () => {
    const socket = relay('wss://relay.example');
    socket.close.mockImplementation(() => { throw Error('closing'); });
    const { watch, sockets, report } = fixture(socket);
    const stop = watch([url], report);
    advance(150);
    expect(socket.close).toHaveBeenCalledTimes(1);
    sockets[socket.url] = relay();
    advance(15);
    expect(report.mock.calls).toEqual([['opened', 1], ['silent', 1], ['opened', 1]]);
    stop();
});

test('missing event APIs, closed sockets and normal vendor replacements are left alone', () => {
    const socket = relay(url, 3);
    const { watch, sockets, report } = fixture(socket);
    const stop = watch([url], report);
    advance(120);
    expect(socket.close).not.toHaveBeenCalled();
    const unobservable = sockets[url] = relay();
    Object.defineProperty(unobservable, 'addEventListener', { value: undefined });
    advance(120);
    expect(unobservable.close).not.toHaveBeenCalled();
    sockets[url] = relay();
    advance(15);
    expect(report.mock.calls).toEqual([['opened', 1]]);
    stop();
});

test('only explicit protocol replies are counted, using each route’s first matching position', () => {
    const socket = relay(url, 0);
    const { watch, report } = fixture(socket);
    const second = mock<DiscoveryReporter>(() => {});
    const stop = watch([other, url, url], report);
    const again = watch([other, url], report);
    const another = watch([url, other], second);
    for (const invalid of ['["OK","private",1,""]', '["CLOSED"]', '["EOSE",null]', '["OK","x",false,12]',
        '["EVENT","private",{"content":"rate-limited:"}]', '["NOTICE","private"]']) socket.receive(invalid);
    expect(report).not.toHaveBeenCalled();
    socket.open();
    for (let i = 0; i < 3; i++) {
        socket.receive('["EOSE","private"]');
        socket.receive('["OK","private",true,""]');
        socket.receive('["OK","private",false,"private reason"]');
        socket.receive('["CLOSED","private","closed by relay"]');
    }
    expect(report.mock.calls).toEqual([['opened', 2], ['subscribed', 2], ['accepted', 2], ['rejected', 2]]);
    expect(second.mock.calls).toEqual([['opened', 1], ['subscribed', 1], ['accepted', 1], ['rejected', 1]]);
    again();
    another();
    stop();
    const restart = watch([url], report);
    advance(59);
    socket.receive('["OK","private",true,""]');
    expect(report).toHaveBeenCalledTimes(4);
    advance(1);
    socket.receive('["OK","private",true,""]');
    expect(report).toHaveBeenCalledTimes(5);
    expect(report.mock.calls.at(-1)).toEqual(['accepted', 1]);
    restart();
});

test('a replacement reports its first replies immediately and detaches the old socket', () => {
    const socket = relay();
    const { watch, sockets, report } = fixture(socket);
    const stop = watch([url], report);
    socket.receive('["EOSE","a"]');
    socket.close();
    sockets[url] = relay();
    advance(15);
    socket.receive('["OK","stale",true,""]');
    sockets[url].receive('["EOSE","b"]');
    expect(report.mock.calls).toEqual([
        ['opened', 1], ['subscribed', 1], ['closed', 1], ['opened', 1], ['subscribed', 1]
    ]);
    stop();
    sockets[url].close();
    expect(report).toHaveBeenCalledTimes(5);
});

test('one early refresh is shared by overlapping rooms and survives socket replacement', () => {
    const { watch, sockets, policy } = fixture(relay(), relay(other));
    const first = watch([url]), second = watch([url, other]);
    expect(policy.reserveEarlyRefresh(['wss://relay.example'])).toBe(true);
    expect(policy.reserveEarlyRefresh([other, url])).toBe(false);
    expect(policy.reserveEarlyRefresh([other])).toBe(true);
    first();
    second();
    sockets[url] = relay();
    const next = watch([url]);
    advance(59);
    expect(policy.reserveEarlyRefresh([url])).toBe(false);
    advance(1);
    expect(policy.reserveEarlyRefresh([url])).toBe(true);
    next();
    expect(jest.getTimerCount()).toBe(0);
});

test('an opening socket waits and a rate-limited service keeps its budget across room teardown', () => {
    const slow = relay(url, 0);
    const { watch, sockets, policy } = fixture(slow, relay(other));
    const stop = watch([url, other]);
    expect(policy.reserveEarlyRefresh([url])).toBe(false);
    slow.open();
    slow.receive('["CLOSED","id","rate-limited: example"]');
    stop();
    sockets[url] = relay();
    const restart = watch([url, other]);
    expect(policy.cooldownMs(['wss://relay.example'])).toBe(60_000);
    sockets[url].receive('["OK","id",false,"rate-limited: example"]');
    expect(policy.cooldownMs([url])).toBe(120_000);
    expect(policy.cooldownMs([url, other])).toBe(0);
    expect(policy.cooldownMs([other])).toBe(0);
    expect(policy.reserveEarlyRefresh([url, other])).toBe(true);
    expect(policy.reserveEarlyRefresh([other])).toBe(false);
    advance(90);
    expect(policy.reserveEarlyRefresh([url])).toBe(false);
    restart();
    expect(jest.getTimerCount()).toBe(0);
});

test('a room reopening after a network switch replaces only a reused OPEN socket that stopped replying', () => {
    const stalled = relay(), responding = relay(other);
    const { watch, report } = fixture(stalled, responding);
    const first = watch([url, other], report);
    stalled.receive('["EOSE","old"]');
    responding.receive('["EOSE","old"]');
    first(); // RTC is up. Other rooms still hold leases on both sockets.
    advance(30);
    const next = watch([url, other], report);
    advance(4);
    expect(stalled.close).not.toHaveBeenCalled();
    responding.receive('["EVENT","new",{}]');
    advance(1);
    expect(stalled.close).toHaveBeenCalledTimes(1);
    expect(responding.close).not.toHaveBeenCalled();
    expect(report.mock.calls.slice(-2)).toEqual([['silent', 1], ['closed', 1]]);
    next();
    expect(jest.getTimerCount()).toBe(0);
});

test('a new subscription on an existing waiter shares a single check and cannot close its replacement', () => {
    const stalled = relay(), original = relay(other);
    const { watch, sockets } = fixture(stalled, original);
    const first = watch([url, other]);
    advance(20);
    const next = watch([url, other]);
    advance(3);
    const third = watch([url, other]);
    const replacement = sockets[other] = relay(other);
    advance(2);
    expect(stalled.close).toHaveBeenCalledTimes(1);
    expect(original.close).not.toHaveBeenCalled();
    expect(replacement.close).not.toHaveBeenCalled();
    third();
    next();
    first();
    expect(jest.getTimerCount()).toBe(0);
});

test('a stale socket check is cancelled on teardown, throttling or a suspended timer', () => {
    jest.useRealTimers();
    using clock = deadlineClock();
    const socket = relay(), limited = relay(other);
    const { watch } = fixture(socket, limited);
    watch([url, other])();
    clock.advance(30_000);
    const stop = watch([url, other]);
    limited.receive('["CLOSED","id","rate-limited: busy"]');
    clock.sleep(120_000);
    clock.advance(0);
    expect(socket.close).not.toHaveBeenCalled();
    expect(limited.close).not.toHaveBeenCalled();
    socket.receive('["EOSE","late"]');
    stop();
    clock.advance(30_000);
    const last = watch([url, other]);
    clock.advance(1000);
    last();
    expect(clock.pendingCount).toBe(0);
    clock.advance(10_000);
    expect(socket.close).not.toHaveBeenCalled();
    expect(limited.close).not.toHaveBeenCalled();
});

test('room churn after a stale socket cannot reset the per-service refresh budget', () => {
    const first = relay();
    const { watch, sockets } = fixture(first);
    watch([url])();
    advance(20);
    const stop = watch([url]);
    advance(5);
    expect(first.close).toHaveBeenCalledTimes(1);
    stop();
    const replacement = sockets[url] = relay();
    watch([url])();
    advance(20);
    const next = watch([url]);
    advance(155);
    expect(replacement.close).not.toHaveBeenCalled();
    advance(15);
    expect(replacement.close).toHaveBeenCalledTimes(1);
    next();
    expect(jest.getTimerCount()).toBe(0);
});

test('a new socket on a rate-limited service keeps the cooldown even on reuse', () => {
    const original = relay();
    const { watch, sockets } = fixture(original);
    const stop = watch([url]);
    original.receive('["CLOSED","id","rate-limited: busy"]');
    stop();
    const next = sockets[url] = relay();
    watch([url])();
    advance(20);
    const reuse = watch([url]);
    advance(120);
    expect(next.close).not.toHaveBeenCalled();
    reuse();
    expect(jest.getTimerCount()).toBe(0);
});

test('a refused or limited relay does not block a usable relay or change its diagnostic number', () => {
    const first = relay(), second = relay(other);
    const { watch, health, available, report, policy } = fixture(first, second);
    const configured = [url, other];
    const stop = watch(configured);
    first.receive('["OK","id",false,"blocked"]');
    expect(health(url)).toBe('rejected');
    expect(health(other)).toBe('connected');
    expect(available(configured)).toEqual([other]);
    first.receive('["OK","id",true,""]');
    expect(available(configured)).toEqual(configured);
    first.receive('["CLOSED","id","rate-limited: example"]');
    expect(health(url)).toBe('rate_limited');
    const stopNew = watch(available(configured), report, configured);
    second.receive('["OK","id",true,""]');
    expect(report).toHaveBeenCalledWith('accepted', 2);
    expect(first.close).not.toHaveBeenCalled();
    expect(second.close).not.toHaveBeenCalled();
    advance(5);
    second.receive('["OK","id",false,"blocked"]');
    expect(policy.cooldownMs(configured)).toBe(55_000);
    expect(available(configured)).toEqual(configured);
    advance(55);
    expect(available(configured)).toEqual([url]);
    advance(5);
    expect(available(configured)).toEqual(configured);
    stopNew(); stop();
    expect(health(url)).toBe('idle');
    expect(jest.getTimerCount()).toBe(0);
});
