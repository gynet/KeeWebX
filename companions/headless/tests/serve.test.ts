import { expect, jest, test } from 'bun:test';
import { getEventListeners } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import type { PairTransport } from '@keewebx/p2p/transport';
import { catalog, type Offer } from '@keewebx/sync/catalog';
import { waitForRetry } from '@keewebx/sync/retry';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';
import { link, me } from '../../../shared/p2p/tests/link';
import { initStore, openStore, StorageError, storeStatus } from '../src';
import { kdbxBackups, KdbxBackupError } from '../src/kdbx-backups';
import { pairingNetwork } from '../src/pair-device';
import { servePeer } from '../src/serve';
import { kdbx } from './volume-kdbx.mjs';

const offer = () => ({ id: nonce(), name: 'Private fixture' });

type FixtureOptions = Pick<Parameters<typeof servePeer>[0], 'store' | 'diagnostic' | 'connectivity' | 'backup'> & {
    current?(): void;
    discovery?: PairTransport['discovery'];
    ping?(): Promise<number>;
    stored?(offer: Offer, head: string): void;
};

async function fixture({ ping, stored, discovery, ...options }: FixtureOptions = {}) {
    const wire = link();
    const [local, browser] = await Promise.all([me(), me()]);
    const secret = nonce();
    const controller = new AbortController();
    const listening = Promise.withResolvers<void>();
    const retries: number[] = [];
    const logs: string[] = [];
    const transport: PairTransport = {
        discovery,
        open(...args) {
            const channel = wire.transport.open(...args);
            listening.resolve();
            return { ...channel, ping, liveCatalog: !!stored };
        }
    };
    const running = servePeer({
        local, peer: { key: browser.publicKey, secret }, signal: controller.signal, transport,
        current() {}, log(message) { logs.push(message); }, ...options
    }, async ms => {
        if (retries.length >= 3) throw Error('Unexpected retry loop');
        retries.push(ms);
    });
    // A storage failure can finish the server while the wire is still draining.
    const result = running.then(() => undefined, error => error);
    let sender: Awaited<ReturnType<typeof catalog>> | undefined;

    // A completed write may dispatch the next request after the last frame was delivered.
    async function pump(until: () => boolean) {
        const deadline = performance.now() + 2500;
        while (!until()) {
            if (performance.now() >= deadline) throw Error('Timed out waiting for a catalog event');
            if (wire.queue.length) await wire.drain();
            else await Bun.sleep(1);
        }
    }

    async function connect(offers: Offer[], read: (item: Offer) => Promise<ArrayBuffer>) {
        await pump(() => wire.endpoints.some(end => !end.closed));
        const endpoint = wire.endpoints.at(-1)!;
        const previous = logs.length;
        let listed: number | undefined;
        sender = await catalog(transport, browser, pairingNetwork(), { key: local.publicKey, secret }, {
            current: () => true, async list() { return offers; }, read, stored,
            changed(state) { if (state.ready) listed = state.available.length; },
            received() { throw Error('The node must never send a copy'); },
            closed() {}
        });
        await wire.handshake();
        await pump(() => logs.slice(previous).includes('Peer online.'));
        expect(listed).toBe(0);
        return () => {
            sender!.stop();
            endpoint.closed = true;
            endpoint.events.closed();
        };
    }

    return {
        pump, connect, retries, logs, result, endpoints: wire.endpoints, listening: listening.promise,
        async stop() {
            controller.abort();
            sender?.stop();
            await result;
            expect(wire.endpoints.every(end => end.closed)).toBe(true);
            expect(logs.some(line => [secret, local.publicKey, browser.publicKey, 'Private fixture']
                .some(value => line.includes(value)))).toBe(false);
        }
    };
}

test('a silent node resubscribes without a vault, stops waiting on shutdown and reports only real recovery', async () => {
    const events: string[] = [];
    const server = await fixture({ diagnostic: event => events.push(event) });
    try {
        await server.listening;
        const first = server.endpoints[0];
        expect(first.closed).toBe(false);
        const disconnect = await server.connect([], async () => { throw Error('unexpected read'); });
        disconnect();
        await server.pump(() => server.endpoints.length === 3);
        expect(events).not.toContain('discovery.reconnected');
        await server.connect([], async () => { throw Error('unexpected read'); });
        expect(events.filter(event => event === 'discovery.reconnected')).toHaveLength(1);
    } finally { await server.stop(); }
});

test('a silent startup renews discovery, then backs off without reporting fake connectivity', async () => {
    jest.useFakeTimers();
    const events: string[] = [];
    const server = await fixture({ diagnostic: event => events.push(event) });
    try {
        await server.listening;
        await Promise.resolve();
        jest.advanceTimersByTime(30_000);
        jest.useRealTimers();
        await server.pump(() => server.endpoints.length === 2);
        expect(server.endpoints[0].closed).toBe(true);
        expect(events).toEqual(['discovery.started', 'discovery.idle', 'discovery.retry', 'discovery.started']);
        expect(server.logs).toEqual([]);
    } finally {
        jest.useRealTimers();
        await server.stop();
    }
});

test('a long-idle node refreshes a silent room every 90 seconds until its browser returns', async () => {
    using clock = deadlineClock();
    const server = await fixture();
    try {
        await server.listening;
        for (const delay of [30_000, 90_000, 90_000]) {
            const count = server.endpoints.length;
            const room = server.endpoints.at(-1)!;
            clock.advance(delay - 1);
            expect(room.closed).toBe(false);
            clock.advance(1);
            expect(room.closed).toBe(true);
            await server.pump(() => server.endpoints.length === count + 1);
        }
        expect(server.logs).toEqual([]);
        await server.connect([], async () => { throw Error('unexpected read'); });
        clock.advance(180_000);
        expect(server.endpoints).toHaveLength(5);
        expect(server.logs).toEqual(['Peer online.']);
    } finally { await server.stop(); }
});

test.each([3000, 30_000])('a network change during backoff discards the previous %i ms discovery window', async delay => {
    using clock = deadlineClock();
    const connectivity = new EventTarget();
    let changed = false;
    const server = await fixture({
        connectivity,
        discovery: { cooldownMs: () => 0, reserveEarlyRefresh: () => delay === 3000 && !changed },
        diagnostic(event) {
            if (event === 'discovery.retry' && !changed) {
                changed = true;
                connectivity.dispatchEvent(new Event('change'));
            }
        }
    });
    try {
        await server.listening;
        clock.advance(delay);
        await server.pump(() => server.endpoints.length === 2);
        const room = server.endpoints[1];
        clock.advance(29_999);
        expect(room.closed).toBe(false);
        clock.advance(1);
        expect(room.closed).toBe(true);
        await server.pump(() => server.endpoints.length === 3);
    } finally { await server.stop(); }
});

test('a stalled negotiation and a discovery outage trigger independent retries', async () => {
    jest.useFakeTimers();
    const events: string[] = [];
    const server = await fixture({ diagnostic: event => events.push(event) });
    try {
        await server.listening;
        jest.advanceTimersByTime(29_999);
        jest.useRealTimers();
        await Bun.sleep(1);
        const first = server.endpoints[0];
        expect(first.closed).toBe(false);
        jest.useFakeTimers();
        first.events.negotiating!();
        jest.advanceTimersByTime(45_000);
        jest.useRealTimers();
        await server.pump(() => server.endpoints.length === 2);
        expect(first.closed).toBe(true);
        expect(events).toEqual(['discovery.started', 'discovery.negotiating', 'discovery.timeout',
            'discovery.retry', 'discovery.started']);
        server.endpoints[1].events.unreachable!('relay');
        await server.pump(() => server.endpoints.length === 3);
        expect(server.logs).toEqual(['Mesh discovery unavailable. Retrying.']);
        expect(server.retries).toHaveLength(2);
    } finally {
        jest.useRealTimers();
        await server.stop();
    }
});

test('presence alone can reconnect without requesting shared files', async () => {
    const server = await fixture();
    let reads = 0;
    const read = async () => { reads++; throw Error('unexpected read'); };
    try {
        const disconnect = await server.connect([offer()], read);
        disconnect();
        await server.connect([offer()], read);
        expect(server.retries).toHaveLength(1);
        expect(server.retries[0]).toBeGreaterThanOrEqual(300);
        expect(server.retries[0]).toBeLessThan(800);
        expect(reads).toBe(0);
    } finally { await server.stop(); }
    expect(await server.result).toBeUndefined();
});

test('a network change restarts stale discovery immediately but probes an established peer in place', async () => {
    const connectivity = new EventTarget();
    const events: string[] = [];
    const server = await fixture({ connectivity, ping: async () => 8, diagnostic: event => events.push(event) });
    try {
        await server.listening;
        const first = server.endpoints[0];
        first.events.negotiating!();
        connectivity.dispatchEvent(new Event('change'));
        await server.pump(() => server.endpoints.length === 2);
        expect(first.closed).toBe(true);
        expect(server.retries).toEqual([]);
        await server.connect([], async () => { throw Error('unexpected read'); });
        connectivity.dispatchEvent(new Event('change'));
        connectivity.dispatchEvent(new Event('change'));
        await server.pump(() => events.includes('heartbeat.ack'));
        expect(events.filter(event => event === 'heartbeat.sent')).toHaveLength(1);
        expect(server.logs).toEqual(['Peer online.']);
        expect(server.endpoints).toHaveLength(3);
    } finally { await server.stop(); }
});

test('replacing a peer session retires only its own listeners and ignores late events', async () => {
    const connectivity = new EventTarget();
    const listeners = () => getEventListeners(connectivity, 'change');
    const events: string[] = [];
    const first = await fixture({ connectivity, ping: async () => 8, diagnostic: event => events.push(event) });
    const second = await fixture({ connectivity });
    try {
        await Promise.all([first.listening, second.listening]);
        const stale = first.endpoints[0];
        const disconnect = await first.connect([], async () => { throw Error('unexpected read'); });
        expect(listeners()).toHaveLength(2);
        disconnect();
        await first.connect([], async () => { throw Error('unexpected read'); });
        expect(listeners()).toHaveLength(2);
        stale.events.closed();
        connectivity.dispatchEvent(new Event('change'));
        await first.pump(() => events.includes('heartbeat.ack'));
        expect(first.logs).toEqual(['Peer online.', 'Peer offline.', 'Peer online.']);
        await second.pump(() => second.endpoints.length === 2);
        expect(second.endpoints[0].closed).toBe(true);
        expect(first.endpoints).toHaveLength(4);
    } finally {
        try {
            await first.stop();
            expect(listeners()).toHaveLength(1);
        } finally { await second.stop(); }
    }
    expect(listeners()).toHaveLength(0);
});

test('a wake or network change interrupts capped backoff and resets the retry delay', async () => {
    const connectivity = new EventTarget();
    const controller = new AbortController();
    const [local, browser] = await Promise.all([me(), me()]);
    const waiting = Promise.withResolvers<AbortSignal>();
    const delays: number[] = [];
    const running = servePeer({
        connectivity, local, peer: { key: browser.publicKey, secret: nonce() }, signal: controller.signal,
        transport: { open() { throw Error('offline'); } },
        current() {}, log() {}
    }, async (ms, signal) => {
        delays.push(ms);
        if (delays.length < 6) return;
        if (delays.length > 6) return controller.abort();
        waiting.resolve(signal);
        await waitForRetry(ms, signal);
    });
    try {
        const pending = await waiting.promise;
        expect(delays[5]).toBeGreaterThanOrEqual(60_000);
        connectivity.dispatchEvent(new Event('change'));
        expect(pending.aborted).toBe(true);
        await running;
        expect(delays).toHaveLength(7);
        expect(delays[6]).toBeGreaterThanOrEqual(3000);
        expect(delays[6]).toBeLessThan(5000);
    } finally {
        controller.abort();
        await running;
    }
});

test('a copy arriving before the overdue timer runs after wake cannot enter storage', async () => {
    const bytes = await kdbx.save('Late');
    using clock = deadlineClock();
    const events: string[] = [];
    let reads = 0;
    const server = await fixture({
        diagnostic: event => events.push(event),
        store: {
            async list() { reads++; throw Error('unexpected storage access'); },
            async putIfAbsent() { throw Error('unexpected write'); },
            async read() { throw Error('unexpected read'); },
            close() {}
        }
    });
    try {
        await server.connect([offer()], async () => {
            clock.sleep(90_000);
            return bytes;
        });
        await server.pump(() => reads > 0 || server.retries.length > 0);
        clock.advance(1);
        expect(reads).toBe(0);
        expect(events.filter(event => event.startsWith('snapshot.'))).toEqual(['snapshot.requested', 'snapshot.timeout']);
        expect(server.retries).toHaveLength(1);
    } finally { await server.stop(); }
});

test('disconnecting after commit but before readback only sends a receipt after a fresh listing', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'serve-receipt-'));
    const directory = join(root, 'store');
    try {
        initStore(directory);
        const store = openStore(directory);
        const resume = Promise.withResolvers<void>();
        let reading = false, receipts = 0;
        const events: string[] = [];
        const server = await fixture({
            store: {
                ...store,
                async read(...args) {
                    reading = true;
                    await resume.promise;
                    return store.read(...args);
                }
            },
            stored() { receipts++; },
            diagnostic: event => events.push(event)
        });
        try {
            const item = offer();
            const bytes = await kdbx.save('Reconnected');
            const disconnect = await server.connect([item], async () => bytes);
            await server.pump(() => reading);
            expect(storeStatus(directory).revisions).toBe(1);
            disconnect();
            resume.resolve();
            await server.pump(() => server.retries.length > 0);
            expect(receipts).toBe(0);
            expect(events).not.toContain('snapshot.confirmed');
            await server.connect([item], async () => bytes);
            await server.pump(() => receipts > 0 && events.includes('snapshot.confirmed'));
            expect(receipts).toBe(1);
            expect(storeStatus(directory).revisions).toBe(1);
            expect(events.filter(event => event.startsWith('snapshot.'))).toEqual([
                'snapshot.requested', 'snapshot.requested', 'snapshot.unchanged', 'snapshot.confirmed'
            ]);
        } finally {
            resume.resolve();
            await server.stop();
            store.close();
        }
    } finally { rmSync(root, { recursive: true }); }
});

test('a store receives each offer after the prior write, then deduplicates a fresh listing', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'serve-store-'));
    const directory = join(root, 'store');
    try {
        initStore(directory);
        const store = openStore(directory);
        const server = await fixture({ store });
        try {
            const items = [offer(), offer()];
            const bytes = await kdbx.save('Example');
            const reads: number[] = [];
            const read = async (item: Offer) => {
                reads.push(items.indexOf(item));
                if (reads.length === 2) expect(storeStatus(directory).revisions).toBe(1);
                return bytes.slice(0);
            };
            const disconnect = await server.connect(items, read);
            await server.pump(() => server.logs.filter(line => line === 'Snapshot saved.').length === 2);
            expect(reads).toEqual([0, 1]);
            disconnect();
            await server.connect([items[1]], read);
            await server.pump(() => server.logs.includes('Snapshot unchanged.'));
            expect(reads).toEqual([0, 1, 1]);
            expect(storeStatus(directory)).toMatchObject({ vaults: 2, revisions: 2 });
            expect(server.logs.some(line => items.some(item => line.includes(item.id)))).toBe(false);
        } finally {
            await server.stop();
            store.close();
        }
        expect(await server.result).toBeUndefined();
    } finally { rmSync(root, { recursive: true }); }
});

test('an invalidated pairing prevents another discovery attempt', async () => {
    let valid = true;
    const server = await fixture({ current() { if (!valid) throw Error('pairing removed'); } });
    try {
        const disconnect = await server.connect([], async () => { throw Error('unexpected read'); });
        valid = false;
        disconnect();
        expect(await server.result).toMatchObject({ message: 'pairing removed' });
        expect(server.retries).toHaveLength(0);
    } finally { await server.stop(); }
});

test('stopping during discovery backoff cancels the retry and releases the server', async () => {
    const controller = new AbortController();
    const [local, browser] = await Promise.all([me(), me()]);
    const waiting = Promise.withResolvers<void>();
    let attempts = 0;
    const result = servePeer({
        local, peer: { key: browser.publicKey, secret: nonce() }, signal: controller.signal,
        transport: { open() { attempts++; throw Error('offline'); } },
        current() {}, log() {}
    }, (ms, signal) => {
        expect(ms).toBeGreaterThan(0);
        waiting.resolve();
        return new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(Error('stopped')), { once: true });
        });
    });
    await Promise.race([waiting.promise, result]);
    controller.abort();
    await result;
    expect(attempts).toBe(1);
});

test('a failed KDBX export withholds the receipt until a retry repairs the file from the same revision', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'serve-kdbx-'));
    const directory = join(root, 'store'), profile = join(root, 'profile'), backups = join(root, 'backups');
    try {
        initStore(directory);
        mkdirSync(profile, { mode: 0o700 });
        writeFileSync(backups, 'blocked');
        const store = openStore(directory);
        const events: string[] = [];
        const diagnostic = (event: string) => { events.push(event); };
        let receipts = 0;
        const server = await fixture({
            store, diagnostic, backup: kdbxBackups(backups, profile, directory, diagnostic),
            stored() { receipts++; }
        });
        try {
            const item = offer();
            const bytes = await kdbx.save('Recovery');
            const send = () => server.connect([item], async () => bytes.slice(0));
            const disconnect = await send();
            await server.pump(() => server.retries.length === 1);
            expect(receipts).toBe(0);
            expect(events).toContain('kdbx.failed');
            expect(events).not.toContain('snapshot.confirmed');
            expect(readFileSync(backups, 'utf8')).toBe('blocked');
            expect(storeStatus(directory).revisions).toBe(1);
            disconnect();
            unlinkSync(backups);
            await send();
            await server.pump(() => receipts === 1 && events.includes('snapshot.confirmed'));
            expect(events.filter(value => /^(kdbx|snapshot)\./.test(value))).toEqual([
                'snapshot.requested', 'kdbx.failed', 'snapshot.requested', 'kdbx.updated',
                'snapshot.unchanged', 'snapshot.confirmed'
            ]);
            expect(readFileSync(join(backups, item.name + '.kdbx')).equals(Buffer.from(bytes))).toBe(true);
            expect(storeStatus(directory).revisions).toBe(1);
        } finally { await server.stop(); store.close(); }
    } finally { rmSync(root, { recursive: true }); }
});

test('a blocked KDBX file does not starve another vault on the same peer', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'serve-deferred-'));
    const directory = join(root, 'store');
    try {
        initStore(directory);
        const store = openStore(directory);
        const blocked = offer(), other = offer();
        const receipts: string[] = [];
        let first: string | undefined;
        const server = await fixture({
            store,
            async backup({ vaultId }) {
                first ??= vaultId;
                if (vaultId === first) throw new KdbxBackupError('already-exists');
            },
            stored(item) { receipts.push(item.id); }
        });
        try {
            const bytes = await kdbx.save('Two vaults');
            const deliver = () => server.connect([blocked, other], async () => bytes.slice(0));
            const disconnect = await deliver();
            await server.pump(() => server.retries.length === 1);
            disconnect();
            await deliver();
            await server.pump(() => server.retries.length === 2);
            expect(receipts).toEqual([other.id]);
            expect(storeStatus(directory)).toMatchObject({ vaults: 2, revisions: 2 });
        } finally { await server.stop(); store.close(); }
    } finally { rmSync(root, { recursive: true }); }
});

test('a failed local write stops delivery before requesting the next copy', async () => {
    const store = {
        async list() { return []; },
        async putIfAbsent() { throw new StorageError('storage-full'); },
        async read() { throw Error('unexpected read'); },
        close() {}
    };
    const server = await fixture({ store });
    let reads = 0;
    try {
        const bytes = await kdbx.save('Example');
        await server.connect([offer(), offer()], async () => { reads++; return bytes; });
        await server.pump(() => reads > 0);
        expect(await server.result).toMatchObject({ code: 'storage-full' });
        expect(server.retries).toHaveLength(0);
        expect(server.logs).not.toContain('Snapshot saved.');
        expect(reads).toBe(1);
    } finally { await server.stop(); }
});

test('disconnecting during a write invalidates the commit guard before a retry', async () => {
    const resume = Promise.withResolvers<void>();
    let writing = false;
    let committed = false;
    const server = await fixture({ store: {
        async list() { return []; },
        async putIfAbsent(_, guard) {
            writing = true;
            await resume.promise;
            guard();
            committed = true;
        },
        async read() { throw Error('unexpected read'); },
        close() {}
    } });
    try {
        const bytes = await kdbx.save('Example');
        const disconnect = await server.connect([offer()], async () => bytes);
        await server.pump(() => writing);
        disconnect();
        resume.resolve();
        await server.connect([], async () => { throw Error('stale offer'); });
        expect(committed).toBe(false);
        expect(server.logs).not.toContain('Snapshot saved.');
    } finally {
        resume.resolve();
        await server.stop();
    }
    expect(await server.result).toBeUndefined();
});

test('Headless spends a single early renewal without a second service backoff', async () => {
    jest.useFakeTimers();
    const events: string[] = [];
    const server = await fixture({
        discovery: { cooldownMs: () => 0, reserveEarlyRefresh: () => true },
        diagnostic: event => events.push(event)
    });
    try {
        await server.listening;
        await Promise.resolve();
        jest.advanceTimersByTime(3000);
        jest.useRealTimers();
        await server.pump(() => server.endpoints.length === 2);
        expect(server.retries).toHaveLength(1);
        expect(server.retries[0]).toBeGreaterThanOrEqual(300);
        expect(server.retries[0]).toBeLessThan(800);
        expect(events).toEqual(['discovery.started', 'discovery.idle', 'discovery.retry', 'discovery.started']);
    } finally {
        jest.useRealTimers();
        await server.stop();
    }
});
