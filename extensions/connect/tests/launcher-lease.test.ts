import { afterEach, expect, jest, setSystemTime, test } from 'bun:test';
import { LauncherLease } from '../client/userscript/mesh/launcher-lease';

afterEach(() => { jest.useRealTimers(); setSystemTime(); });

function manager() {
    const values = new Map<string, unknown>();
    return {
        values,
        async getValue(key: string) { return values.get(key); },
        async setValue(key: string, value: unknown) { values.set(key, value); },
        async deleteValue(key: string) { values.delete(key); }
    };
}

const claim = (store: ReturnType<typeof manager>, stop: AbortController) =>
    LauncherLease.claim(store, stop.signal, Date.now() + 150_000);

test('simultaneous launches settle on one owner and later clicks cannot replace it', async () => {
    const store = manager();
    const stops = [new AbortController(), new AbortController(), new AbortController()];
    try {
        const leases = await Promise.all(stops.map(stop => claim(store, stop)));
        expect(leases.filter(Boolean)).toHaveLength(1);
        const active = leases.find(lease => !!lease)!;
        expect(await claim(store, stops[0])).toBeUndefined();
        expect(await active.current()).toBe(true);
        expect(store.values.size).toBe(2);
    } finally { stops.forEach(stop => stop.abort()); }
});

test('two local caches converge before launch and a closing picker permits an immediate reopen', async () => {
    const tabs = [manager(), manager()];
    const shared = new Map<string, unknown>();
    // Each write updates its own tab immediately. The manager broadcasts
    // the latest value to both caches on a later turn.
    for (const tab of tabs) {
        const publish = (key: string) => setTimeout(() => {
            for (const { values } of tabs) {
                if (shared.has(key)) values.set(key, shared.get(key));
                else values.delete(key);
            }
        }, 10);
        tab.setValue = async (key, value) => {
            shared.set(key, value);
            tab.values.set(key, value);
            publish(key);
        };
        tab.deleteValue = async key => {
            shared.delete(key);
            tab.values.delete(key);
            publish(key);
        };
    }
    const stops = [new AbortController(), new AbortController()];
    try {
        const leases = await Promise.all(tabs.map((tab, i) => claim(tab, stops[i])));
        expect(leases.filter(Boolean)).toHaveLength(1);
        const winner = leases.findIndex(Boolean);
        stops[winner].abort();
        const other = 1 - winner;
        const replacement = await claim(tabs[other], stops[other]);
        expect(await replacement?.current()).toBe(true);
    } finally { stops.forEach(stop => stop.abort()); }
});

test('a verified picker renews past eight seconds even if the opener is suspended', async () => {
    const store = manager();
    const opener = new AbortController();
    const next = new AbortController();
    const active = (await claim(store, opener))!;
    // Only the picker’s timer advances. Firefox can throttle the original tab.
    jest.useFakeTimers();
    const now = Date.now();
    const close = LauncherLease.follow(store, active.owner, now + 150_000);
    try {
        for (let i = 1; i <= 5; i++) {
            setSystemTime(now + i * 3000);
            jest.advanceTimersByTime(3000);
            await new Promise<void>(resolve => setImmediate(resolve));
        }
        expect(await active.current()).toBe(true);
        close();
        expect(await active.current()).toBe(false);
        jest.useRealTimers();
        const replacement = await claim(store, next);
        opener.abort(); // A delayed release cannot clear another tab’s lease.
        expect(await replacement?.current()).toBe(true);
    } finally { close(); opener.abort(); next.abort(); }
});

test('a crashed owner expires, and stale or implausible legacy hints cannot block reopening', async () => {
    const store = manager();
    const stop = new AbortController();
    const now = Date.now();
    store.values.set('kwx-picker-open', now + 8000);
    expect(await claim(store, stop)).toBeUndefined();
    setSystemTime(now + 8100);
    const old = (await claim(store, stop))!;
    const next = new AbortController();
    try {
        setSystemTime(now + 17_000);
        expect(await old.current()).toBe(false);
        const active = await claim(store, next);
        expect(await active?.current()).toBe(true);
        stop.abort();
        expect(await active?.current()).toBe(true);
    } finally { stop.abort(); next.abort(); }
    store.values.set('kwx-picker-open', now + 900_000);
    const fresh = new AbortController();
    try { expect(await claim(store, fresh)).toBeDefined(); }
    finally { fresh.abort(); }
});

test('cancelling during election cannot launch later or strand the next request', async () => {
    const store = manager();
    const first = new AbortController();
    const pending = claim(store, first);
    await new Promise<void>(resolve => setImmediate(resolve));
    first.abort();
    const second = new AbortController();
    try {
        const [cancelled, active] = await Promise.all([pending, claim(store, second)]);
        expect(cancelled).toBeUndefined();
        expect(await active?.current()).toBe(true);
    } finally { second.abort(); }
});
