import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { connect } from '@keewebx/p2p/session';
import { browserScope, isMeshFillOrigin, joinConnect, requestDirectFill, type ConnectProfile }
    from '@keewebx/connect-sdk/mesh/client';
import { browserScope as providerScope, connectRoute, pairConnect, providerLink, serveDirectFill }
    from '@keewebx/connect-sdk/mesh/provider';
import { queryProtocol, withLookupClient, type LookupClientOptions } from '@keewebx/connect-sdk/mesh/query';
import { serveLookup, type LookupProviderOptions } from '@keewebx/connect-sdk/mesh/query-provider';
import { header, lookupChannel, pack, unpack } from '../src/mesh/lookup-channel';
import { wire } from './pair-wire';

const network = { relays: [], stun: [] };
const site = 'https://login.example.test';
const sibling = 'https://mail.example.test';
const demo = 'https://beta.keewebx.app';
const invalid = [browserScope, 'http://login.example.test', 'https://keewebx.app', demo,
    'https://login.beta.keewebx.app:8443', 'https://127.0.0.1', 'https://[::1]', 'https://localhost',
    'https://user@login.example.test', site + '/', site + '?q=1', site + '#form', site + '.'];

async function pair(scope: string): Promise<ConnectProfile> {
    const { transport } = wire();
    const owner = await identity(await generateIdentity());
    const qr = Promise.withResolvers<string>();
    const options = { network, transport, signal: AbortSignal.timeout(2000), origin: scope, confirm: async () => true };
    const browser = joinConnect({ ...options, temporary: true, showRequest: qr.resolve });
    const browserRequest = await Promise.race([qr.promise, browser.then(() => { throw Error('missing QR'); })]);
    const [profile, link] = await Promise.all([browser, pairConnect({ ...options, identity: owner,
        intent: { networkId: nonce(), temporary: true, name: 'Owner', browserRequest }, invite() {} })]);
    expect(profile.link).toEqual(link);
    expect(link.origin).toBe(scope);
    return profile;
}

// The owner does not participate in lookups. A separate authorized member receives a scoped link.
async function fixture(scope: string = browserScope) {
    const profile = await pair(scope);
    const browser = await identity(profile.keys);
    const member = await identity(await generateIdentity());
    const { transport, endpoints } = wire();
    const version = { vaultRef: nonce(), head: nonce(), complete: true, superseded: false, ancestors: [] };
    const fields = { username: 'demo', password: 'synthetic' };
    const calls = { find: [] as string[], versions: [] as string[], approve: [] as string[], reads: 0, delivered: 0 };
    const common = { transport, network, timeoutMs: 1000 };
    const live = { current: () => true, signal: new AbortController().signal };
    const client: LookupClientOptions = { ...common, ...live, profile, origin: site,
        provider: { id: member.publicKey, name: 'Member' },
        async deliver(values) { expect(values).toEqual(fields); calls.delivered++; } };
    const host: LookupProviderOptions = { ...common, identity: member,
        link: await providerLink(profile.link, member.publicKey), adapter: {
            ...live, origin: scope, allowsMetadata: () => true, async verify() {},
            async versions({ origin }) { calls.versions.push(origin); return [version]; },
            async find({ origin }) {
                calls.find.push(origin);
                return [{
                    metadata: { title: 'Example', username: fields.username, vaultName: 'Test',
                        vaultRef: version.vaultRef, entryRef: nonce(), versionRef: nonce() },
                    async approve(request) {
                        calls.approve.push(request.origin);
                        return { current: () => true, read() { calls.reads++; return fields; } };
                    }
                }];
            }
        } };
    return { host, client, browser, calls, endpoints };
}

test('one Sites admission supports fresh signed lookups, each pinned through version checks and approval', async () => {
    expect(browserScope).toBe('urn:keewebx:connect:sites:1');
    expect(providerScope).toBe(browserScope);
    expect(isMeshFillOrigin(browserScope)).toBe(false);
    const { host, client, calls } = await fixture();
    const origins = [site, sibling + ':8443'];
    for (const origin of origins) {
        const start = calls.versions.length;
        const [outcome] = await Promise.all([withLookupClient({ ...client, origin }, async session => {
            await expect(session.query(sibling)).rejects.toThrow('forbidden');
            const { matches, versions } = await session.queryVersions(origin, nonce());
            expect(versions).toHaveLength(1);
            expect(matches).toHaveLength(1);
            expect(calls.reads).toBe(calls.delivered);
            return session.requestFill(matches[0]);
        }), serveLookup(host)]);
        expect(outcome).toBe('filled');
        const checks = calls.versions.slice(start);
        expect(checks.length).toBeGreaterThan(1);
        expect(checks.every(value => value === origin)).toBe(true);
        expect(client.profile.link.origin).toBe(browserScope);
        expect(host.link.origin).toBe(browserScope);
    }
    expect(calls.find).toEqual(origins);
    expect(calls.approve).toEqual(origins);
    expect(calls.reads).toBe(2);
    expect(calls.delivered).toBe(2);
});

// Exercise the provider with a real authenticated browser that bypasses the client-side origin guard.
async function rejectedRequest({ host, browser }: Awaited<ReturnType<typeof fixture>>, origin: string, switchTo?: string) {
    const { route, purpose } = await lookupChannel(host.link, host.identity.publicKey, network);
    const query = { protocol: queryProtocol, kind: 'query', queryId: nonce(), origin } as const;
    const sent: string[] = [];
    let matchToken: string | undefined;
    const session = connect(host.transport, route, browser, purpose, host.identity.publicKey, {
        check() {}, closed() {}, async ready() {},
        async message(fields, bytes) {
            const { op, id, body } = unpack(fields, bytes);
            if (op === 'ready') {
                await session.send(header('query', query.queryId), pack(query));
                sent.push('query');
            } else if (op === 'matches' && body?.kind === 'matches' && switchTo) {
                matchToken = body.matches[0].matchToken;
                await session.send(header('ack', id));
            } else if (op === 'done' && id === query.queryId && matchToken && switchTo) {
                const requestId = nonce();
                await session.send(header('select', requestId), pack({ ...query, kind: 'select',
                    requestId, matchToken, origin: switchTo }));
                sent.push('select');
            } else await session.close();
        }
    });
    try { await expect(serveLookup(host)).rejects.toThrow('unavailable'); }
    finally { await session.close(); }
    expect(sent).toEqual(switchTo ? ['query', 'select'] : ['query']);
}

test('Sites rejects invalid, reserved and noncanonical origins independently on both endpoints', async () => {
    const setup = await fixture();
    for (const origin of invalid) {
        const before = setup.endpoints.length;
        await expect(withLookupClient({ ...setup.client, origin }, async () => true)).rejects.toThrow();
        expect(setup.endpoints).toHaveLength(before);
        await rejectedRequest(setup, origin);
    }
    expect(setup.calls.find).toEqual([]);
    expect(setup.calls.approve).toEqual([]);
    expect(setup.calls.reads).toBe(0);
});

test('a valid match token cannot authorize a sibling site or a different port on the same site', async () => {
    const setup = await fixture();
    for (const replacement of [sibling, site + ':8443']) await rejectedRequest(setup, site, replacement);
    expect(setup.calls.find).toEqual([site, site]);
    expect(setup.calls.approve).toEqual([]);
    expect(setup.calls.reads).toBe(0);
});

test('a changed client destination after listing cancels the selection before approval', async () => {
    const { host, client, calls } = await fixture();
    const options = { ...client };
    const [result] = await Promise.allSettled([withLookupClient(options, async session => {
        const [match] = await session.query(site);
        options.origin = sibling;
        return session.requestFill(match);
    }), serveLookup(host)]);
    expect(options.origin).toBe(sibling);
    expect(result.status).toBe('rejected');
    expect(calls.find).toEqual([site]);
    expect(calls.approve).toEqual([]);
    expect(calls.reads).toBe(0);
    expect(calls.delivered).toBe(0);
});

test.each([site, demo])('fixed admission %s remains usable and cannot expand to other sites', async origin => {
    const setup = await fixture(origin);
    const { host, client, calls, endpoints } = setup;
    await expect(withLookupClient({ ...client, origin: sibling }, async () => true)).rejects.toThrow();
    expect(endpoints).toHaveLength(0);
    await rejectedRequest(setup, sibling);
    const [rows] = await Promise.all([withLookupClient({ ...client, origin }, session => session.query(origin)),
        serveLookup(host)]);
    expect(rows).toHaveLength(1);
    expect(calls.find).toEqual([origin]);
    expect(calls.reads).toBe(0);
});

test('Sites cannot be used for legacy direct fill, even with a permissive host', async () => {
    const { host, client, endpoints } = await fixture();
    await expect(connectRoute(host.link, network)).rejects.toThrow();
    await expect(serveDirectFill({ ...host, signal: client.signal, current: () => true,
        allowOrigin: () => true, approve: async () => null })).rejects.toThrow();
    for (const origin of [site, browserScope]) {
        await expect(requestDirectFill(client, client.profile, origin, AbortSignal.timeout(500),
            host.identity.publicKey)).rejects.toThrow();
    }
    expect(endpoints).toHaveLength(0);
});
