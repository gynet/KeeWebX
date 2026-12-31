import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { ConnectDiscovery, type DiscoveryOptions, type DiscoverySnapshot } from '@keewebx/connect-sdk/mesh/discovery';
import { serveLookup } from '@keewebx/connect-sdk/mesh/query-provider';
import { providerLink } from '../src/mesh/pair';
import { sendDirectDirectory } from '../src/mesh/query-channel';
import { wire } from './pair-wire';

const origin = 'https://login.example.test';
const network = { relays: [], stun: [] };
const device = () => generateIdentity().then(identity);
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function fixture() {
    const [owner, member, keys] = await Promise.all([device(), device(), generateIdentity()]);
    const link = { ownerKey: owner.publicKey, clientKey: (await identity(keys)).publicKey, origin,
        admission: nonce(), networkId: nonce(), secret: nonce() };
    const stop = new AbortController();
    const { signal } = stop;
    const { transport, endpoints } = wire();
    const channel = { network, transport };
    const profile = { keys, link };
    const id = member.publicKey;
    const state = { current: true, queries: 0, prompts: 0, deliveries: 0 };
    const options: DiscoveryOptions = {
        ...channel, profile, signal, origin, providers: [id], timeoutMs: 350,
        current: () => state.current, onChange() {}, async deliver() { state.deliveries++; }
    };
    const directory = (peers: readonly string[]) => sendDirectDirectory(channel, owner, link, peers, signal);
    async function serve(title: string, before = async () => {}, who = member) {
        const grant = new AbortController();
        const active = AbortSignal.any([signal, grant.signal]);
        const service = serveLookup({
            ...channel, identity: who, link: await providerLink(link, who.publicKey),
            adapter: {
                origin, signal: active, allowsMetadata: () => true, current: () => true, async verify() {},
                async find() {
                    state.queries++;
                    await before();
                    return title ? [{
                        metadata: { title, username: 'demo', vaultName: 'Personal',
                            entryRef: nonce(), vaultRef: nonce(), versionRef: nonce() },
                        async approve() { state.prompts++; return null; }
                    }] : [];
                }
            }
        });
        return { grant, closed: Promise.allSettled([service]) };
    }
    return { options, stop, serve, directory, id, owner, state, endpoints };
}

test('invalid origin, self, malformed, duplicate or oversized directories never open a route', async () => {
    const { options, id, endpoints } = await fixture();
    for (const providers of [[options.profile.link.clientKey], [id, id], ['not-a-key'], Array(65).fill(id)]) {
        expect(() => new ConnectDiscovery({ ...options, providers })).toThrow();
    }
    expect(() => new ConnectDiscovery({ ...options, origin: 'https://another.test' })).toThrow();
    expect(endpoints).toHaveLength(0);
});

test('discovery starts only with a live document and hides the pairing from serialization', async () => {
    const { options, endpoints } = await fixture();
    const d = new ConnectDiscovery({ ...options, current() { throw Error('Document gone'); } });
    expect(JSON.stringify(d)).not.toContain(options.profile.link.secret);
    expect(JSON.stringify(d)).not.toContain(options.profile.link.clientKey);
    await expect(d.refresh()).rejects.toThrow('cancelled');
    expect(endpoints).toHaveLength(0);
});

test('an online hint moves a late key ahead of silent peers without skipping signed negotiation', async () => {
    const { options, serve, id, state } = await fixture();
    const providers = [...(await Promise.all(Array.from({ length: 5 }, device))).map(p => p.publicKey), id];
    const early = Promise.withResolvers<DiscoverySnapshot>();
    const d = new ConnectDiscovery({ ...options, providers, timeoutMs: 1500,
        presence: { connection: key => key === id ? 'online' : 'unknown' },
        onChange(view) { if (view.sources.some(s => s.matches.length)) early.resolve(view); }
    });
    try {
        await serve('Live');
        const scan = d.refresh();
        const view = await early.promise;
        expect(view.sources.filter(s => s.status === 'pending')).toHaveLength(5);
        expect(view.sources.at(-1)?.matches[0].title).toBe('Live');
        expect([state.queries, state.prompts, state.deliveries]).toEqual([1, 0, 0]);
        d.close();
        await scan;
    } finally { d.close(); }
});

test('a newer signed empty directory removes cached rows even before the picker closes', async () => {
    const { options, state, serve, directory, endpoints } = await fixture();
    const seen = Promise.withResolvers<DiscoverySnapshot>();
    const d = new ConnectDiscovery({ ...options, timeoutMs: 1500, onChange(view) {
        if (view.sources[0]?.matches.length) seen.resolve(view);
    } });
    try {
        await serve('Cached');
        const scan = d.refresh();
        const [row] = (await seen.promise).sources[0].matches;
        await Promise.all([scan, directory([])]);
        expect(d.snapshot).toEqual({ checking: false, sources: [], accounts: [] });
        await expect(d.requestFill(row)).rejects.toThrow();
        expect(state.prompts).toBe(0);
        expect(endpoints.every(p => p.closed)).toBe(true);
    } finally { d.close(); }
});

test('a refreshed scan rejects both stale rows and copies of fresh ones', async () => {
    const { options, state, serve, directory, id } = await fixture();
    const d = new ConnectDiscovery(options);
    try {
        const first = await serve('First');
        await Promise.all([directory([id]), d.refresh()]);
        const old = d.snapshot.accounts[0].sources[0];
        expect(old.title).toBe('First');
        const next = d.refresh();
        await first.closed;
        await serve('Next');
        await Promise.all([next, directory([id])]);
        const row = d.snapshot.accounts[0].sources[0];
        expect(row).toBe(d.snapshot.sources[0].matches[0]);
        expect(row.title).toBe('Next');
        await expect(d.requestFill(old)).rejects.toThrow();
        await expect(d.requestFill({ ...row })).rejects.toThrow();
        expect(state.prompts).toBe(0);
        const [account] = d.snapshot.accounts;
        expect(account.status).toBe('unknown');
        await expect(d.requestFill(row)).rejects.toThrow('review');
        await expect(d.requestFill(row, { ...account })).rejects.toThrow('review');
        expect(await d.requestFill(row, account)).toBe('denied');
        await expect(d.requestFill(row)).rejects.toThrow();
        expect(state.prompts).toBe(1);
        expect(state.deliveries).toBe(0);
    } finally { d.close(); }
});

test('a delayed response cannot repopulate a newer generation', async () => {
    const { options, state, serve, directory, id } = await fixture();
    const entered = Promise.withResolvers<void>(), late = Promise.withResolvers<void>();
    const d = new ConnectDiscovery(options);
    try {
        const first = await serve('Obsolete', async () => { entered.resolve(); await late.promise; });
        const old = d.refresh();
        await entered.promise;
        const next = d.refresh();
        await Promise.all([old, first.closed]);
        await serve('New');
        await Promise.all([directory([id]), next]);
        late.resolve();
        await delay(10);
        expect(d.snapshot.sources.flatMap(s => s.matches.map(m => m.title))).toEqual(['New']);
        expect(state.queries).toBe(2);
        expect(state.prompts).toBe(0);
    } finally { late.resolve(); d.close(); }
});

test('partial matches cannot race an outstanding peer or directory update', async () => {
    const { options, serve, owner, id, state, endpoints } = await fixture();
    const first = Promise.withResolvers<DiscoverySnapshot>();
    const d = new ConnectDiscovery({ ...options, providers: [owner.publicKey, id], onChange(view) {
        if (view.sources.some(s => s.matches.length)) first.resolve(view);
    } });
    try {
        await serve('Ready');
        const scan = d.refresh();
        const view = await first.promise;
        expect(view.checking).toBe(true);
        expect(state.prompts).toBe(0);
        const [row] = view.sources.flatMap(s => s.matches);
        const [partial] = view.accounts;
        expect(partial.status).toBe('checking');
        await expect(d.requestFill(row, partial)).rejects.toThrow('busy');
        await scan;
        await expect(d.requestFill(row, partial)).rejects.toThrow('review');
        expect(state.prompts).toBe(0);
        const pending = d.requestFill(row, d.snapshot.accounts[0]);
        await expect(d.requestFill(row)).rejects.toThrow();
        await expect(d.refresh()).rejects.toThrow();
        expect(await pending).toBe('denied');
        expect(state.prompts).toBe(1);
        expect(d.snapshot.sources).toHaveLength(0);
        expect(endpoints.every(p => p.closed)).toBe(true);
    } finally { d.close(); }
});

for (const invalidation of ['abort', 'navigation', 'expiry', 'close']) {
    test(invalidation + ' invalidates listed choices and releases all connections', async () => {
        const { options, serve, stop, state, endpoints, id, directory } = await fixture();
        const d = new ConnectDiscovery({ ...options, lifetimeMs: invalidation === 'expiry' ? 450 : 5000 });
        try {
            await serve('Ready');
            await Promise.all([directory([id]), d.refresh()]);
            const [row] = d.snapshot.sources[0].matches;
            expect(row.title).toBe('Ready');
            if (invalidation === 'abort') stop.abort();
            if (invalidation === 'navigation') state.current = false;
            if (invalidation === 'expiry') await delay(460);
            if (invalidation === 'close') d.close();
            await expect(d.requestFill(row)).rejects.toThrow();
            expect(d.snapshot.sources).toHaveLength(0);
            expect(state.prompts).toBe(0);
            await delay(5);
            expect(endpoints.every(p => p.closed)).toBe(true);
        } finally { d.close(); }
    });
}

test('a confirmed empty search differs from a silent peer and a known offline member', async () => {
    const { options, serve, state, id, owner, endpoints } = await fixture();
    const unavailable = (await device()).publicKey;
    const d = new ConnectDiscovery({ ...options, providers: [owner.publicKey, id, unavailable],
        presence: { connection: key => key === unavailable ? 'offline' : 'unknown' } });
    try {
        const { grant, closed } = await serve('');
        await d.refresh();
        expect(d.snapshot.sources.map(s => s.status)).toEqual(['timeout', 'ready', 'unavailable']);
        expect(d.snapshot.sources.flatMap(s => s.matches)).toEqual([]);
        expect(state.queries).toBe(1);
        expect(state.prompts).toBe(0);
        expect(endpoints).toHaveLength(4); // one provider, two client sessions and directory
        grant.abort();
        await closed;
        await delay(10);
        expect(d.snapshot.sources[1].status).toBe('unavailable');
    } finally { d.close(); }
});

test('silent peers do not starve later keys and only four probes can be pending at once', async () => {
    const { options, serve, id, state, endpoints } = await fixture();
    const providers = [...(await Promise.all(Array.from({ length: 8 }, device))).map(p => p.publicKey), id];
    const d = new ConnectDiscovery({ ...options, providers, timeoutMs: 200 });
    try {
        await serve('Last');
        const scan = d.refresh();
        await delay(50);
        expect(endpoints.length).toBeLessThanOrEqual(6);
        await scan;
        expect(d.snapshot.sources.filter(s => s.status === 'timeout')).toHaveLength(8);
        expect(d.snapshot.sources.at(-1)?.matches[0]?.title).toBe('Last');
        expect(state.queries).toBe(1);
    } finally { d.close(); }
});

test('a signed but delayed answer is ignored once the provider times out', async () => {
    const { options, serve, state, endpoints } = await fixture();
    const late = Promise.withResolvers<void>();
    const d = new ConnectDiscovery(options);
    try {
        await serve('Too late', () => late.promise);
        await d.refresh();
        late.resolve();
        await delay(10);
        expect(d.snapshot.sources[0].status).toBe('timeout');
        expect(d.snapshot.sources[0].matches).toEqual([]);
        expect(state.queries).toBe(1);
        expect(state.prompts).toBe(0);
        expect(endpoints.every(p => p.closed)).toBe(true);
    } finally { late.resolve(); d.close(); }
});
