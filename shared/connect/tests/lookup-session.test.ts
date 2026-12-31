import { expect, spyOn, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { connect } from '@keewebx/p2p/session';
import { withLookupClient, queryProtocol, type ConnectQueryClient, type LookupClientOptions }
    from '@keewebx/connect-sdk/mesh/query';
import { serveLookup, type LookupProviderOptions } from '@keewebx/connect-sdk/mesh/query-provider';
import { header, lookupChannel, pack } from '../src/mesh/lookup-channel';
import { connectRoute, providerLink } from '../src/mesh/pair';
import { wire } from './pair-wire';

const origin = 'https://example.test:8443';
const network = { relays: [], stun: [] };
const sample = { username: 'synthetic', password: 'test password' };
const fill = async (client: ConnectQueryClient) => client.requestFill((await client.query(origin))[0]);

async function fixture(member = false) {
    const owner = await identity(await generateIdentity());
    const keys = await generateIdentity();
    const browser = await identity(keys);
    const link = { ownerKey: owner.publicKey, clientKey: browser.publicKey, origin, admission: nonce(),
        networkId: nonce(), secret: nonce() };
    const provider = member ? await identity(await generateIdentity()) : owner;
    const { transport, endpoints } = wire();
    const frames: string[][] = [];
    const vaultRef = nonce();
    const hooks = {
        before(_op: string) {},
        approve() {},
        drop(_op: string) { return false; }
    };
    const open = transport.open;
    transport.open = (...args) => {
        const port = open(...args);
        const send = port.send;
        port.send = async (frame, bytes, authorize) => {
            if (frame[0] !== 'data') return send(frame, bytes, authorize);
            hooks.before(frame[4]);
            if (!hooks.drop(frame[4])) await send(frame, bytes, authorize);
            frames.push(frame.slice(3));
        };
        return port;
    };
    const calls = { find: 0, approve: 0, read: 0, delivered: [] as string[] };
    const state = { verified: true, revision: true, approved: true, current: true };
    const cancel = new AbortController();
    const client: LookupClientOptions = {
        transport, network, profile: { link, keys }, provider: { id: provider.publicKey, name: 'Test phone' },
        signal: cancel.signal, origin, timeoutMs: 1000, current: () => state.current,
        async deliver(fields) { calls.delivered.push(fields.password); }
    };
    class Adapter {
        origin = origin;
        signal = new AbortController().signal;
        current() { return !this.signal.aborted; }
        allowsMetadata() { return this.current(); }
        async verify() {
            if (!this.current() || !state.verified) throw Error('private policy failure');
        }
        async find() {
            calls.find++;
            return [{
                metadata: { title: 'Test', vaultRef, entryRef: nonce(), versionRef: nonce(),
                    username: sample.username, vaultName: 'Personal' },
                async approve() {
                    calls.approve++;
                    hooks.approve();
                    return state.approved ? {
                        current: () => state.revision,
                        read() { calls.read++; return sample; }
                    } : null;
                }
            }];
        }
    }
    const host: LookupProviderOptions = { identity: provider, network, transport, timeoutMs: 1000,
        link: await providerLink(link, provider.publicKey), adapter: new Adapter() };
    const run = () => Promise.allSettled([serveLookup(host), withLookupClient(client, fill)]);
    return { client, host, calls, state, hooks, frames, endpoints, cancel, browser, run, vaultRef };
}

test('a scoped provider signs the lookup capability and confirms both responses before release', async () => {
    const { host, client, calls, frames, endpoints } = await fixture(true);
    const [result] = await Promise.all([withLookupClient(client, async session => {
        const [row] = await session.query(origin);
        expect(row.provider).toEqual(client.provider);
        expect(row).not.toHaveProperty('password');
        expect(row).not.toHaveProperty('matchToken');
        expect(calls).toEqual({ find: 1, approve: 0, read: 0, delivered: [] });
        return session.requestFill(row);
    }), serveLookup(host)]);
    expect(result).toBe('filled');
    expect(calls).toEqual({ find: 1, approve: 1, read: 1, delivered: [sample.password] });
    expect(frames.map(f => f[1])).toEqual(['ready', 'query', 'matches', 'ack', 'done', 'select', 'result', 'ack', 'done']);
    const query = frames[1][2], selection = frames[5][2];
    expect(query).not.toBe(selection);
    expect(frames.slice(1).every((f, i) => f.length === 3 && f[0] === queryProtocol &&
        f[2] === (i < 4 ? query : selection))).toBe(true);
    const direct = await connectRoute(host.link, network);
    expect(endpoints.every(p => p.closed && p.room !== direct.room && !p.events.liveCatalog)).toBe(true);
});

test('denial and dismissal after listing are final, with no reads or fallback', async () => {
    for (const dismiss of [true, false]) {
        const { host, client, state, calls, endpoints } = await fixture();
        state.approved = false;
        const [outcome] = await Promise.all([withLookupClient(client, async session => {
            const [row] = await session.query(origin);
            return dismiss ? 'dismissed' : session.requestFill(row);
        }), serveLookup(host)]);
        expect(outcome).toBe(dismiss ? 'dismissed' : 'denied');
        expect(calls).toEqual({ find: 1, approve: dismiss ? 0 : 1, read: 0, delivered: [] });
        expect(endpoints).toHaveLength(2);
    }
});

test('wrong site, changed key and missing provider scope cannot open a lookup', async () => {
    const { client, host, calls, endpoints } = await fixture();
    const site = 'https://example.test';
    await expect(withLookupClient({ ...client, origin: site }, fill)).rejects.toThrow('unavailable');
    await expect(withLookupClient({ ...client, profile: { ...client.profile, keys: await generateIdentity() } },
        fill)).rejects.toThrow('unavailable');
    await expect(serveLookup({ ...host, link: { ...host.link, origin: site } })).rejects.toThrow('unavailable');
    host.adapter.allowsMetadata = () => false;
    await expect(serveLookup(host)).rejects.toThrow('unavailable');
    expect(endpoints).toHaveLength(0);
    expect(calls.find).toBe(0);
});

test('a durable policy withdrawal at buffered dispatch suppresses the affected frame', async () => {
    for (const revoked of ['ready', 'matches', 'result']) {
        const { hooks, frames, state, calls, run } = await fixture();
        hooks.before = op => { if (op === revoked) state.verified = false; };
        const results = await run();
        expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
        expect(results.map(r => r.status === 'rejected' && r.reason.message))
            .toEqual(['Connect query unavailable', 'Connect query unavailable']);
        expect(frames.map(f => f[1])).not.toContain(revoked);
        expect(calls.find).toBe(revoked === 'ready' ? 0 : 1);
        expect(calls.delivered).toEqual([]);
    }
});

test('a revision change before dispatch or final confirmation suppresses delivery', async () => {
    for (const revoked of ['result', 'done']) {
        const { hooks, frames, calls, state, run } = await fixture();
        hooks.before = op => { if (op === revoked && calls.read) state.revision = false; };
        expect((await run()).map(r => r.status)).toEqual(['rejected', 'rejected']);
        expect(frames.filter(f => f[1] === 'result')).toHaveLength(revoked === 'result' ? 0 : 1);
        expect(frames.filter(f => f[1] === 'done')).toHaveLength(1);
        expect(calls.delivered).toEqual([]);
    }
});

for (const change of ['expiry', 'rollback']) {
    test('clock ' + change + ' during approval blocks the read before the timer fires', async () => {
        const { hooks, calls, run, frames } = await fixture();
        const start = Date.now();
        const clock = spyOn(Date, 'now').mockReturnValue(start);
        try {
            hooks.before = op => { if (op === 'matches') clock.mockReturnValue(start + 200); };
            // Roll back within the original lifetime, without crossing the start time.
            hooks.approve = () => clock.mockReturnValue(start + (change === 'expiry' ? 1000 : 100));
            expect((await run()).map(r => r.status)).toEqual(['rejected', 'rejected']);
            expect(calls).toEqual({ find: 1, approve: 1, read: 0, delivered: [] });
            expect(frames.map(f => f[1])).not.toContain('result');
        } finally { clock.mockRestore(); }
    });
}

for (const stage of ['result', 'done']) {
    test('a changed or superseded snapshot at buffered ' + stage + ' suppresses delivery', async () => {
        for (const change of ['superseded', 'replacement']) {
            const { client, host, hooks, calls, frames, vaultRef } = await fixture();
            const queryId = nonce();
            const version = { vaultRef, head: nonce(), ancestors: [], complete: true, superseded: false };
            host.adapter.versions = async request => request.queryId === queryId ? [version] : [];
            hooks.before = op => {
                if (op !== stage || !calls.read) return;
                if (change === 'superseded') version.superseded = true;
                else version.head = nonce();
            };
            const results = await Promise.allSettled([serveLookup(host), withLookupClient(client, async session => {
                const { matches } = await session.queryVersions(origin, queryId);
                return session.requestFill(matches[0]);
            })]);
            expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
            expect(calls).toEqual({ find: 1, approve: 1, read: 1, delivered: [] });
            expect(frames.filter(f => f[1] === 'result')).toHaveLength(stage === 'result' ? 0 : 1);
            expect(frames.filter(f => f[1] === 'done')).toHaveLength(1);
        }
    });
}

test('only the chosen vault must retain its head through delivery', async () => {
    const { client, host, hooks, calls, vaultRef } = await fixture();
    const chosen = { vaultRef, head: nonce(), ancestors: [nonce()], complete: true, superseded: false };
    const other = { ...chosen, vaultRef: nonce(), head: nonce() };
    host.adapter.versions = async () => [other, chosen];
    hooks.before = op => { if (op === 'result') other.superseded = true; };
    const [outcome] = await Promise.all([withLookupClient(client, async session => {
        const { matches } = await session.queryVersions(origin, nonce());
        return session.requestFill(matches[0]);
    }), serveLookup(host)]);
    expect(outcome).toBe('filled');
    expect(calls).toEqual({ find: 1, approve: 1, read: 1, delivered: [sample.password] });
});

test('a missing signed completion times out without delivering the pending result', async () => {
    const { host, client, hooks, calls } = await fixture();
    hooks.drop = op => op === 'done' && calls.read > 0;
    const [, result] = await Promise.allSettled([serveLookup(host), withLookupClient({ ...client, timeoutMs: 500 }, fill)]);
    expect(result.status).toBe('rejected');
    expect(calls.read).toBe(1);
    expect(calls.delivered).toEqual([]);
});

test('an unpinned peer, fill purpose or unsupported signed version never opens the picker', async () => {
    for (const mode of ['pin', 'purpose', 'version']) {
        const { client, host, frames, endpoints } = await fixture();
        const { route, purpose } = await lookupChannel(host.link, host.identity.publicKey, network);
        const peer = mode === 'pin' ? await identity(await generateIdentity()) : host.identity;
        let opened = false;
        const session = connect(host.transport, route, peer, mode === 'purpose' ? 'connect.fill.v2' : purpose,
            host.link.clientKey, {
                check() {}, closed() {}, async message() {},
                async ready() {
                    await session.send([mode === 'version' ? 'connect.lookup.v2' : queryProtocol, 'ready', nonce()]);
                }
            });
        await expect(withLookupClient(client, async () => { opened = true; })).rejects.toThrow('unavailable');
        await session.close();
        expect(opened).toBe(false);
        expect(endpoints).toHaveLength(2);
        expect(frames.map(f => f[1])).not.toContain('query');
    }
});

test('even an authenticated browser cannot skip query, change port or submit malformed frames', async () => {
    for (const mode of ['select', 'port', 'header', 'oversized', 'noncanonical']) {
        const { browser, host, calls } = await fixture();
        const { route, purpose } = await lookupChannel(host.link, host.identity.publicKey, network);
        const request = { protocol: queryProtocol, kind: 'query', queryId: nonce(),
            origin: mode === 'port' ? 'https://example.test' : origin } as const;
        const body = mode === 'oversized' ? new ArrayBuffer(65537) :
            mode === 'noncanonical' ? new TextEncoder().encode(' ' + JSON.stringify(request)).buffer : pack(request);
        const session = connect(host.transport, route, browser, purpose, host.identity.publicKey, {
            check() {}, closed() {}, async ready() {},
            async message() {
                if (mode === 'select') {
                    const requestId = nonce();
                    return session.send(header('select', requestId),
                        pack({ ...request, kind: 'select', matchToken: nonce(), requestId }));
                }
                await session.send(header('query', mode === 'header' ? nonce() : request.queryId), body);
            }
        });
        await expect(serveLookup(host)).rejects.toThrow('unavailable');
        await session.close();
        expect(calls.find).toBe(0);
        expect(calls.approve).toBe(0);
    }
});

test('cancelling during approval aborts the prompt and releases no credentials', async () => {
    const { host, run, calls, cancel } = await fixture();
    const find = host.adapter.find.bind(host.adapter);
    let aborted = false;
    host.adapter.find = async (request, signal) => {
        const [candidate] = await find(request, signal);
        return [{ ...candidate, async approve(_, active) {
            cancel.abort();
            await new Promise<void>(resolve => active.addEventListener('abort', () => resolve(), { once: true }));
            aborted = true;
            return { current: () => true, read() { calls.read++; return sample; } };
        } }];
    };
    const results = await run();
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(aborted).toBe(true);
    expect(calls.read).toBe(0);
    expect(calls.delivered).toEqual([]);
});

test('a second query cannot replace the in-session selection or trigger another provider search', async () => {
    const { host, client, calls } = await fixture();
    const [outcome] = await Promise.all([withLookupClient(client, async session => {
        await session.query(origin);
        await expect(session.query(origin)).rejects.toThrow('stale');
        return 'closed';
    }), serveLookup(host)]);
    expect(outcome).toBe('closed');
    expect(calls.find).toBe(1);
    expect(calls.approve).toBe(0);
});
