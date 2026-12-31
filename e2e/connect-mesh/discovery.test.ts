import { expect, spyOn, test } from 'bun:test';
import { ProtectedValue, type Kdbx } from '../../core/db';
import { serveKdbxLookup } from '../../extensions/connect/app/mesh/kdbx-lookup';
import { ConnectDiscovery } from '../../shared/connect/src/mesh/discovery';
import { queryProtocol } from '../../shared/connect/src/mesh/lookup-client';
import { providerLink } from '../../shared/connect/src/mesh/pair';
import { receiveDirectDirectory, sendDirectDirectory } from '../../shared/connect/src/mesh/query-channel';
import { wire } from '../../shared/connect/tests/pair-wire';
import { generateIdentity, identity, nonce, type Identity } from '../../shared/crypto/src';
import { editDemoVault, openDemoVault } from './vault';

const origin = 'https://login.keewebx.test:8443';
const network = { relays: [], stun: [] };
const device = () => generateIdentity().then(identity);

async function fixture() {
    const [owner, laptop, phone, keys, personal, work] = await Promise.all([
        device(), device(), device(), generateIdentity(), openDemoVault(origin), openDemoVault(origin)
    ]);
    const link = { ownerKey: owner.publicKey, clientKey: (await identity(keys)).publicKey, origin,
        admission: nonce(), networkId: nonce(), secret: nonce() };
    const { transport, endpoints } = wire();
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const profile = { keys, link };
    const channel = { network, transport };
    const sendDirectory = (peers: Identity[]) =>
        sendDirectDirectory(channel, owner, link, peers.map(peer => peer.publicKey), signal);

    // Keep identical account labels on different devices, with distinct protected passwords.
    editDemoVault(work);
    const entries = (db: Kdbx) => [...db.getDefaultGroup().allEntries()];
    const chosen = entries(work).find(entry => entry.fields.get('Title') === 'Demo login')!;
    const secrets = [personal, work].flatMap(entries).flatMap(entry =>
        [...entry.fields.values()].filter((value): value is ProtectedValue => value instanceof ProtectedValue));
    const reads = secrets.map(value => spyOn(value, 'getBinary'));
    const opened = () => reads.flatMap((read, i) => read.mock.calls.map(() => secrets[i]));
    const approvals: string[] = [], delivered: unknown[] = [];
    const operations: string[] = [];
    // wire().sent records the lookup protocol name. Inspect the operation in its signed header.
    const open = transport.open;
    transport.open = (...args) => {
        const port = open(...args);
        const send = port.send;
        port.send = (frame, bytes, authorize) => {
            if (frame[0] === 'data' && frame[3] === queryProtocol) operations.push(frame[4]);
            return send(frame, bytes, authorize);
        };
        return port;
    };

    const services: Promise<unknown>[] = [];
    function serve(peer: Identity, db: Kdbx, gate = Promise.resolve()) {
        const grant = new AbortController();
        const host = {
            ...channel,
            async lookup(admission: string, active: AbortSignal) {
                if (admission !== link.admission) throw Error('Unknown admission');
                const live = AbortSignal.any([active, grant.signal]);
                return { identity: peer, link: await providerLink(link, peer.publicKey), files: [{ db }],
                    signal: live, current: () => !live.aborted, verify: () => gate };
            }
        };
        const serving = serveKdbxLookup(host, link.admission, signal, {
            name: file => file.db.meta.name!,
            async confirm() { approvals.push(peer.publicKey); return true; }
        });
        // A revoked lease intentionally rejects its serving session.
        services.push(Promise.allSettled([serving]));
        return grant;
    }

    const browser = {
        ...channel, profile, signal, origin, timeoutMs: 1000, current: () => !signal.aborted,
        async deliver(fields: unknown) { delivered.push(fields); }
    };
    function expectMetadataOnly() {
        expect(operations.filter(op => op === 'query')).toHaveLength(2);
        expect(operations).not.toContain('select');
        expect(approvals).toEqual([]);
        expect(opened()).toEqual([]);
        expect(delivered).toEqual([]);
    }
    async function close(discovery: ConnectDiscovery) {
        discovery.close();
        lifetime.abort();
        await Promise.all(services);
        for (const read of reads) read.mockRestore();
        expect(endpoints.every(port => port.closed)).toBe(true);
    }
    return { owner, laptop, phone, personal, work, browser, serve, close, sendDirectory, expectMetadataOnly,
        operations, approvals, opened, delivered, password: chosen.fields.get('Password') as ProtectedValue };
}

test('a signed directory yields partial matches and revoking one lease removes only its rows', async () => {
    const f = await fixture();
    const { owner, phone } = f;
    const slow = Promise.withResolvers<void>();
    const revoked = Promise.withResolvers<void>();
    let partial = false;
    const discovery = new ConnectDiscovery({
        ...f.browser, providers: [],
        onChange({ sources }) {
            const first = sources.find(source => source.provider.id === owner.publicKey);
            const second = sources.find(source => source.provider.id === phone.publicKey);
            if (first?.status === 'pending' && second?.status === 'ready' && second.matches.length === 1) {
                partial = true;
                slow.resolve();
            }
            if (first?.status === 'unavailable') revoked.resolve();
        }
    });
    try {
        const grant = f.serve(owner, f.personal, slow.promise);
        f.serve(phone, f.work);
        await Promise.all([f.sendDirectory([owner, phone]), discovery.refresh()]);
        expect(partial).toBe(true);
        const source = (peer: Identity) => discovery.snapshot.sources.find(s => s.provider.id === peer.publicKey)!;
        expect(source(owner).matches).toHaveLength(1);
        const [stale] = source(owner).matches;
        const [kept] = source(phone).matches;
        expect(kept.provider.id).toBe(phone.publicKey);
        f.expectMetadataOnly();

        grant.abort();
        await revoked.promise;
        expect(source(owner).matches).toEqual([]);
        await expect(discovery.requestFill(stale)).rejects.toThrow('stale');
        expect(source(phone).status).toBe('ready');
        expect(source(phone).matches[0]).toBe(kept);
        f.expectMetadataOnly();
    } finally {
        slow.resolve();
        await f.close(discovery);
    }
});

test('with Owner and Headless offline, cached member keys support lookup and one explicit fill', async () => {
    const f = await fixture();
    const { owner, laptop, phone, browser } = f;
    // Authenticate the cache while the Owner is still reachable. Only members listen during refresh.
    const [providers] = await Promise.all([
        receiveDirectDirectory(browser, browser.profile, browser.signal), f.sendDirectory([owner, laptop, phone])
    ]);
    let earlyMatches = false;
    const discovery = new ConnectDiscovery({
        ...browser, providers,
        onChange({ sources }) {
            if (sources.some(s => s.provider.id === owner.publicKey && s.status === 'pending') &&
                sources.filter(s => s.matches.length).length === 2) earlyMatches = true;
        }
    });
    try {
        f.serve(laptop, f.personal);
        f.serve(phone, f.work);
        await discovery.refresh();
        expect(earlyMatches).toBe(true);
        const { sources } = discovery.snapshot;
        expect(sources.find(s => s.provider.id === owner.publicKey)?.status).toBe('timeout');
        const rows = sources.flatMap(s => s.matches);
        expect(rows.map(row => row.provider.id).sort()).toEqual([laptop.publicKey, phone.publicKey].sort());
        expect(rows.map(row => row.username)).toEqual(['demo@example.test', 'demo@example.test']);
        f.expectMetadataOnly();

        const selected = rows.find(row => row.provider.id === phone.publicKey)!;
        const account = discovery.snapshot.accounts.find(a => a.sources.includes(selected))!;
        expect(account.status).toBe('unknown');
        await expect(discovery.requestFill(selected)).rejects.toThrow('review');
        expect(await discovery.requestFill(selected, account)).toBe('filled');
        expect(f.operations.filter(op => op === 'select')).toHaveLength(1);
        expect(f.approvals).toEqual([phone.publicKey]);
        expect(f.opened()).toEqual([f.password]);
        expect(f.delivered).toEqual([{ username: 'demo@example.test', password: 'changed-demo-password' }]);
    } finally { await f.close(discovery); }
});
