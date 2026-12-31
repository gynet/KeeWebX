import { expect, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { ConnectQueryClient, negotiateQuery, queryProtocol, readQueryMessage,
    type QueryClientAdapter, type QueryRequest, type SelectRequest } from '@keewebx/connect-sdk/mesh/query';
import { ConnectQueryProvider, type QueryCandidate, type QueryProviderAdapter } from '@keewebx/connect-sdk/mesh/query-provider';

const origin = 'https://login.example.test:8443';
const other = 'https://login.example.test';
const query = (): QueryRequest => ({ protocol: queryProtocol, kind: 'query', origin, queryId: nonce() });

function fixture() {
    const controller = new AbortController();
    const calls = { find: 0, approve: [] as string[], read: 0, delivered: [] as string[] };
    const state = { allowed: true, current: true, approve: true, revision: true };
    const binding = {
        origin, signal: controller.signal,
        current: () => state.current, allowsMetadata: () => state.allowed
    };
    const candidates: QueryCandidate[] = ['first', 'second'].map(title => ({
        metadata: { vaultRef: nonce(), entryRef: nonce(), versionRef: nonce(), username: 'demo', title, vaultName: 'Test' },
        async approve() {
            calls.approve.push(title);
            if (!state.approve) return null;
            return {
                current: () => state.revision,
                read() {
                    calls.read++;
                    return { username: 'demo', password: 'fixture-' + title };
                }
            };
        }
    }));
    const host: QueryProviderAdapter = {
        ...binding,
        async find() { calls.find++; return candidates; }
    };
    const server = new ConnectQueryProvider(host);
    const requests: (QueryRequest | SelectRequest)[] = [];
    const adapter: QueryClientAdapter = {
        ...binding, provider: { id: nonce(), name: 'Test phone' }, protocols: server.protocols,
        async exchange(request) {
            requests.push(request);
            return structuredClone(await server.handle(structuredClone(request)));
        },
        async deliver(fields) { calls.delivered.push(fields.password); }
    };
    const client = new ConnectQueryClient(adapter);
    return { controller, calls, state, candidates, host, server, requests, adapter, client };
}

test('a query exposes only metadata, then the chosen provider approves and delivers one record', async () => {
    const { client, calls, requests, server, adapter, candidates } = fixture();
    const rows = await client.query(origin);
    expect(rows).toEqual(candidates.map(({ metadata }) => ({ ...metadata, provider: adapter.provider })));
    expect(Object.isFrozen(rows[1])).toBe(true);
    expect(calls).toEqual({ find: 1, approve: [], read: 0, delivered: [] });
    expect(await client.requestFill(rows[1])).toBe('filled');
    expect(calls).toEqual({ find: 1, approve: ['second'], read: 1, delivered: ['fixture-second'] });
    expect(requests.map(r => r.kind)).toEqual(['query', 'select']);
    await expect(server.handle(requests[1])).rejects.toThrow('stale');
    await expect(client.requestFill(rows[0])).rejects.toThrow('stale');
    expect(calls.read).toBe(1);
});

test('legacy capabilities cannot enable lookup or cause a silent retry', async () => {
    const { adapter, requests } = fixture();
    expect(negotiateQuery(['connect.fill.v2', queryProtocol])).toBe(queryProtocol);
    for (const protocols of [[], ['connect.fill.v2'], ['connect.lookup.v2']]) {
        await expect(new ConnectQueryClient({ ...adapter, protocols }).query(origin)).rejects.toThrow('unsupported');
    }
    expect(requests).toHaveLength(0);
});

test('advertising a version or being paired grants no metadata access on either side', async () => {
    const { client, calls, server, state, requests } = fixture();
    state.allowed = false;
    await expect(client.query(origin)).rejects.toThrow('forbidden');
    await expect(server.handle(query())).rejects.toThrow('forbidden');
    expect(requests).toHaveLength(0);
    expect(calls.find).toBe(0);
});

for (const stage of ['selection', 'approval']) {
    test('a signed successor arriving during ' + stage + ' prevents reading the old password', async () => {
        const { client, host, candidates, calls } = fixture();
        const versions = candidates.map(({ metadata }) => ({
            vaultRef: metadata.vaultRef, head: nonce(), ancestors: [], complete: true, superseded: false
        }));
        let checks = 0;
        host.versions = async () => {
            if (++checks === (stage === 'selection' ? 2 : 3)) versions[0].superseded = true;
            return versions;
        };
        await client.query(origin);
        expect(checks).toBe(0);
        const { matches, versions: initial } = await client.queryVersions(origin, nonce());
        expect(initial).toEqual(versions);
        await expect(client.requestFill(matches[0])).rejects.toThrow('stale');
        expect(calls.approve.length).toBe(stage === 'selection' ? 0 : 1);
        expect(calls.read).toBe(0);
        expect(calls.delivered).toEqual([]);
    });
}

test('a superseded snapshot cannot become selectable again in the same query', async () => {
    const { client, host, candidates, calls } = fixture();
    const versions = candidates.map(({ metadata }) => ({
        vaultRef: metadata.vaultRef, head: nonce(), ancestors: [], complete: true, superseded: true
    }));
    host.versions = async () => versions;
    const { matches } = await client.queryVersions(origin, nonce());
    versions[0].superseded = false;
    await expect(client.requestFill(matches[0])).rejects.toThrow('stale');
    expect(calls).toEqual({ find: 1, approve: [], read: 0, delivered: [] });
});

test('a different origin is rejected before the provider searches', async () => {
    const { client, server, calls } = fixture();
    await expect(client.query(other)).rejects.toThrow('forbidden');
    await expect(server.handle({ ...query(), origin: other })).rejects.toThrow('forbidden');
    expect(calls.find).toBe(0);
});

test('an authorized query with no matching account returns an empty list', async () => {
    const { client, host, calls } = fixture();
    host.find = async () => [];
    expect(await client.query(origin)).toEqual([]);
    expect(calls.approve).toEqual([]);
});

test('navigation while a reply is in transit prevents even metadata from reaching the picker', async () => {
    const { adapter, client, server, state } = fixture();
    adapter.exchange = async request => {
        const reply = await server.handle(request);
        state.current = false;
        return reply;
    };
    await expect(client.query(origin)).rejects.toThrow('forbidden');
});

test('denial consumes the whole selection without reading credentials', async () => {
    const { client, state, calls } = fixture();
    state.approve = false;
    const rows = await client.query(origin);
    expect(await client.requestFill(rows[0])).toBe('denied');
    await expect(client.requestFill(rows[1])).rejects.toThrow('stale');
    expect(calls.read).toBe(0);
    expect(calls.delivered).toEqual([]);
});

test('cloned, foreign and replaced rows cannot start approval', async () => {
    const { client, calls } = fixture();
    const [row] = await client.query(origin);
    await expect(client.requestFill({ ...row })).rejects.toThrow('stale');
    await expect(fixture().client.requestFill(row)).rejects.toThrow('stale');
    await client.query(origin);
    await expect(client.requestFill(row)).rejects.toThrow('stale');
    expect(calls.approve).toEqual([]);
});

test('tokens cannot cross provider sessions, queries or entries', async () => {
    const { server, calls } = fixture();
    const first = await server.handle(query());
    if (first.kind !== 'matches') throw new Error('missing matches');
    const select = { ...query(), kind: 'select', queryId: first.queryId, requestId: nonce(),
        matchToken: first.matches[0].matchToken };
    const peer = fixture().server;
    await peer.handle({ ...query(), queryId: first.queryId });
    await expect(peer.handle(select)).rejects.toThrow('stale');
    await server.handle(query());
    await expect(server.handle(select)).rejects.toThrow('stale');
    await server.handle({ ...query(), queryId: first.queryId });
    await expect(server.handle({ ...select, matchToken: nonce() })).rejects.toThrow('stale');
    expect(calls.approve).toEqual([]);
});

test('malformed input, fake approvals, extra fields and untrusted metadata are rejected', () => {
    const { candidates } = fixture();
    const row = { ...candidates[0].metadata, matchToken: nonce() };
    const matches = { ...query(), kind: 'matches', matches: [row] };
    const select = { ...query(), kind: 'select', requestId: nonce(), matchToken: nonce() };
    for (const input of [
        { ...query(), origin: origin + '/login' }, { ...query(), origin: 'http://example.test' },
        { ...query(), queryId: 'x' }, { ...query(), protocol: 'connect.fill.v2' },
        { ...select, kind: 'approved' }, { ...select, approved: true }, { ...select, requestId: select.queryId },
        { ...matches, password: 'fixture' }, { ...matches, matches: [row, row] },
        { ...matches, matches: Array(33).fill(row) }, { ...matches, matches: new Array(1) },
        ...[{ password: 'fixture' }, { title: '\u202espoof' }, { vaultRef: '' }, { username: 5 },
            { matchToken: '' }, { [Symbol()]: 1 }].map(extra => ({ ...matches, matches: [{ ...row, ...extra }] }))
    ]) expect(() => readQueryMessage(input)).toThrow('Connect query');
});

test('the provider rejects credential-bearing metadata and excessive results before returning them', async () => {
    const { host, candidates, server } = fixture();
    const candidate = candidates[0];
    host.find = async () => [{ ...candidate, metadata: { ...candidate.metadata, password: 'fixture' } }];
    await expect(server.handle(query())).rejects.toThrow('invalid');
    host.find = async () => Array(33).fill(candidate);
    await expect(server.handle(query())).rejects.toThrow('invalid');
});

test('revoke or cancel during lookup prevents disclosure', async () => {
    const { client, host, candidates, state, controller } = fixture();
    host.find = async () => { state.allowed = false; return candidates; };
    await expect(client.query(origin)).rejects.toThrow('forbidden');
    state.allowed = true;
    host.find = async () => { controller.abort(); return candidates; };
    await expect(client.query(origin)).rejects.toThrow('cancelled');
});

test('revoke during approval and changes of revision prevent a read', async () => {
    const { client, state, candidates, calls } = fixture();
    const [first, second] = await client.query(origin);
    state.revision = false;
    await expect(client.requestFill(first)).rejects.toThrow('stale');
    state.revision = true;
    const approve = candidates[1].approve;
    candidates[1].approve = async (...args) => { state.allowed = false; return approve(...args); };
    const rows = await client.query(origin);
    await expect(client.requestFill(rows[1])).rejects.toThrow('forbidden');
    await expect(client.requestFill(second)).rejects.toThrow('stale');
    expect(calls.read).toBe(0);
});

test('a stale approval detected immediately after reading suppresses delivery', async () => {
    const { client, candidates, calls } = fixture();
    let current = true;
    candidates[0].approve = async () => ({
        current: () => current,
        read() { current = false; return { username: 'demo', password: 'fixture' }; }
    });
    const [row] = await client.query(origin);
    await expect(client.requestFill(row)).rejects.toThrow('stale');
    expect(calls.delivered).toEqual([]);
});

test('a wrong request, origin, query or username in the reply cannot be filled', async () => {
    for (const override of [{ requestId: nonce() }, { origin: other }, { queryId: nonce() },
        { fields: { username: 'other', password: 'fixture' } }]) {
        const { client, adapter, calls, server } = fixture();
        const [row] = await client.query(origin);
        adapter.exchange = async request => ({ ...await server.handle(request), ...override });
        await expect(client.requestFill(row)).rejects.toThrow('invalid');
        expect(calls.delivered).toEqual([]);
    }
});

test('abort after approval but before receipt suppresses delivery', async () => {
    const { client, adapter, calls, controller, server } = fixture();
    const [row] = await client.query(origin);
    adapter.exchange = async request => {
        const reply = await server.handle(request);
        controller.abort();
        return reply;
    };
    await expect(client.requestFill(row)).rejects.toThrow('cancelled');
    expect(calls.delivered).toEqual([]);
});

test('overlapping requests cannot race a local approval', async () => {
    const { client, server, calls } = fixture();
    const [row] = await client.query(origin);
    const first = client.requestFill(row);
    await expect(client.requestFill(row)).rejects.toThrow('busy');
    expect(await first).toBe('filled');
    const pending = server.handle(query());
    await expect(server.handle(query())).rejects.toThrow('busy');
    await pending;
    expect(calls.read).toBe(1);
});

test('unexpected adapter errors do not expose their detail', async () => {
    const { client, adapter } = fixture();
    adapter.exchange = async () => { throw new Error('private details'); };
    await expect(client.query(origin)).rejects.toThrow(/^Connect query unavailable$/);
});
