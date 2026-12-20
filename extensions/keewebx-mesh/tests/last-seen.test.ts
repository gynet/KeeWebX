import { expect, mock, test } from 'bun:test';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';
import { LastSeen } from '../last-seen';
import type { Device } from '../store';

const first: Device = { key: 'A', secret: 'old', name: 'First' };
const next: Device = { ...first, secret: 'replacement' };
const second: Device = { key: 'B', secret: 'other', name: 'Second' };

function fixture() {
    const stored = structuredClone([first, second]);
    const persist = mock(async (edit: (devices: Device[]) => boolean) => { edit(stored); });
    return { stored, persist, history: new LastSeen(persist) };
}

test('the device list only refreshes when its displayed minute changes', () => {
    const { history } = fixture();
    const refresh = mock(() => {});
    const unsubscribe = history.subscribe(refresh);
    const start = Math.floor(Date.now() / 60_000) * 60_000 - 120_000;
    history.observe(first, start);
    history.observe(first, start + 25_000);
    history.observe(first, start + 50_000);
    expect(history.get(first)).toBe(start + 50_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    history.observe(first, start + 60_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    unsubscribe();
    history.observe(first, start + 120_000);
    expect(refresh).toHaveBeenCalledTimes(2);
});

test('a reload reads the last confirmed timestamp without writing or claiming a fresh connection', async () => {
    using clock = deadlineClock();
    const { history, stored, persist } = fixture();
    expect(history.get(stored[0])).toBeUndefined();
    const at = Date.now();
    history.observe(first, at);
    history.observe(second, at);
    await Promise.resolve();
    expect(persist).toHaveBeenCalledTimes(1);
    clock.advance(300_000);
    const reloaded = new LastSeen(persist);
    expect(reloaded.get(stored[0])).toBe(at);
    expect(reloaded.get(stored[1])).toBe(at);
    expect(reloaded.get(next)).toBeUndefined();
    expect(persist).toHaveBeenCalledTimes(1);
});

test('frequent replies stay in memory between batches and disconnect writes the actual final reply', async () => {
    using clock = deadlineClock();
    const { history, stored, persist } = fixture();
    const firstReply = Date.now();
    history.observe(first, firstReply);
    await Promise.resolve();
    for (let i = 0; i < 2; i++) {
        clock.advance(25_000);
        history.observe(first, Date.now());
        await Promise.resolve();
    }
    expect(history.get(first)).toBe(firstReply + 50_000);
    expect(stored[0].lastSeen).toBe(firstReply);
    expect(persist).toHaveBeenCalledTimes(1);
    clock.advance(25_000);
    history.observe(first, Date.now());
    await Promise.resolve();
    expect(persist).toHaveBeenCalledTimes(2);
    clock.advance(25_000);
    const lastReply = Date.now();
    history.observe(first, lastReply);
    clock.advance(12_000);
    history.flush();
    expect(stored[0].lastSeen).toBe(lastReply);
    expect(persist).toHaveBeenCalledTimes(3);
});

test('an old write cannot overwrite a replacement pairing or a newer reply from another tab', async () => {
    using clock = deadlineClock();
    const { history, stored, persist } = fixture();
    const blocked = Promise.withResolvers<void>();
    persist.mockImplementationOnce(async edit => { await blocked.promise; edit(stored); });
    history.observe(first, Date.now());
    history.observe(second, Date.now());
    await Promise.resolve();
    clock.advance(1000);
    stored[0] = { ...next };
    stored[1].lastSeen = Date.now();
    blocked.resolve();
    await Promise.resolve();
    expect(stored[0].lastSeen).toBeUndefined();
    expect(history.get(stored[0])).toBeUndefined();
    expect(history.get(stored[1])).toBe(Date.now());
    expect(stored[1].lastSeen).toBe(Date.now());
});

test('forgetting one pairing or leaving the network discards pending and in-flight observations', async () => {
    const { history, stored, persist } = fixture();
    const blocked = Promise.withResolvers<void>();
    persist.mockImplementationOnce(async edit => { await blocked.promise; edit(stored); });
    history.observe(first, Date.now());
    history.observe(second, Date.now());
    history.forget(first.key);
    expect(history.get(first)).toBeUndefined();
    await Promise.resolve();
    history.forget();
    blocked.resolve();
    await Promise.resolve();
    expect(history.get(second)).toBeUndefined();
    expect(stored.every(item => item.lastSeen === undefined)).toBe(true);
});

test('an unavailable cache keeps real observations in memory and retries the latest sample on disconnect', async () => {
    using clock = deadlineClock();
    const { history, stored, persist } = fixture();
    persist.mockRejectedValueOnce(Error('cache unavailable'));
    history.observe(first, Date.now());
    await Promise.resolve();
    await Promise.resolve();
    expect(history.get(first)).toBe(Date.now());
    expect(stored[0].lastSeen).toBeUndefined();
    clock.advance(25_000);
    history.observe(first, Date.now());
    history.flush();
    expect(stored[0].lastSeen).toBe(Date.now());
});

test('invalid or future stored timestamps cannot prevent the first real observation', async () => {
    const { history, stored } = fixture();
    stored[0].lastSeen = Date.now() + 86400000;
    stored[1].lastSeen = NaN;
    for (const member of stored) expect(history.get(member)).toBeUndefined();
    const at = Date.now();
    history.observe(stored[0], at);
    await Promise.resolve();
    expect(stored[0].lastSeen).toBe(at);
});
