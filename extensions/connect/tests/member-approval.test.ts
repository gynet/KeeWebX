import { expect, mock, spyOn, test } from 'bun:test';
import { Credentials, Kdbx, ProtectedValue } from 'kdbxweb';
import * as sdk from '@keewebx/connect-sdk/mesh/provider';
import { serveUnlockedMember, type MemberVaultHost } from '../app/mesh/member';

// Replace just the signed transport for these local vault policy tests.
type Approve = Parameters<typeof sdk.serveMemberFill>[3];
const origin = 'https://login.example.test:8443';
const id = (digit: string) => digit.repeat(64);
const key = (digit: string) => '04' + digit.repeat(128);

function setup() {
    const db = Kdbx.create(new Credentials(ProtectedValue.fromString('fixture')), 'Demo');
    const entry = db.createEntry(db.getDefaultGroup());
    const password = ProtectedValue.fromString('fixture-login');
    const reads = spyOn(password, 'getBinary');
    entry.fields.set('URL', origin + '/login');
    entry.fields.set('UserName', 'demo@example.test');
    entry.fields.set('Password', password);
    entry.fields.set('otp', ProtectedValue.fromString('never shared'));
    const lifetime = new AbortController();
    const mesh = new AbortController();
    const pins = { networkId: id('3'), vaultId: id('5'), ownerKey: key('6'), rosterSignature: 'b'.repeat(128) };
    const grant: sdk.FillGrant = {
        ...pins, id: id('1'), admission: id('2'), site: id('4'),
        memberKey: key('7'), nodeKey: key('8'), clientKey: key('9'), signature: 'c'.repeat(128),
        issued: Date.now() - 100, expires: Date.now() + 60_000
    };
    const client = { id: id('a'), origin, peerKey: grant.clientKey };
    const endpoint: sdk.MeshFillEndpoint = {
        identity: { publicKey: grant.memberKey, async sign() { throw Error('unexpected signing'); } },
        peerKey: grant.nodeKey, current: () => true, signal: lifetime.signal,
        route: { relays: [], stun: [], room: id('d'), secret: id('e') },
        transport: { open() { throw Error('unexpected transport'); } }
    };
    const state = { authorized: true, prompts: 0, checks: 0, db: db as Kdbx | undefined };
    const host: MemberVaultHost = {
        mesh: { status: 'ready', signal: mesh.signal },
        ...pins, database: () => state.db, authorized: () => state.authorized,
        vaultOwnerKey: key('a'),
        membership: {
            checkpoint: { ownerKey: key('a'), vaultId: pins.vaultId },
            guard: peer => () => { if (peer !== grant.memberKey) throw Error('No membership'); }
        },
        async verifyAccess(g) { expect(g).toEqual(grant); state.checks++; },
        async confirm(request, pin) {
            state.prompts++;
            expect(request).toEqual(client);
            expect(pin.account).toBe('demo@example.test');
            expect(Object.keys(pin).sort()).toEqual(['account', 'id', 'origin', 'revision']);
            return true;
        }
    };
    async function run(inspect: (approve: Approve, signal: AbortSignal) => Promise<void>) {
        const serve = spyOn(sdk, 'serveMemberFill').mockImplementation(async (active, bound, site, approve) => {
            expect(bound).toEqual(grant);
            expect(site).toBe(origin);
            expect(active.current()).toBe(true);
            await inspect(approve, active.signal!);
        });
        try { await serveUnlockedMember(endpoint, grant, origin, host); }
        finally { serve.mockRestore(); }
    }
    return { client, lifetime, mesh, grant, endpoint, host, state, entry, reads, run };
}

test('disabled Mesh refuses dispatch before opening the member database', async () => {
    const f = setup();
    const database = spyOn(f.host, 'database');
    f.mesh.abort();
    await expect(serveUnlockedMember(f.endpoint, f.grant, origin, f.host)).rejects.toThrow('Mesh unavailable');
    expect(database).not.toHaveBeenCalled();
    expect(f.state.prompts).toBe(0);
});

test('a live member approves the client once and reads only after both durable checks', async () => {
    const f = setup();
    let released!: AbortSignal;
    await f.run(async (approve, signal) => {
        released = signal;
        const result = await approve(f.client, signal);
        expect(f.state.prompts).toBe(1);
        expect(f.state.checks).toBe(2);
        expect(f.reads).not.toHaveBeenCalled();
        expect(result!.read()).toEqual({ username: 'demo@example.test', password: 'fixture-login' });
        expect(() => result!.read()).toThrow();
        expect(await approve(f.client, signal)).toBeNull();
        expect(f.reads).toHaveBeenCalledTimes(1);
    });
    expect(released.aborted).toBe(true);
});

test('the forwarding node and unrelated origins cannot prompt for a login', async () => {
    const f = setup();
    await f.run(async (approve, signal) => {
        for (const patch of [{ peerKey: f.grant.nodeKey }, { origin: 'https://login.example.test' },
            { peerKey: f.grant.ownerKey }, { origin: 'https://sub.login.example.test:8443' }]) {
            expect(await approve({ ...f.client, ...patch }, signal)).toBeNull();
        }
    });
    expect(f.state.prompts).toBe(0);
    expect(f.reads).not.toHaveBeenCalled();
});

for (const change of ['lock', 'revoke', 'replace database', 'edit entry', 'cancel', 'deny', 'disconnect']) {
    test(change + ' during consent prevents a password read', async () => {
        const f = setup();
        const request = new AbortController();
        f.host.confirm = async (_, __, signal) => {
            if (change === 'lock') f.state.db = undefined;
            if (change === 'revoke') f.state.authorized = false;
            if (change === 'replace database') f.state.db = setup().state.db;
            if (change === 'edit entry') f.entry.fields.set('Password', ProtectedValue.fromString('changed'));
            if (change === 'cancel') f.lifetime.abort();
            if (change === 'disconnect') request.abort();
            if (change === 'cancel' || change === 'disconnect') expect(signal.aborted).toBe(true);
            return change !== 'deny';
        };
        await f.run(async approve => { expect(await approve(f.client, request.signal)).toBeNull(); });
        expect(f.reads).not.toHaveBeenCalled();
    });
}

for (const step of [1, 2]) {
    test('persistent authorization failure on check ' + step + ' retires the channel', async () => {
        const f = setup();
        f.host.verifyAccess = async () => {
            if (++f.state.checks === step) throw Error('permission unavailable');
        };
        await f.run(async (approve, signal) => {
            expect(await approve(f.client, signal)).toBeNull();
            expect(signal.aborted).toBe(true);
        });
        expect(f.state.prompts).toBe(step - 1);
        expect(f.reads).not.toHaveBeenCalled();
    });
}

test('loss of access before dispatch cannot be undone by re-enabling access', async () => {
    for (const change of ['lock', 'revoke', 'transfer', 'roster', 'disable Mesh']) {
        const f = setup();
        await f.run(async (approve, signal) => {
            const result = await approve(f.client, signal);
            const db = f.state.db;
            if (change === 'lock') f.state.db = undefined;
            if (change === 'revoke') f.state.authorized = false;
            if (change === 'transfer') f.endpoint.current = () => false;
            if (change === 'disable Mesh') f.mesh.abort();
            if (change === 'roster') Object.assign(f.host, { rosterSignature: 'd'.repeat(128) });
            expect(result!.current()).toBe(false);
            f.state.db = db;
            f.state.authorized = true;
            f.endpoint.current = () => true;
            Object.assign(f.host, { rosterSignature: f.grant.rosterSignature });
            expect(result!.current()).toBe(false);
            expect(() => result!.read()).toThrow();
        });
        expect(f.reads).not.toHaveBeenCalled();
    }
});

test('check trusted Mesh pins, vault, lifetime and both peers before listening', async () => {
    for (const reason of ['no signal', 'aborted', 'expired', 'node', 'member', 'locked', 'revoked',
        'ownerKey', 'networkId', 'vaultId', 'rosterSignature', 'vaultOwnerKey', 'membership']) {
        const f = setup();
        if (reason === 'no signal') f.endpoint.signal = undefined;
        if (reason === 'aborted') f.lifetime.abort();
        if (reason === 'node') f.endpoint.peerKey = f.grant.clientKey;
        if (reason === 'member') f.endpoint.identity.publicKey = f.grant.ownerKey;
        if (reason === 'locked') f.state.db = undefined;
        if (reason === 'revoked') f.state.authorized = false;
        if (reason === 'expired') Object.assign(f.grant, { expires: Date.now() - 1 });
        if (reason in f.host) Object.assign(f.host, { [reason]: id('d') });
        const serve = mock(async () => {});
        await expect(f.run(serve)).rejects.toThrow();
        expect(serve).not.toHaveBeenCalled();
        expect(f.reads).not.toHaveBeenCalled();
    }
});

test('malformed grants cannot execute getters while binding the local member', async () => {
    const f = setup();
    const getter = mock(() => f.host.ownerKey);
    Object.defineProperty(f.grant, 'ownerKey', { get: getter });
    await expect(f.run(async () => {})).rejects.toThrow('Invalid member grant');
    expect(getter).not.toHaveBeenCalled();
    expect(f.reads).not.toHaveBeenCalled();
});
