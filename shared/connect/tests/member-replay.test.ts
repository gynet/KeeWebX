import { expect, mock, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { issueFillGrant } from '../src/mesh/delegation';
import { makeRequest, type LiveRequest } from '../src/mesh/live-box';
import { MemberReplayGuard, serveMemberFill } from '../src/mesh/member';
import { forwardRequest } from '../src/mesh/query-channel';
import { wire } from './pair-wire';

const origin = 'https://login.example.test';
const device = () => generateIdentity().then(identity);
const login = { username: 'synthetic', password: 'fixture-only' };
type Approve = Parameters<typeof serveMemberFill>[3];

async function setup() {
    const [owner, member, client, node] = await Promise.all([device(), device(), device(), device()]);
    const link = {
        networkId: nonce(), admission: nonce(), ownerKey: owner.publicKey, clientKey: client.publicKey,
        origin, secret: nonce()
    };
    const target = {
        nodeKey: node.publicKey, memberKey: member.publicKey, vaultId: nonce(), rosterSignature: nonce() + nonce()
    };
    const trusted = { ...link, ...target };
    const grant = await issueFillGrant(owner, link, target, 120_000);
    const pending = await makeRequest(grant, client, origin);
    const read = mock(() => login);
    const approve = mock(async () => ({ current: () => true, read }));
    // A compromised node can open another authenticated channel with fresh proofs.
    // Exercise the real wire protocol, signatures and reply encryption on each attempt.
    async function exchange(prompt: Approve = approve, request: LiveRequest = pending.request) {
        const { transport } = wire();
        const route = { room: nonce(), secret: nonce(), relays: [], stun: [] };
        const options = { transport, route, current: () => true, timeoutMs: 1500 };
        const [, reply] = await Promise.all([
            serveMemberFill({ ...options, identity: member, peerKey: node.publicKey },
                { ...grant }, origin, prompt, trusted),
            forwardRequest({ ...options, identity: node, peerKey: member.publicKey }, 'approve', request)
        ]);
        return reply;
    }
    return { exchange, read, approve, grant, pending, client, trusted };
}

test('the same signed request cannot open a second prompt, even while the first prompt is pending', async () => {
    const f = await setup();
    let release!: () => void;
    let prompted!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { prompted = resolve; });
    const first = f.exchange(async () => {
        prompted();
        await wait;
        return f.approve();
    });
    try {
        await started;
        await expect(f.exchange()).rejects.toThrow('Connect fill unavailable');
        expect(f.approve).not.toHaveBeenCalled();
        expect(f.read).not.toHaveBeenCalled();
        release();
        expect(await f.pending.open(await first)).toEqual(login);
        await expect(f.exchange()).rejects.toThrow('Connect fill unavailable');
        expect(f.approve).toHaveBeenCalledTimes(1);
        expect(f.read).toHaveBeenCalledTimes(1);
    } finally {
        release();
        f.pending.close();
    }
});

test('a denied grant also blocks a different client-signed request under the same grant', async () => {
    const f = await setup();
    const next = await makeRequest(f.grant, f.client, origin);
    try {
        expect(await f.pending.open(await f.exchange(async () => null))).toBeNull();
        await expect(f.exchange(f.approve, next.request)).rejects.toThrow('Connect fill unavailable');
        expect(f.approve).not.toHaveBeenCalled();
        expect(f.read).not.toHaveBeenCalled();
    } finally {
        f.pending.close();
        next.close();
    }
});

test('a forged request cannot consume an authentic single-use grant', async () => {
    const f = await setup();
    try {
        const forged = { ...f.pending.request, id: nonce() };
        await expect(f.exchange(f.approve, forged)).rejects.toThrow('Connect fill unavailable');
        expect(f.approve).not.toHaveBeenCalled();
        expect(await f.pending.open(await f.exchange())).toEqual(login);
        expect(f.read).toHaveBeenCalledTimes(1);
    } finally { f.pending.close(); }
});

test('loss of the trusted roster during approval prevents reading and cannot reset the attempt', async () => {
    const f = await setup();
    try {
        await expect(f.exchange(async () => {
            f.trusted.rosterSignature = nonce() + nonce();
            return f.approve();
        })).rejects.toThrow('Connect fill unavailable');
        f.trusted.rosterSignature = f.grant.rosterSignature;
        await expect(f.exchange()).rejects.toThrow('Connect fill unavailable');
        expect(f.approve).toHaveBeenCalledTimes(1);
        expect(f.read).not.toHaveBeenCalled();
    } finally { f.pending.close(); }
});

test('a full replay window rejects new attempts without evicting live records and survives clock rollback', async () => {
    const { grant, pending } = await setup();
    pending.close();
    const guard = new MemberReplayGuard();
    const early = { ...grant, expires: grant.issued + 1000 };
    const next = { ...grant, id: nonce() };
    guard.consume(early, grant.issued);
    for (let i = 1; i < 1024; ++i) guard.consume({ ...grant, id: nonce() }, grant.issued);
    expect(() => guard.consume(next, grant.issued)).toThrow();
    expect(() => guard.consume(early, grant.issued)).toThrow();
    guard.consume(next, early.expires);
    // Prune all remaining records so capacity cannot mask a rollback bug.
    guard.consume({ ...next, issued: grant.expires, expires: grant.expires + 1000 }, grant.expires);
    expect(() => guard.consume(early, grant.issued)).toThrow();
});
