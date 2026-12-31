import { expect, spyOn, test } from 'bun:test';
import { Kdbx, ProtectedValue } from '../../core/db';
import { serveKdbxLookup } from '../../extensions/connect/app/mesh/kdbx-lookup';
import { lookupReferences, lookupVersion } from '../../extensions/keewebx-mesh/lookup-references';
import type { ClientNetwork } from '../../shared/connect/src/mesh/client';
import { ConnectDiscovery } from '../../shared/connect/src/mesh/discovery';
import { receiveDirectDirectory, sendDirectDirectory } from '../../shared/connect/src/mesh/query-channel';
import { providerLink } from '../../shared/connect/src/mesh/pair';
import { wire } from '../../shared/connect/tests/pair-wire';
import { generateIdentity, hash, identity, nonce, type Identity } from '../../shared/crypto/src';
import { ConnectMembers, verifyConnectMember } from '../../shared/mesh/src/connect';
import { joinDeviceNetwork, readDeviceNetwork } from '../../shared/mesh/src/device-network';
import { loopback } from './loopback';
import { lookupOperations } from './lookup-operations';
import { openDemoVault } from './vault';

const origin = 'https://login.keewebx.test:8443';
const username = 'demo@example.test';
const device = () => generateIdentity().then(identity);

async function exercise(channel: ClientNetwork, scenario: 'withdraw' | 'deny' | 'approve') {
    const [owner, laptop, phone, keys, shared, other] = await Promise.all([
        device(), device(), device(), generateIdentity(), openDemoVault(origin), openDemoVault(origin)
    ]);
    const link = { ownerKey: owner.publicKey, clientKey: (await identity(keys)).publicKey, origin,
        admission: nonce(), networkId: nonce(), secret: nonce() };
    const extra = shared.createEntry(shared.getDefaultGroup());
    extra.fields.set('Title', 'Demo login');
    extra.fields.set('UserName', username);
    extra.fields.set('URL', origin);
    extra.fields.set('Password', ProtectedValue.fromString('second-login'));

    // Both devices decrypt the same saved bytes independently. The other vault has the same display name.
    const audience = nonce();
    async function save(source: Kdbx) {
        const bytes = await source.save();
        const scope = { decision: nonce(), issuer: owner.publicKey, vaultId: nonce(), audience, head: await hash(bytes) };
        return async () => ({ db: await Kdbx.load(bytes.slice(0), source.credentials), scope });
    }
    const [replica, independent] = await Promise.all([save(shared), save(other)]);
    const [first, second, separate] = await Promise.all([replica(), replica(), independent()]);
    const entries = (file: typeof first) => [...file.db.getDefaultGroup().allEntries()];
    const target = entries(second).find(entry => entry.uuid.id === extra.uuid.id)!;
    const secret = target.fields.get('Password');
    if (!(secret instanceof ProtectedValue)) throw Error('Missing protected test password');
    const secrets = [first, second, separate].flatMap(entries).flatMap(entry =>
        [...entry.fields.values()].filter((value): value is ProtectedValue => value instanceof ProtectedValue));
    // Admit the restricted client and cache the signed directory once. From this point only
    // two normal members serve requests, with neither an online Owner nor a Headless service.
    const lifetime = new AbortController(), grant = new AbortController();
    const { signal } = lifetime;
    const network = joinDeviceNetwork(readDeviceNetwork(undefined), link.networkId, link.ownerKey, 'owner');
    const keysToCache = [laptop.publicKey, phone.publicKey];
    const members = new ConnectMembers(owner, () => ({ network, devices: keysToCache.map(key => ({ key })) }));
    const { member } = await members.admit(link, signal);
    const [providers] = await Promise.all([
        receiveDirectDirectory(channel, { keys, link }, signal),
        sendDirectDirectory(channel, owner, link, keysToCache, signal)
    ]);
    expect(providers).toEqual(keysToCache);

    const operations = lookupOperations(channel.transport);
    const reads = secrets.map(value => spyOn(value, 'getBinary'));
    const opened = () => reads.flatMap((read, i) => read.mock.calls.map(() => secrets[i]));
    const count = (op: string) => operations.filter(value => value === op).length;
    const approvals: string[] = [], delivered: unknown[] = [];
    let targetRef: string | undefined;
    function serve(peer: Identity, files: (typeof first)[], lease: AbortSignal) {
        return serveKdbxLookup<typeof first>({
            ...channel,
            async lookup(admission, active) {
                if (admission !== link.admission) throw Error('Unknown admission');
                await verifyConnectMember(member, link);
                const live = AbortSignal.any([active, lease]);
                return { identity: peer, link: await providerLink(link, peer.publicKey), files, signal: live,
                    current: () => !live.aborted, async verify() { live.throwIfAborted(); },
                    async version(file: typeof first, queryId: string) {
                        return lookupVersion(file.scope, queryId, { ancestors: [], complete: false });
                    },
                    async references(file: typeof first, queryId: string, entryId: string) {
                        const refs = await lookupReferences(file.scope, queryId, entryId);
                        if (file === second && entryId === extra.uuid.id) targetRef = refs.entryRef;
                        return refs;
                    }
                };
            }
        }, link.admission, signal, {
            name: file => file.db.meta.name!,
            async confirm() { approvals.push(peer.publicKey); return scenario !== 'deny'; }
        });
    }

    const withdrawn = Promise.withResolvers<void>();
    const discovery = new ConnectDiscovery({
        ...channel, profile: { keys, link }, origin, signal, providers, timeoutMs: scenario === 'approve' ? 15_000 : 2000,
        current: () => !signal.aborted,
        async deliver(fields) { delivered.push(fields); },
        onChange({ sources }) {
            if (sources.some(s => s.provider.id === laptop.publicKey && s.status === 'unavailable')) withdrawn.resolve();
        }
    });
    const services = Promise.allSettled([serve(laptop, [first, separate], grant.signal), serve(phone, [second], signal)]);
    try {
        await discovery.refresh();
        const { accounts, sources } = discovery.snapshot;
        expect(count('query')).toBe(2);
        expect(count('select')).toBe(0);
        expect(opened()).toEqual([]);
        expect(approvals).toEqual([]);
        expect(delivered).toEqual([]);
        const metadata = JSON.stringify(discovery.snapshot);
        for (const forbidden of ['second-login', 'demo-only-123', 'provider-only-demo-field',
            'decoy@example.test', 'unrelated-demo-password', extra.uuid.id, first.scope.vaultId, link.secret]) {
            expect(metadata).not.toContain(forbidden);
        }
        expect(sources.map(s => s.status)).toEqual(['ready', 'ready']);
        expect(sources.flatMap(s => s.matches)).toHaveLength(5);
        expect(accounts).toHaveLength(3);
        expect(new Set(accounts.map(a => a.vaultRef)).size).toBe(2);
        expect(new Set(accounts.map(a => a.entryRef)).size).toBe(3);
        expect(accounts.map(a => a.sources.length).sort()).toEqual([1, 2, 2]);
        for (const account of accounts) {
            expect([account.title, account.username, account.vaultName]).toEqual(['Demo login', username, 'Connect lab']);
            const expected = account.sources.length === 2 ? [...providers].sort() : [laptop.publicKey];
            expect(account.sources.map(row => row.provider.id).sort()).toEqual(expected);
            for (const row of account.sources) {
                expect([row.vaultRef, row.entryRef, row.versionRef]).toEqual([account.vaultRef, account.entryRef, account.versionRef]);
                expect(sources.some(s => s.matches.includes(row))).toBe(true);
            }
        }
        const chosen = accounts.find(a => a.entryRef === targetRef)!;
        const stale = chosen.sources.find(row => row.provider.id === laptop.publicKey)!;
        const kept = chosen.sources.find(row => row.provider.id === phone.publicKey)!;
        if (scenario === 'withdraw') {
            grant.abort();
            await withdrawn.promise;
            await expect(discovery.requestFill(stale)).rejects.toThrow('stale');
            const remaining = discovery.snapshot.accounts;
            expect(remaining).toHaveLength(2);
            expect(remaining.flatMap(a => a.sources.map(row => row.provider.id))).toEqual([phone.publicKey, phone.publicKey]);
            expect(remaining.find(a => a.entryRef === targetRef)!.sources[0]).toBe(kept);
            expect(opened()).toEqual([]);
            expect(approvals).toEqual([]);
            expect(delivered).toEqual([]);
        }
        const result = scenario === 'withdraw'
            ? await discovery.requestFill(kept)
            : await discovery.requestAccount(chosen, kept);
        expect(result).toBe(scenario === 'deny' ? 'denied' : 'filled');
        expect(discovery.snapshot.accounts).toEqual([]);
        await expect(discovery.requestAccount(chosen, stale)).rejects.toThrow('stale');
        expect(count('query')).toBe(2);
        expect(count('select')).toBe(1);
        expect(approvals).toEqual([phone.publicKey]);
        if (scenario === 'deny') {
            expect(opened()).toEqual([]);
            expect(delivered).toEqual([]);
        } else {
            expect(opened()).toHaveLength(1);
            expect(opened()[0]).toBe(secret);
            expect(delivered).toEqual([{ username, password: 'second-login' }]);
        }
    } finally {
        discovery.close();
        lifetime.abort();
        await services;
        for (const read of reads) read.mockRestore();
        members.close();
    }
}

async function simulated(scenario: 'withdraw' | 'deny') {
    const { transport, endpoints } = wire();
    await exercise({ transport, network: { relays: [], stun: [] } }, scenario);
    expect(endpoints.every(port => port.closed)).toBe(true);
}

test('signed discovery groups replicas, keeps identical labels separate and fills from one surviving device',
    () => simulated('withdraw'), 15_000);

test('denying a selected account never tries a second vault or another replica', () => simulated('deny'), 15_000);

test('native WebRTC with Owner and Headless offline queries two members across two vaults and fills once', async () => {
    const channel = await loopback();
    try { await exercise(channel, 'approve'); }
    finally { await channel.close(); }
}, 60_000);
