import { expect, spyOn, test } from 'bun:test';
import { Kdbx, ProtectedValue } from '../../core/db';
import { serveKdbxLookup } from '../../extensions/connect/app/mesh/kdbx-lookup';
import { lookupReferences, lookupVersion } from '../../extensions/keewebx-mesh/lookup-references';
import { ConnectDiscovery } from '../../shared/connect/src/mesh/discovery';
import { queryProtocol } from '../../shared/connect/src/mesh/lookup-client';
import { providerLink } from '../../shared/connect/src/mesh/pair';
import { sendDirectDirectory } from '../../shared/connect/src/mesh/query-channel';
import { wire } from '../../shared/connect/tests/pair-wire';
import { generateIdentity, hash, identity, nonce } from '../../shared/crypto/src';
import { openDemoVault } from './vault';

const origin = 'https://login.keewebx.test:8443';
const username = 'demo@example.test';
const device = () => generateIdentity().then(identity);
type Decision = 'approve' | 'deny' | 'revoke' | 'disconnect' | 'timeout';

async function fixture(decision: Decision = 'approve', missingPeer = false) {
    const [owner, keys, peers, vault] = await Promise.all([
        device(), generateIdentity(), Promise.all([device(), device()]), openDemoVault(origin)
    ]);
    const link = { ownerKey: owner.publicKey, clientKey: (await identity(keys)).publicKey, origin,
        admission: nonce(), networkId: nonce(), secret: nonce() };
    const extra = vault.createEntry(vault.getDefaultGroup());
    extra.fields.set('Title', 'Other login');
    extra.fields.set('URL', origin);
    extra.fields.set('UserName', username);
    extra.fields.set('Password', ProtectedValue.fromString('other-password'));
    const bytes = await vault.save();
    const scope = { issuer: owner.publicKey, vaultId: nonce(), decision: nonce(), audience: nonce(), head: await hash(bytes) };
    // Put the relay first in both the directory and stable key order.
    peers.sort((a, b) => a.publicKey < b.publicKey ? -1 : 1);
    const providers = peers.map(peer => peer.publicKey);
    const [relay, direct] = providers;
    if (missingPeer) providers.push((await device()).publicKey);
    const copies = await Promise.all(peers.map(async peer => ({
        peer, db: await Kdbx.load(bytes.slice(0), vault.credentials), grant: new AbortController()
    })));
    const secrets = copies.flatMap(({ db }) => [...db.getDefaultGroup().allEntries()]).flatMap(entry =>
        [...entry.fields.values()].filter((v): v is ProtectedValue => v instanceof ProtectedValue));
    const reads = secrets.map(value => spyOn(value, 'getBinary'));
    const opened = () => reads.flatMap((read, i) => read.mock.calls.map(() => secrets[i]));
    const prompts: string[] = [], delivered: unknown[] = [], operations: string[] = [];
    const { transport, endpoints } = wire();
    const channel = { network: { relays: [], stun: [] }, transport };
    const open = transport.open;
    let disconnect: () => void;
    transport.open = (route, events, mode) => {
        const port = open(route, events, mode);
        const send = port.send;
        port.send = (frame, body, authorize) => {
            if (frame[0] === 'data' && frame[3] === queryProtocol && ['query', 'select'].includes(frame[4])) {
                operations.push(frame[4]);
                if (frame[4] === 'select') disconnect = () => {
                    events.closed(Error('Connection lost'));
                };
            }
            return send(frame, body, authorize);
        };
        return port;
    };

    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]);
    const withdrawn = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => withdrawn.resolve(), { once: true });
    const services = Promise.allSettled(copies.map(({ peer, db, grant }) =>
        serveKdbxLookup<{ db: Kdbx }>({
            ...channel,
            async lookup(admission, active) {
                if (admission !== link.admission) throw Error('Unknown admission');
                const live = AbortSignal.any([active, grant.signal]);
                return {
                    identity: peer, link: await providerLink(link, peer.publicKey), files: [{ db }], signal: live,
                    current: () => !live.aborted, async verify() {},
                    version: (_file: { db: Kdbx }, queryId: string) =>
                        lookupVersion(scope, queryId, { ancestors: [], complete: true }),
                    references: (_file: { db: Kdbx }, queryId: string, entryId: string) =>
                        lookupReferences(scope, queryId, entryId)
                };
            }
        }, link.admission, signal, {
            name: file => file.db.meta.name!,
            async confirm(_review, active) {
                prompts.push(peer.publicKey);
                // The alternate would approve immediately if an implicit retry reached it.
                if (peer.publicKey === relay) return true;
                if (decision === 'revoke') grant.abort();
                if (decision === 'disconnect') disconnect();
                if (decision === 'timeout' || decision === 'disconnect') {
                    if (!active.aborted) await new Promise<void>(resolve =>
                        active.addEventListener('abort', () => resolve(), { once: true }));
                }
                return decision !== 'deny';
            }
        })));
    const discovery = new ConnectDiscovery({
        ...channel, profile: { keys, link }, signal, origin, providers: [], timeoutMs: 1000,
        lifetimeMs: decision === 'timeout' ? 1500 : 3000, current: () => !signal.aborted,
        presence: { connection: () => 'online', quality: key => key === direct ? 'direct' : 'relay' },
        async deliver(fields) { delivered.push(fields); },
        onChange({ sources }) {
            if (sources.some(s => s.provider.id === direct && s.status === 'unavailable')) withdrawn.resolve();
        }
    });
    const account = () => discovery.snapshot.accounts.find(a => a.title === 'Demo login')!;
    let ports = 0;
    async function scan() {
        await Promise.all([sendDirectDirectory(channel, owner, link, providers, signal), discovery.refresh()]);
        ports = endpoints.length;
        expect(discovery.snapshot.accounts).toHaveLength(2);
        const chosen = account();
        expect(chosen.sources.map(row => row.provider.id)).toEqual([direct, relay]);
        expect(chosen.status).toBe(missingPeer ? 'unknown' : 'current');
        const [preferred, alternate] = chosen.sources;
        expect(chosen.recommended).toBe(missingPeer ? undefined : preferred);
        return { chosen, alternate };
    }
    async function withdraw() {
        copies[1].grant.abort();
        await withdrawn.promise;
        signal.throwIfAborted();
        return account();
    }
    async function check(selected?: string, filled = false) {
        if (selected) await services;
        signal.throwIfAborted();
        expect(endpoints).toHaveLength(ports);
        expect(operations).toEqual(selected ? ['query', 'query', 'select'] : ['query', 'query']);
        expect(prompts).toEqual(selected ? [selected] : []);
        expect(opened()).toHaveLength(filled ? 1 : 0);
        if (filled) {
            const { db } = copies.find(c => c.peer.publicKey === selected)!;
            const login = [...db.getDefaultGroup().allEntries()].find(e => e.fields.get('Title') === 'Demo login')!;
            expect(login.fields.get('Password')).toBe(opened()[0]);
        }
        expect(delivered).toEqual(filled ? [{ username, password: 'demo-only-123' }] : []);
    }
    async function close() {
        discovery.close();
        stop.abort();
        await services;
        for (const read of reads) read.mockRestore();
        expect(endpoints.every(port => port.closed)).toBe(true);
    }
    return { discovery, scan, withdraw, check, close, direct, relay };
}

for (const override of [false, true]) {
    test('a current account fills once from the ' + (override ? 'explicit alternate' : 'recommended direct replica'), async () => {
        const f = await fixture();
        try {
            const { chosen, alternate } = await f.scan();
            const other = f.discovery.snapshot.accounts.find(a => a !== chosen)!;
            await expect(f.discovery.requestAccount(chosen, other.sources[0])).rejects.toThrow('stale');
            await f.check();
            expect(await f.discovery.requestAccount(chosen, override ? alternate : undefined)).toBe('filled');
            await f.check(override ? f.relay : f.direct, true);
        } finally { await f.close(); }
    });
}

test('withdrawal invalidates the previous account even for an unchanged alternate row', async () => {
    const f = await fixture();
    try {
        const { chosen, alternate } = await f.scan();
        const remaining = await f.withdraw();
        expect(remaining.recommended).toBe(alternate);
        await expect(f.discovery.requestAccount(chosen)).rejects.toThrow('stale');
        await expect(f.discovery.requestAccount(chosen, alternate)).rejects.toThrow('stale');
        await f.check();
        expect(await f.discovery.requestAccount(remaining)).toBe('filled');
        await f.check(f.relay, true);
    } finally { await f.close(); }
});

test('an unanswered device prevents a default route even with two matching live replicas', async () => {
    const f = await fixture('approve', true);
    try {
        const { chosen, alternate } = await f.scan();
        expect(f.discovery.snapshot.sources.some(s => s.status === 'timeout')).toBe(true);
        await expect(f.discovery.requestAccount(chosen)).rejects.toThrow('review');
        await f.check();
        expect(await f.discovery.requestAccount(chosen, alternate)).toBe('filled');
        await f.check(f.relay, true);
    } finally { await f.close(); }
});

for (const decision of ['deny', 'revoke', 'disconnect', 'timeout'] as const) {
    test('the selected replica cannot trigger a retry or password read on ' + decision, async () => {
        const f = await fixture(decision);
        try {
            const { chosen, alternate } = await f.scan();
            const request = f.discovery.requestAccount(chosen);
            if (decision === 'deny') expect(await request).toBe('denied');
            else await expect(request).rejects.toThrow(/cancelled|unavailable/);
            expect(f.discovery.snapshot.accounts).toEqual([]);
            await expect(f.discovery.requestAccount(chosen, alternate)).rejects.toThrow('stale');
            await f.check(f.direct);
        } finally { await f.close(); }
    });
}
