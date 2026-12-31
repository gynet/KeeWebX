import { expect, spyOn, test } from 'bun:test';
import { Kdbx, ProtectedValue } from '../../core/db';
import { serveKdbxLookup } from '../../extensions/connect/app/mesh/kdbx-lookup';
import { lookupReferences, lookupVersion } from '../../extensions/keewebx-mesh/lookup-references';
import { ConnectDiscovery } from '../../shared/connect/src/mesh/discovery';
import { providerLink } from '../../shared/connect/src/mesh/pair';
import { wire } from '../../shared/connect/tests/pair-wire';
import { generateIdentity, hash, identity, nonce } from '../../shared/crypto/src';
import { lookupOperations } from './lookup-operations';
import { openDemoVault } from './vault';

const origin = 'https://login.keewebx.test:8443';
const username = 'demo@example.test';
const device = () => generateIdentity().then(identity);
const entries = (db: Kdbx) => [...db.getDefaultGroup().allEntries()];
const login = (db: Kdbx) => entries(db).find(entry => entry.fields.get('UserName') === username)!;

// Each member independently opens a saved KDBX. All edits start from the same encrypted ancestor.
async function copies(issuer: string, changes: (string | null)[]) {
    const db = await openDemoVault(origin);
    const scope = { issuer, decision: nonce(), vaultId: nonce(), audience: nonce() };
    login(db).times.lastModTime = new Date('2035-01-01T00:00:00Z');
    const original = await db.save();
    async function open(bytes: ArrayBuffer, prior: string[]) {
        const head = await hash(bytes);
        return { db: await Kdbx.load(bytes.slice(0), db.credentials), scope: { ...scope, head }, prior };
    }
    const base = await open(original, []);
    const branches = await Promise.all(changes.map(async password => {
        const copy = await Kdbx.load(original.slice(0), db.credentials);
        const entry = login(copy);
        if (password === null) copy.move(entry, null);
        else {
            entry.pushHistory();
            entry.fields.set('Password', ProtectedValue.fromString(password));
            entry.times.lastModTime = new Date('2025-01-01T00:00:00Z');
        }
        const file = await open(await copy.save(), [base.scope.head]);
        expect(file.scope.head).not.toBe(base.scope.head);
        const id = login(base.db).uuid.id;
        if (password === null) expect(file.db.deletedObjects.map(item => item.uuid?.id)).toContain(id);
        else {
            expect(login(file.db).uuid.id).toBe(id);
            expect(login(file.db).lastModTime).toBeLessThan(login(base.db).lastModTime);
        }
        return file;
    }));
    return [base, ...branches];
}

async function fixture(...changes: (string | null)[]) {
    const [owner, keys] = await Promise.all([device(), generateIdentity()]);
    const link = { ownerKey: owner.publicKey, clientKey: (await identity(keys)).publicKey, origin,
        admission: nonce(), networkId: nonce(), secret: nonce() };
    const files = await copies(owner.publicKey, changes);
    const peers = await Promise.all(files.map(async file => ({
        file, peer: await device(), grant: new AbortController(), withdrawn: Promise.withResolvers<void>()
    })));
    const secrets = files.flatMap(file => entries(file.db)).flatMap(entry =>
        [...entry.fields.values()].filter((value): value is ProtectedValue => value instanceof ProtectedValue));
    const reads = secrets.map(value => spyOn(value, 'getBinary'));
    const opened = () => reads.flatMap((read, i) => read.mock.calls.map(() => secrets[i]));
    const approvals: unknown[] = [], delivered: unknown[] = [];
    const { transport, endpoints } = wire();
    const operations = lookupOperations(transport);
    const channel = { transport, network: { relays: [], stun: [] } };
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const first = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const review = { edit: false, missingHistory: false };
    const services = Promise.allSettled(peers.map(({ file, peer, grant }, index) =>
        serveKdbxLookup<typeof file>({
            ...channel,
            async lookup(admission, active) {
                if (admission !== link.admission) throw Error('Unknown admission');
                const live = AbortSignal.any([active, grant.signal]);
                return {
                    identity: peer, link: await providerLink(link, peer.publicKey), files: [file], signal: live,
                    current: () => !live.aborted,
                    async verify() { if (index) await release.promise; },
                    async references(source: typeof file, queryId: string, entryId: string) {
                        return lookupReferences(source.scope, queryId, entryId);
                    },
                    async version(source: typeof file, queryId: string) {
                        const history = index && review.missingHistory
                            ? { ancestors: [], complete: false } : { ancestors: source.prior, complete: true };
                        return lookupVersion(source.scope, queryId, history);
                    }
                };
            }
        }, link.admission, signal, {
            name: source => source.db.meta.name!,
            async confirm(prompt) {
                approvals.push({ provider: peer.publicKey, prompt, reads: opened().length });
                if (review.edit) login(file.db).times.update();
                return true;
            }
        })));
    // Only cached members answer. No Owner directory or lookup service is running.
    const providers = peers.map(p => p.peer.publicKey);
    const discovery = new ConnectDiscovery({
        ...channel, profile: { keys, link }, origin, signal, providers, timeoutMs: 1000, current: () => !signal.aborted,
        async deliver(fields) { delivered.push(fields); },
        onChange({ sources }) {
            if (sources.some(s => s.provider.id === providers[0] && s.status === 'ready')) first.resolve();
            for (const p of peers) {
                if (sources.some(s => s.provider.id === p.peer.publicKey && s.status === 'unavailable')) p.withdrawn.resolve();
            }
        }
    });
    const scan = discovery.refresh();
    await Promise.race([first.promise, scan]);
    function finish() { release.resolve(); return scan; }
    async function disconnect(index: number) {
        peers[index].grant.abort();
        await peers[index].withdrawn.promise;
    }
    function expectResult(index?: number, password?: string) {
        expect(operations.filter(op => op === 'query')).toHaveLength(peers.length);
        expect(operations.filter(op => op === 'select')).toHaveLength(index === undefined ? 0 : 1);
        const prompt = { clientKey: link.clientKey, origin, username, title: 'Demo login', vaultName: 'Connect lab' };
        expect(approvals).toEqual(index === undefined ? [] : [{ provider: providers[index], prompt, reads: 0 }]);
        expect(opened()).toHaveLength(password ? 1 : 0);
        if (password && index !== undefined) expect(login(files[index].db).fields.get('Password')).toBe(opened()[0]);
        expect(delivered).toEqual(password ? [{ username, password }] : []);
    }
    async function close() {
        release.resolve();
        discovery.close();
        lifetime.abort();
        await services;
        for (const read of reads) read.mockRestore();
        expect(endpoints.every(port => port.closed)).toBe(true);
    }
    return { discovery, providers, review, finish, disconnect, expectResult, close };
}

test('a late descendant supersedes the first reply despite an earlier KDBX timestamp', async () => {
    const f = await fixture('new-password');
    const { discovery } = f;
    try {
        const [partial] = discovery.snapshot.accounts;
        expect(partial.status).toBe('checking');
        const [old] = partial.sources;
        expect(old.provider.id).toBe(f.providers[0]);
        await expect(discovery.requestFill(old)).rejects.toThrow('busy');
        await f.finish();
        const { accounts } = discovery.snapshot;
        expect(accounts.map(a => a.status)).toEqual(['current']);
        const [current] = accounts[0].sources;
        expect(current.provider.id).toBe(f.providers[1]);
        expect(current.entryRef).toBe(old.entryRef);
        expect(current.versionRef).not.toBe(old.versionRef);
        await expect(discovery.requestFill(old)).rejects.toThrow('stale');
        f.expectResult();
        expect(await discovery.requestFill(current)).toBe('filled');
        f.expectResult(1, 'new-password');
    } finally { await f.close(); }
});

for (const change of ['new-password', null]) {
    const action = change === null ? 'permanent deletion' : 'password change';
    test('disconnect after a ' + action + ' cannot restore the older login', async () => {
        const f = await fixture(change);
        const { discovery } = f;
        try {
            const [old] = discovery.snapshot.accounts[0].sources;
            await f.finish();
            const newer = discovery.snapshot.sources.find(s => s.provider.id === f.providers[1])!;
            expect(newer.status).toBe('ready');
            expect(newer.matches).toHaveLength(change === null ? 0 : 1);
            expect(discovery.snapshot.accounts.flatMap(a => a.sources)).toEqual([...newer.matches]);
            await expect(discovery.requestFill(old)).rejects.toThrow('stale');
            await f.disconnect(1);
            const remaining = discovery.snapshot.sources.find(s => s.provider.id === f.providers[0])!;
            expect(remaining.status).toBe('ready');
            expect(remaining.matches[0]).toBe(old);
            expect(discovery.snapshot.accounts).toEqual([]);
            await expect(discovery.requestFill(old)).rejects.toThrow('stale');
            f.expectResult();
        } finally { await f.close(); }
    });
}

test('concurrent edits require review of the selected branch and open only its password', async () => {
    const f = await fixture('first-branch', 'second-branch');
    const { discovery } = f;
    try {
        const [old] = discovery.snapshot.accounts[0].sources;
        await f.finish();
        const { accounts } = discovery.snapshot;
        expect(accounts.map(a => a.status)).toEqual(['conflict', 'conflict']);
        expect(accounts.map(a => a.entryRef)).toEqual([old.entryRef, old.entryRef]);
        expect(accounts[0].versionRef).not.toBe(accounts[1].versionRef);
        expect(accounts.flatMap(a => a.sources.map(row => row.provider.id)).sort()).toEqual(f.providers.slice(1).sort());
        const chosen = accounts.find(a => a.sources[0].provider.id === f.providers[2])!;
        const [row] = chosen.sources;
        await expect(discovery.requestFill(old)).rejects.toThrow('stale');
        await expect(discovery.requestFill(row)).rejects.toThrow('review');
        await expect(discovery.requestFill(row, accounts.find(a => a !== chosen)!)).rejects.toThrow('review');
        f.expectResult();
        expect(await discovery.requestFill(row, chosen)).toBe('filled');
        f.expectResult(2, 'second-branch');
    } finally { await f.close(); }
});

test('missing history requires a fresh explicit choice even after the other peer disconnects', async () => {
    const f = await fixture('unproven-password');
    const { discovery } = f;
    try {
        f.review.missingHistory = true;
        await f.finish();
        const { accounts } = discovery.snapshot;
        expect(accounts.map(a => a.status)).toEqual(['unknown', 'unknown']);
        const chosen = accounts.find(a => a.sources[0].provider.id === f.providers[1])!;
        const [row] = chosen.sources;
        await expect(discovery.requestFill(row)).rejects.toThrow('review');
        await f.disconnect(0);
        await expect(discovery.requestFill(row, chosen)).rejects.toThrow('review');
        const [updated] = discovery.snapshot.accounts;
        expect(updated.status).toBe('unknown');
        f.expectResult();
        expect(await discovery.requestFill(row, updated)).toBe('filled');
        f.expectResult(1, 'unproven-password');
    } finally { await f.close(); }
});

test('changing the selected KDBX revision during approval denies the fill without fallback', async () => {
    const f = await fixture('new-password');
    try {
        await f.finish();
        const [current] = f.discovery.snapshot.accounts;
        expect(current.status).toBe('current');
        f.review.edit = true;
        expect(await f.discovery.requestFill(current.sources[0])).toBe('denied');
        f.expectResult(1);
    } finally { await f.close(); }
});
