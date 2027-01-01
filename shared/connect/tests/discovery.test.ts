import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { ConnectDiscovery, PairedDirectory, type DiscoveryOptions, type DiscoverySnapshot } from '@keewebx/connect-sdk/mesh/discovery';
import { serveLookup } from '@keewebx/connect-sdk/mesh/query-provider';
import { providerLink } from '../src/mesh/pair';
import type { VaultVersion } from '../src/mesh/query';
import { sendDirectDirectory } from '../src/mesh/query-channel';
import { wire } from './pair-wire';

const origin = 'https://login.example.test';
const network = { relays: [], stun: [] };
const device = () => generateIdentity().then(identity);
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const witness = (vaultRef = nonce(), ancestors: string[] = []): VaultVersion =>
    ({ vaultRef, head: nonce(), ancestors, complete: true, superseded: false });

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
    async function serve(title: string, before = async () => {}, who = member, version?: VaultVersion) {
        const grant = new AbortController();
        const active = AbortSignal.any([signal, grant.signal]);
        const service = serveLookup({
            ...channel, identity: who, link: await providerLink(link, who.publicKey),
            adapter: {
                origin, signal: active, allowsMetadata: () => true, current: () => true, async verify() {},
                versions: version ? async () => [version] : undefined,
                async find() {
                    state.queries++;
                    await before();
                    return title ? [{
                        metadata: { title, username: 'demo', vaultName: 'Personal',
                            entryRef: nonce(), vaultRef: version?.vaultRef ?? nonce(), versionRef: nonce() },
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
        expect(account.status).toBe('current');
        expect(account.recommended).toBe(row);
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

test('only the authenticated owner is a candidate before the first list, including after interruption', async () => {
    const { options, owner, serve, state, endpoints } = await fixture();
    const list = new PairedDirectory(options, options.profile);
    expect(list.confirmed).toBe(false);
    expect(list.keys).toEqual([owner.publicKey]);
    expect(() => new ConnectDiscovery({ ...options, profile: { ...options.profile }, providers: list }))
        .toThrow('forbidden');
    const join = list.refresh(options.signal).catch(() => undefined);
    const d = new ConnectDiscovery({ ...options, providers: list, silentMs: 80 });
    try {
        await serve('Paired device', undefined, owner, witness());
        await d.refresh();
        await join;
        expect(endpoints).toHaveLength(3); // One directory connection shared with Find, one lookup pair.
        expect(d.snapshot.sources.map(s => s.provider.id)).toEqual([owner.publicKey]);
        const [account] = d.snapshot.accounts;
        expect(account.status).toBe('current');
        expect(account.recommended).toBe(account.sources[0]);
        expect(state.prompts).toBe(0);
        expect(await d.requestAccount(account)).toBe('denied');
        expect(state.prompts).toBe(1);
        expect(state.deliveries).toBe(0);
    } finally { d.close(); }
});

test('a signed empty list received during Find supersedes the paired owner on the next search too', async () => {
    const { options, directory, owner, serve, state } = await fixture();
    const changes: (readonly string[])[] = [];
    const list = new PairedDirectory(options, options.profile, undefined, keys => changes.push(keys));
    const first = new ConnectDiscovery({ ...options, providers: list });
    try {
        await Promise.all([directory([]), first.refresh()]);
        expect(list.confirmed).toBe(true);
        expect(list.keys).toEqual([]);
        expect(changes).toEqual([[]]);
    } finally { first.close(); }
    const next = new ConnectDiscovery({ ...options, providers: list });
    const host = await serve('Must not be queried', undefined, owner);
    try {
        await next.refresh();
        expect(next.snapshot.sources).toEqual([]);
        expect(state.queries).toBe(0);
    } finally { next.close(); host.grant.abort(); }
});

test('reviewing available results retires pending routes, invalidates old choices and still requires explicit approval', async () => {
    const { options, owner, serve, state, id } = await fixture();
    const reply = Promise.withResolvers<DiscoverySnapshot>();
    const d = new ConnectDiscovery({ ...options, providers: [id, owner.publicKey], timeoutMs: 2000,
        onChange(view) { if (view.accounts.length) reply.resolve(view); } });
    try {
        await serve('Visible');
        const scan = d.refresh();
        const view = await reply.promise;
        expect(view.checking).toBe(true);
        d.reviewAvailable({ ...view });
        expect(d.snapshot.checking).toBe(true);
        d.reviewAvailable(view);
        await scan;
        expect(d.snapshot.checking).toBe(false);
        expect(d.snapshot.sources[1].status).toBe('unavailable');
        expect(state.prompts).toBe(0);
        await expect(d.requestAccount(view.accounts[0], view.accounts[0].sources[0])).rejects.toThrow('stale');
        const [reviewed] = d.snapshot.accounts;
        expect(reviewed.recommended).toBe(reviewed.sources[0]);
        expect(await d.requestAccount(reviewed)).toBe('denied');
        expect(state.prompts).toBe(1);
        expect(state.deliveries).toBe(0);
    } finally { d.close(); }
});

test('a silent peer gets a cooldown, while an already connected slow provider keeps its normal budget', async () => {
    const { options, owner, serve, state, id, directory, endpoints } = await fixture();
    const silent = new Set<string>();
    const providers = [owner.publicKey, id];
    const d = new ConnectDiscovery({ ...options, providers, timeoutMs: 1500, silentMs: 75,
        presence: { connection: key => silent.has(key) ? 'cooldown' : 'unknown', silent: key => silent.add(key) } });
    try {
        const first = await serve('Still responding', () => delay(150));
        await Promise.all([directory(providers), d.refresh()]);
        expect([...silent]).toEqual([owner.publicKey]);
        expect(d.snapshot.sources.map(s => s.status)).toEqual(['timeout', 'ready']);
        first.grant.abort();
        await first.closed;
        const before = endpoints.length;
        await serve('Responded again');
        await Promise.all([directory(providers), d.refresh()]);
        expect(d.snapshot.sources.map(s => s.status)).toEqual(['skipped', 'ready']);
        expect(endpoints.length - before).toBe(4); // No new lookup channel for the skipped peer.
        expect(state.queries).toBe(2);
        expect(state.prompts).toBe(0);
    } finally { d.close(); }
});

test('negotiation updates the picker once but cannot authorize a query or survive a disconnect', async () => {
    const { options, endpoints, serve, state } = await fixture();
    const opened = Promise.withResolvers<void>(), lost = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
    const views: DiscoverySnapshot[] = [];
    const d = new ConnectDiscovery({ ...options, timeoutMs: 1500,
        transport: { open(route, events) {
            opened.resolve();
            return options.transport.open(route, events);
        } },
        onChange(view) {
            views.push(view);
            if (view.sources[0]?.status === 'unavailable') lost.resolve();
            if (view.sources[0]?.online) ready.resolve();
        } });
    try {
        d.prepare();
        await opened.promise;
        const initial = d.snapshot;
        const { events } = endpoints[0];
        events.negotiating!();
        const responding = d.snapshot;
        expect(initial.sources[0].responding).toBeUndefined();
        expect(views.at(-1)).toBe(responding);
        expect(responding.sources[0].responding).toBe(true);
        expect(responding.sources[0].online).toBeUndefined();
        expect(responding.checking).toBe(true);
        expect(() => d.searchOnline()).toThrow('unavailable');
        events.negotiating!();
        expect(views.filter(v => v.sources[0]?.responding)).toHaveLength(1);
        events.closed();
        await lost.promise;
        expect(d.snapshot.sources[0].responding).toBeUndefined();
        await serve('Fresh');
        d.prepare();
        const retry = d.snapshot;
        events.negotiating!();
        expect(d.snapshot).toBe(retry);
        await ready.promise;
        expect(d.snapshot.sources[0].responding).toBeUndefined();
        expect(state.queries + state.prompts + state.deliveries).toBe(0);
    } finally { d.close(); }
});

test('focusing a reminder reuses the pending channel and withdraws the other signed provider', async () => {
    const { options, endpoints, serve, state, id, owner } = await fixture();
    const opened = Promise.withResolvers<void>(), ownerReady = Promise.withResolvers<void>();
    const memberReady = Promise.withResolvers<void>(), found = Promise.withResolvers<void>();
    const d = new ConnectDiscovery({ ...options, providers: [owner.publicKey, id], timeoutMs: 1500,
        transport: { open(route, events) {
            const channel = options.transport.open(route, events);
            if (endpoints.length === 3) opened.resolve();
            return channel;
        } },
        onChange(view) {
            for (const s of view.sources) if (s.online) (s.provider.id === id ? memberReady : ownerReady).resolve();
            if (view.accounts.length) found.resolve();
        } });
    try {
        await serve('Other', undefined, owner);
        d.prepare();
        await Promise.all([opened.promise, ownerReady.promise]);
        expect(() => d.focusOn(options.profile.link.clientKey)).toThrow('forbidden');
        d.focusOn(id);
        expect(d.snapshot.sources.map(s => s.provider.id)).toEqual([id]);
        expect(() => d.focusOn(owner.publicKey)).toThrow('forbidden');
        await expect(d.refresh()).rejects.toThrow('stale');
        d.prepare();
        d.directoryChanged();
        await serve('Chosen');
        await memberReady.promise;
        expect(endpoints).toHaveLength(4);
        expect(endpoints.filter(e => !e.closed)).toHaveLength(2);
        expect(state.queries).toBe(0);
        d.searchOnline();
        await found.promise;
        expect(d.snapshot.accounts[0].sources[0].title).toBe('Chosen');
        expect(state.queries).toBe(1);
        expect(state.prompts + state.deliveries).toBe(0);
    } finally { d.close(); }
});

test('focused retries stay scoped to the target and a signed removal cancels its live channel', async () => {
    const { options, serve, state, id, owner, directory } = await fixture();
    const list = new PairedDirectory(options, options.profile, [id, owner.publicKey], () => d.directoryChanged());
    let skip = true;
    const ready = Promise.withResolvers<void>();
    const d = new ConnectDiscovery({ ...options, providers: list,
        presence: { connection: () => skip ? 'cooldown' : 'unknown' },
        onChange(view) { if (view.sources[0]?.online) ready.resolve(); } });
    try {
        d.prepare();
        d.focusOn(id);
        skip = false;
        await serve('Revoked');
        d.prepare();
        await ready.promise;
        expect(d.snapshot.sources.map(s => s.provider.id)).toEqual([id]);
        await Promise.all([directory([owner.publicKey]), list.refresh(options.signal)]);
        expect(d.snapshot.sources).toHaveLength(0);
        expect(() => d.searchOnline()).toThrow('stale');
        expect(() => d.prepare()).toThrow('cancelled');
        expect(state.queries + state.prompts + state.deliveries).toBe(0);
    } finally { d.close(); }
});

test('one live peer and four silent devices: check readiness without querying, reuse only the signed session', async () => {
    const { options, serve, id, state, endpoints } = await fixture();
    const providers = [...(await Promise.all(Array.from({ length: 4 }, device))).map(d => d.publicKey), id];
    const ready = Promise.withResolvers<void>();
    const results = Promise.withResolvers<DiscoverySnapshot>();
    const d = new ConnectDiscovery({ ...options, providers, timeoutMs: 3000,
        onChange(view) {
            if (view.sources[4]?.online) ready.resolve();
            if (view.accounts.length && !view.checking) results.resolve(view);
        } });
    try {
        await serve('Online', undefined, undefined, witness());
        d.prepare();
        await ready.promise;
        expect(d.snapshot.sources.filter(s => s.online).map(s => s.provider.id)).toEqual([id]);
        expect(d.snapshot.sources.slice(0, 4).every(s => s.status === 'pending')).toBe(true);
        expect(state.queries).toBe(0);
        expect(state.prompts).toBe(0);
        const opened = endpoints.length;
        d.searchOnline();
        expect(d.snapshot.sources[4].online).toBe(true);
        expect(d.snapshot.sources.slice(0, 4).every(s => s.status === 'unconfirmed')).toBe(true);
        const view = await results.promise;
        expect(endpoints).toHaveLength(opened);
        expect(endpoints.filter(e => !e.closed)).toHaveLength(2);
        expect(state.queries).toBe(1);
        expect(state.prompts).toBe(0);
        expect(view.accounts[0].status).toBe('current');
        expect(view.accounts[0].recommended).toBe(view.accounts[0].sources[0]);
        expect(() => d.searchOnline()).toThrow('stale');
        expect(await d.requestAccount(view.accounts[0])).toBe('denied');
        expect(state.prompts).toBe(1);
        expect(state.deliveries).toBe(0);
    } finally { d.close(); }
});

for (const status of ['unknown', 'conflict'] as const) {
    test('observed ' + status + ' copies still require an explicit choice after a provider disconnects', async () => {
        const { options, owner, id, state, serve, directory } = await fixture();
        const providers = [owner.publicKey, id];
        const withdrawn = Promise.withResolvers<void>();
        const d = new ConnectDiscovery({ ...options, providers, onChange(view) {
            if (view.sources[0]?.status === 'unavailable') withdrawn.resolve();
        } });
        try {
            const vault = nonce(), parents = status === 'conflict' ? [nonce()] : [];
            const peer = await serve('Owner', undefined, owner, witness(vault, parents));
            await serve('Member', undefined, undefined, witness(vault, parents));
            await Promise.all([directory(providers), d.refresh()]);
            const initial = d.snapshot.accounts;
            expect(initial.map(account => account.status)).toEqual([status, status]);
            peer.grant.abort();
            await withdrawn.promise;
            const [account] = d.snapshot.accounts;
            expect(account.status).toBe(status);
            expect(account.recommended).toBeUndefined();
            await expect(d.requestAccount(initial[0], initial[0].sources[0])).rejects.toThrow('stale');
            await expect(d.requestAccount(account)).rejects.toThrow('review');
            await expect(d.requestFill(account.sources[0])).rejects.toThrow('review');
            expect(state.prompts).toBe(0);
            expect(await d.requestAccount(account, account.sources[0])).toBe('denied');
            expect(state.prompts).toBe(1);
        } finally { d.close(); }
    });
}

test('a late directory addition cannot receive the search, and removal invalidates the recommendation', async () => {
    const { options, owner, id, serve, directory, state } = await fixture();
    const list = new PairedDirectory(options, options.profile, [id], () => d.directoryChanged());
    const d = new ConnectDiscovery({ ...options, providers: list });
    try {
        await serve('Member');
        await Promise.all([directory([id]), d.refresh()]);
        const [account] = d.snapshot.accounts;
        expect(account.recommended).toBe(account.sources[0]);
        const late = await serve('Late', undefined, owner);
        try {
            await Promise.all([directory([id, owner.publicKey]), list.refresh(options.signal)]);
            expect(d.snapshot.sources.map(source => source.provider.id)).toEqual([id]);
            expect(state.queries).toBe(1);
            await Promise.all([directory([owner.publicKey]), list.refresh(options.signal)]);
            expect(d.snapshot.accounts).toHaveLength(0);
            await expect(d.requestAccount(account)).rejects.toThrow('stale');
            expect(state.prompts + state.deliveries).toBe(0);
        } finally { late.grant.abort(); }
    } finally { d.close(); }
});

test('retry keeps a signed connection while checking a previously skipped device', async () => {
    const { options, serve, owner, id, endpoints, state } = await fixture();
    const first = Promise.withResolvers<void>(), both = Promise.withResolvers<void>();
    let skipped = true;
    const d = new ConnectDiscovery({ ...options, providers: [id, owner.publicKey], timeoutMs: 1500,
        presence: { connection: key => skipped && key === owner.publicKey ? 'cooldown' : 'unknown' },
        onChange(view) {
            if (view.sources[0]?.online) first.resolve();
            if (view.sources.filter(s => s.online).length === 2) both.resolve();
        } });
    try {
        await serve('First');
        d.prepare();
        await first.promise;
        expect(d.snapshot.sources[1].status).toBe('skipped');
        const initial = endpoints.slice();
        skipped = false;
        await serve('Second', async () => {}, owner);
        d.prepare();
        await both.promise;
        expect(endpoints).toHaveLength(initial.length + 2);
        expect(initial.every(e => !e.closed)).toBe(true);
        expect(state.queries + state.prompts + state.deliveries).toBe(0);
    } finally { d.close(); }
});

test('a previously online hint and a withdrawn signed channel cannot start an account query', async () => {
    const { options, serve, state } = await fixture();
    const ready = Promise.withResolvers<void>(), withdrawn = Promise.withResolvers<void>();
    const d = new ConnectDiscovery({ ...options, presence: { connection: () => 'online' },
        onChange(view) {
            if (view.sources[0]?.online) ready.resolve();
            if (view.sources[0]?.status === 'unavailable') withdrawn.resolve();
        } });
    try {
        const host = await serve('Now offline');
        d.prepare();
        expect(() => d.searchOnline()).toThrow('unavailable');
        await ready.promise;
        host.grant.abort();
        await withdrawn.promise;
        expect(() => d.searchOnline()).toThrow('unavailable');
        expect(state.queries + state.prompts + state.deliveries).toBe(0);
    } finally { d.close(); }
});

test('a signed empty directory invalidates a ready provider before Find', async () => {
    const { options, serve, state, directory, id } = await fixture();
    const ready = Promise.withResolvers<void>();
    const list = new PairedDirectory(options, options.profile, [id], () => d.directoryChanged());
    const d = new ConnectDiscovery({ ...options, providers: list,
        onChange(view) { if (view.sources[0]?.online) ready.resolve(); } });
    try {
        await serve('Removed');
        d.prepare();
        await ready.promise;
        await Promise.all([list.refresh(options.signal), directory([])]);
        expect(d.snapshot.sources).toHaveLength(0);
        expect(() => d.searchOnline()).toThrow('unavailable');
        expect(state.queries + state.prompts + state.deliveries).toBe(0);
    } finally { d.close(); }
});
