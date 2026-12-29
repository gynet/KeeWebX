import { expect, mock, spyOn, test } from 'bun:test';
import { createConnectionLog } from '../connection-log';
import { pairingDiagnostics } from '../pairing-diagnostics';

function fixture(initial?: unknown[]) {
    let value = initial ? JSON.stringify(initial) : null;
    return {
        getItem: () => value,
        setItem(_key: string, data: string) { value = data; },
        removeItem() { value = null; }
    };
}

test('failed and cancelled relay requests do not expose provider data or affect another session', async () => {
    const tab = fixture();
    const log = createConnectionLog(() => tab);
    const error = Error('private provider response');
    const requestRelay = mock(async (_signal: AbortSignal) => { throw error; });
    const source = { relays: [], stun: [], requestRelay };
    const trace = pairingDiagnostics(source, log);
    const controller = new AbortController();
    trace.begin(false);
    await expect(trace.network.requestRelay!(controller.signal)).rejects.toBe(error);
    expect(requestRelay).toHaveBeenCalledWith(controller.signal);
    const pending = trace.network.requestRelay!(controller.signal);
    controller.abort();
    trace.end('pair.cancelled');
    await expect(pending).rejects.toBe(error);
    expect(source.requestRelay).toBe(requestRelay);
    expect(tab.getItem()).not.toContain(error.message);
    const rows = createConnectionLog(() => tab).summary().split('\n').slice(1).map(line => JSON.parse(line));
    expect(rows.map(row => row.event)).toEqual(['pair.joining', 'pair.fallback_allowed', 'pair.turn_requested',
        'pair.turn_failed', 'pair.turn_requested', 'pair.cancelled']);
    expect(rows.every(row => row.durationMs >= 0 && row.peerSlot === undefined)).toBe(true);
});

test('refresh and manual copy both revalidate the bounded event schema, even for untrusted tab data', () => {
    const timestamp = new Date().toISOString();
    const tab = fixture([
        { event: 'discovery.rate_limited', timestamp, address: 'secret', relay: 2 },
        { event: 'secret', timestamp },
        { event: 'peer.online', timestamp: 'secret' },
        { event: 'web.started', timestamp: new Date(Date.now() - 31 * 60_000).toISOString() },
        null
    ]);
    const log = createConnectionLog(() => tab);
    const record = log.record as (event: string, details: unknown) => void;
    record('secret', {});
    record('peer.headless', { peerSlot: 3, key: 'secret', name: 'secret' });
    record('heartbeat.ack', { peerSlot: 1, durationMs: 6.7, device: 'secret', relay: 99, retryMs: 'secret' });
    record('discovery.retry', { peerSlot: -2, durationMs: Infinity, retryMs: 3333, toJSON: () => 'secret' });
    expect(log.summary()).not.toContain('secret');
    expect(tab.getItem()).not.toContain('secret');
    const rows = log.summary().split('\n').slice(1).map(line => JSON.parse(line));
    expect(rows).toEqual([
        { event: 'discovery.rate_limited', relay: 2, timestamp },
        { event: 'peer.headless', peerSlot: 3, timestamp: expect.any(String) },
        { event: 'heartbeat.ack', peerSlot: 1, timestamp: expect.any(String), durationMs: 7 },
        { event: 'discovery.retry', retryMs: 3333, timestamp: expect.any(String) }
    ]);
    const restored = createConnectionLog(() => tab);
    expect(restored.summary()).toBe(log.summary());
    restored.clear();
    expect(restored.summary()).toBe('');
    expect(tab.getItem()).toBeNull();
});

test('memory fallback is bounded, expires, and a broken observer cannot interfere with discovery', () => {
    const log = createConnectionLog(() => { throw Error('no storage'); });
    const listener = mock(() => { throw Error('broken view'); });
    const stop = log.subscribe(listener);
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    try {
        log.record('peer.online');
        stop();
        for (let i = 0; i < 160; i++) log.record('heartbeat.ack', { durationMs: i });
        expect(listener).toHaveBeenCalledTimes(1);
        expect(log.summary().split('\n')).toHaveLength(161);
        expect(log.summary()).not.toContain('peer.online');
        clock.mockReturnValue(now + 30 * 60_000 + 1);
        expect(log.summary()).toBe('');
        log.clear();
    } finally { clock.mockRestore(); }
});
