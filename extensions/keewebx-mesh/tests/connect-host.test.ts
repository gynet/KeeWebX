import { expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { Credentials, Kdbx } from 'kdbxweb';
import { encode, generateIdentity, identity, nonce } from '@keewebx/crypto';
import { issueDeviceRoster, vaultMembership } from '@keewebx/mesh';
import { ConnectMembers } from '@keewebx/mesh/connect';
import { offerId, ownerTag } from '@keewebx/sync/catalog';
import { pairConnect } from '../../../shared/connect/src/mesh/pair';
import { approvalRoute, controlRoute, deliverGrant, issueFillGrant,
    receiveMemberGrant, sendControl, serveMemberFill } from '../../../shared/connect/src/mesh/provider';
import { requestMemberFill } from '../../../shared/connect/src/mesh/client';
import { ConnectQueryService } from '../../../companions/headless/src/connect-query';
import { makeReply, makeRequest } from '../../../shared/connect/src/mesh/live-box';
import { wire } from '../../../shared/connect/tests/pair-wire';
import { modelFixture } from './vault-fixture';
import { transactionFixture } from './transaction-fixture';
import { deviceKey, vaultStateKey } from '../records';
import { membershipRecords } from '../membership/records';
import type { Device, VaultState } from '../store';

const browser = Object.assign(new EventTarget(), { isSecureContext: true, RTCPeerConnection: class {} });
Object.assign(browser, { top: browser });
Object.assign(globalThis, { window: browser, document: new EventTarget() });
const access = { state: 'open', epoch: 1, isCurrent: (epoch: number) => epoch === access.epoch };
mock.module('comp/app/session-access', () => ({ getSessionAccess: () => access }));
mock.module('app/pending-drafts', () => ({ blocksVaultReplacement: () => false }));
const config = { network: { relays: ['wss://test.invalid'], stun: [] } };
let bus = wire();
mock.module('../runtime', () => ({
    runtime: ({ lease }: { lease: AbortController }) => ({
        transport: bus.transport, config, dependency: { read: () => ({ signal: lease.signal }) }
    })
}));
const cache = transactionFixture();
const { scope } = await import('../enrollment');
const { grantSecret } = await import('../store');
const { openConnect, listConnectVaults } = await import('../connect-host');
const origin = 'https://login.keewebx.test';
const rosterKey = ['device-sync-roster', 1];

async function scenario() {
    bus = wire();
    const [ownerKeys, memberKeys, nodeKeys] = await Promise.all([generateIdentity(), generateIdentity(), generateIdentity()]);
    const [owner, member, node] = await Promise.all([identity(ownerKeys), identity(memberKeys), identity(nodeKeys)]);
    const ownerKey = owner.publicKey, memberKey = member.publicKey, nodeKey = node.publicKey;
    const networkId = nonce();
    const common = { networkId, ownerKey, roster: true as const };
    const phone = { ...common, name: 'Phone', key: memberKey, kind: 'mobile' as const, admission: nonce(), secret: nonce() };
    const laptop = { ...common, name: 'Laptop', key: ownerKey, kind: 'desktop' as const, secret: phone.secret };
    const headless = { ...common, name: 'Backup', key: nodeKey, kind: 'headless' as const, admission: nonce(), secret: nonce() };
    const roster = await issueDeviceRoster(owner, networkId, 2, [phone, headless].map(({ key, name, admission, kind }) =>
        ({ key, name, admission, kind })));
    const memberNode = nonce();
    const db = Kdbx.create(new Credentials(null), 'Example');
    const id = await offerId(laptop, db.getDefaultGroup().uuid.id);
    const source = { id, owner: await ownerTag(laptop, id) };
    async function install(role: 'owner' | 'member', peer: Device, keys: CryptoKeyPair) {
        const { model, file, info } = modelFixture(role);
        const events = new EventEmitter();
        Object.assign(file, { db, on: events.on.bind(events), off: events.off.bind(events) });
        const lease = new AbortController();
        Object.assign(model, { lease });
        const storage = transactionFixture();
        const vaultId = await scope(file);
        const issuer = role === 'owner';
        if (!issuer) Object.assign(info, { shareSource: source });
        const record: VaultState = {
            peers: [{ ...peer, scope: vaultId, secret: await grantSecret(vaultId, peer.secret),
                grantId: nonce(), ...(!issuer && { source }) }],
            ...(issuer && { copyGrants: [{ id, key: memberKey, sync: true }] })
        };
        storage.seed(file.id, new Uint8Array([1]).buffer);
        storage.seed(deviceKey(), keys);
        storage.seed(['device-sync-membership', 1], { phase: 'joined', networkId, role, ownerKey, revision: 2 });
        storage.seed(['device-sync-devices', 1], [peer, { ...headless, secret: issuer ? headless.secret : memberNode }]);
        storage.seed(rosterKey, { roster });
        storage.seed(vaultStateKey(file.id), record);
        const open = async () => {
            const { Storage } = await import('storage');
            Object.assign(Storage.cache.io!, { db: storage.db });
            return openConnect(model, file, lease.signal);
        };
        return { storage, model, info, file, events, lease, open, record, vaultId };
    }
    const a = await install('owner', phone, ownerKeys);
    const b = await install('member', laptop, memberKeys);
    const close = () => { a.lease.abort(); b.lease.abort(); cache.reset(); };
    const target = { memberKey, nodeKey, vaultId: a.vaultId, rosterSignature: roster.signature };
    return { owner, member, memberKey, nodeKey, networkId, target, phone, headless, roster, a, b, close, memberNode, node, laptop };
}

test('real profile signs a bilateral, session-only consent with exact site, device, KDBX and roster pins', async () => {
    const s = await scenario();
    const { a, b, target, memberKey, nodeKey } = s;
    try {
        expect(listConnectVaults(a.model)).toEqual([a.file]);
        const owner = await a.open(), member = await b.open();
        expect(owner.members).toEqual([{ key: memberKey, name: 'Phone' }]);
        expect(member.members).toEqual([]);
        expect(owner.nodes).toEqual(member.nodes);
        expect(member.authorized(memberKey, nodeKey)).toBe(false);
        expect(() => owner.getMemberSecret(memberKey)).toThrow();
        expect(() => member.membership.guard(memberKey)).toThrow();
        await expect(member.identity.sign(encode('unauthorized'))).rejects.toThrow();
        const signal = AbortSignal.timeout(10_000);
        const client = await identity(await generateIdentity());
        const options = { transport: owner.transport, network: owner.network, origin, signal,
            confirm: async () => true, invite() {} };
        const admission = new ConnectMembers(owner.identity, owner.directory);
        let invite!: (text: string) => void;
        const invitation = new Promise<string>(resolve => { invite = resolve; });
        const [link] = await Promise.all([
            pairConnect({ ...options, invite, identity: owner.identity, intent: { networkId: s.networkId },
                async prepareAdmission(peer, pairing) { await admission.admit(peer, pairing); } }),
            invitation.then(text => pairConnect({ ...options, identity: client, intent: { invitation: text } }))
        ]);
        await Promise.all([
            owner.authorizeMember(memberKey, nodeKey, origin, signal),
            member.acceptMembership(nodeKey, origin, signal)
        ]);
        expect(member.authorized(memberKey, nodeKey)).toBe(true);
        member.membership.guard(memberKey)('read');
        member.membership.guard(memberKey)('forward');
        expect(() => member.membership.guard(nodeKey)).toThrow();
        expect(() => member.getNodeSecret(memberKey)).toThrow();
        expect(owner.getMemberSecret(memberKey)).toBe(member.getOwnerSecret());
        expect(owner.getNodeSecret(nodeKey)).not.toBe(member.getNodeSecret(nodeKey));
        expect(() => owner.getOwnerSecret()).toThrow();
        expect(a.storage.get(membershipRecords(a.file.id).head)).toBeUndefined();
        expect(b.storage.get(membershipRecords(b.file.id).head)).toBeUndefined();
        await expect(issueFillGrant(owner.identity, { ...link, origin: 'https://other.test' }, target, 10_000)).rejects.toThrow();
        const grant = await issueFillGrant(owner.identity, link, target, 10_000);
        const pending = await makeRequest(grant, client, origin);
        try {
            const reply = await makeReply(grant, member.identity, origin, pending.request, null);
            expect(reply.signature).toBeTruthy();
        } finally { pending.close(); }
        const guard = member.membership.guard(memberKey);
        const peer = b.record.peers[0];
        b.storage.seed(vaultStateKey(b.file.id), { peers: [{ ...peer, grantId: nonce() }] });
        await expect(member.verifyDirectory()).rejects.toThrow();
        expect(member.signal.aborted).toBe(true);
        expect(member.database()).toBeUndefined();
        expect(() => guard('read')).toThrow();
        expect(() => member.getOwnerSecret()).toThrow();
        expect(owner.current()).toBe(true);
    } finally { s.close(); }
}, 15_000);

test('tampered roster, wrong provenance, missing rights and withdrawal cannot trigger enrollment', async () => {
    const s = await scenario();
    const { a, b } = s;
    try {
        a.storage.seed(rosterKey, { roster: { ...s.roster, members: [] } });
        await expect(a.open()).rejects.toThrow();
        const initial = { ...b.info };
        Object.assign(b.info, { shareSource: { owner: nonce(), id: nonce() } });
        await expect(b.open()).rejects.toThrow();
        Object.assign(b.info, initial);
        const auth = vaultMembership(b.vaultId, s.owner.publicKey, null);
        const member = await auth.prove(s.member);
        const save = async (capabilities: ('read' | 'forward')[]) => {
            const { list, checkpoint } = await auth.issue(s.owner, [{ ...member, capabilities }]);
            b.storage.seed(membershipRecords(b.file.id).head, { list, checkpoint });
        };
        await save(['read']);
        await expect(b.open()).rejects.toThrow();
        await save(['forward']);
        await expect(b.open()).rejects.toThrow();
        await save(['read', 'forward']);
        const bound = await b.open();
        expect(bound.current()).toBe(true);
        b.storage.seed(membershipRecords(b.file.id).withdrawn, { revoked: true });
        await expect(bound.verifyDirectory()).rejects.toThrow();
        await expect(b.open()).rejects.toThrow();
        expect(bus.endpoints).toHaveLength(0);
    } finally { s.close(); }
});

test('permission stops on lock, identity loss or dismissal, with no automatic enrollment', async () => {
    const s = await scenario();
    try {
        const owner = await s.a.open(), member = await s.b.open();
        s.a.file.active = false;
        s.a.events.emit('change');
        expect(owner.signal.aborted).toBe(true);
        expect(owner.database()).toBeUndefined();
        expect(listConnectVaults(s.a.model)).toEqual([]);
        s.b.lease.abort();
        expect(member.current()).toBe(false);
        expect(member.signal.aborted).toBe(true);
        expect(bus.endpoints).toHaveLength(0);
    } finally { s.close(); }
});

test('different exact origins cannot exchange or retain a consent', async () => {
    const s = await scenario();
    try {
        const owner = await s.a.open(), member = await s.b.open();
        const signal = AbortSignal.timeout(200);
        const results = await Promise.allSettled([
            owner.authorizeMember(s.memberKey, s.nodeKey, origin, signal),
            member.acceptMembership(s.nodeKey, 'https://sub.login.keewebx.test', signal)
        ]);
        expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
        expect(owner.authorized(s.memberKey, s.nodeKey)).toBe(false);
        expect(member.authorized(s.memberKey, s.nodeKey)).toBe(false);
    } finally { s.close(); }
});

test('the Headless query service can relay one approved fill after the profile owner disconnects', async () => {
    const s = await scenario();
    const { a, b, target, node, nodeKey, memberKey, networkId, memberNode, roster } = s;
    const signal = AbortSignal.timeout(10_000);
    const channel = { transport: bus.transport, network: config.network };
    const service = await ConnectQueryService.start({
        ...channel, local: node, roster, signal, current() { signal.throwIfAborted(); },
        owner: { ...s.laptop, secret: s.headless.secret },
        devices: [{ ...s.phone, secret: memberNode }]
    });
    try {
        const owner = await a.open(), member = await b.open();
        await Promise.all([
            owner.authorizeMember(memberKey, nodeKey, origin, signal),
            member.acceptMembership(nodeKey, origin, signal)
        ]);
        const keys = await generateIdentity(), clientKey = (await identity(keys)).publicKey;
        const link = { networkId, admission: nonce(), secret: nonce(), clientKey, ownerKey: s.owner.publicKey, origin };
        const grant = await issueFillGrant(owner.identity, link, target, 10_000);
        const route = await controlRoute(owner.network, networkId, owner.ownerKey, nodeKey, owner.getNodeSecret(nodeKey));
        await sendControl({ ...owner, route, peerKey: nodeKey }, { op: 'authorize', grant });
        const [, accepted] = await Promise.all([
            deliverGrant(owner, 'member', grant, owner.getMemberSecret(memberKey)),
            receiveMemberGrant(member, { ...target, networkId, ownerKey: member.ownerKey }, member.getOwnerSecret(),
                origin, signed => signed.clientKey === clientKey && member.authorized(memberKey, nodeKey))
        ]);
        a.lease.abort();
        expect(owner.signal.aborted).toBe(true);
        const approval = await approvalRoute(member.network, accepted, member.getNodeSecret(nodeKey));
        const example = { username: 'demo', password: 'test-only-pass' };
        const [login] = await Promise.all([
            requestMemberFill(channel, { keys, link }, grant, origin, signal),
            serveMemberFill({ ...member, route: approval, peerKey: nodeKey }, accepted, origin, async request => {
                expect(request.origin).toBe(origin);
                expect(request.peerKey).toBe(clientKey);
                await member.verifyDirectory();
                return { current: member.current, read() {
                    member.membership.guard(memberKey)('read');
                    member.membership.guard(memberKey)('forward');
                    return example;
                } };
            }, member)
        ]);
        expect(login).toEqual(example);
    } finally { service.close(); s.close(); }
}, 15_000);
