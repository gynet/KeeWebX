import { expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { Credentials, CryptoEngine, Kdbx, ProtectedValue } from 'kdbxweb';
import { argon2 } from '../../../core/db/test/test-support/argon2';
import { encode, generateIdentity, hash, identity, isDigest, nonce } from '@keewebx/crypto';
import { issueDeviceRoster, vaultMembership } from '@keewebx/mesh';
import { ConnectMembers, verifyConnectMember } from '@keewebx/mesh/connect';
import { offerId, ownerTag } from '@keewebx/sync/catalog';
import { pairConnect } from '../../../shared/connect/src/mesh/pair';
import { approvalRoute, controlRoute, deliverGrant, issueFillGrant,
    receiveMemberGrant, sendControl, serveMemberFill } from '../../../shared/connect/src/mesh/provider';
import { joinConnect, receiveDirectDirectory, requestDirectFill, requestMemberFill } from '../../../shared/connect/src/mesh/client';
import { browserScope, providerLink, sendDirectDirectory, serveDirectFill } from '../../../shared/connect/src/mesh/provider';
import { ConnectQueryService } from '../../../companions/headless/src/connect-query';
import { makeReply, makeRequest } from '../../../shared/connect/src/mesh/live-box';
import { wire } from '../../../shared/connect/tests/pair-wire';
import { withLookupClient, type EntryMatch } from '../../../shared/connect/src/mesh/lookup-client';
import { ConnectDiscovery } from '../../../shared/connect/src/mesh/discovery';
import { maxMatches } from '../../../shared/connect/src/mesh/query-provider';
import { serveAppLookup } from '../../connect/app/mesh/lookup';
import { serveKdbxLookup } from '../../connect/app/mesh/kdbx-lookup';
import { modelFixture } from './vault-fixture';
import { transactionFixture } from './transaction-fixture';
import { deviceKey, vaultStateKey } from '../records';
import { membershipRecords } from '../membership/records';
import type { Device, VaultState } from '../store';

const browser = Object.assign(new EventTarget(), { isSecureContext: true, RTCPeerConnection: class {} });
Object.assign(browser, { top: browser });
Object.assign(globalThis, { window: browser, document: new EventTarget() });
const sessionEvents = new EventEmitter();
const access = {
    state: 'open', epoch: 1, isCurrent: (epoch: number) => epoch === access.epoch,
    subscribeInvalidation(listener: () => void) {
        sessionEvents.on('invalidate', listener);
        return () => sessionEvents.off('invalidate', listener);
    }
};
mock.module('comp/app/session-access', () => ({ getSessionAccess: () => access }));
mock.module('app/pending-drafts', () => ({ blocksVaultReplacement: () => false }));
const config = { network: { relays: ['wss://test.invalid'], stun: [] } };
let bus = wire();
mock.module('../runtime', () => ({
    runtime: ({ lease }: { lease: AbortController }) => ({
        transport: bus.transport, config, dependency: { read: () => ({ signal: lease.signal }) },
        peerSessions: { broadcastRoster() {} }
    })
}));
const cache = transactionFixture();
const { scope } = await import('../enrollment');
const { grantSecret } = await import('../store');
const { openConnect, listConnectVaults } = await import('../connect-host');
const { openAutofill } = await import('../autofill-host');
const { receiveAccess, remoteState, sendAccess, testOrigin } = await import('../autofill-records');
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
        const activate = async () => {
            const { Storage } = await import('storage');
            Object.assign(Storage.cache.io!, { db: storage.db, beginTransaction: (mode: IDBTransactionMode) =>
                storage.db.transaction('files', mode) });
        };
        const open = async () => {
            await activate();
            return openConnect(model, file, lease.signal);
        };
        const direct = async () => {
            await activate();
            return openAutofill(model, lease.signal);
        };
        return { storage, model, info, file, events, lease, open, record, vaultId, direct, activate };
    }
    const a = await install('owner', phone, ownerKeys);
    const b = await install('member', laptop, memberKeys);
    const close = () => { a.lease.abort(); b.lease.abort(); cache.reset(); };
    const target = { memberKey, nodeKey, vaultId: a.vaultId, rosterSignature: roster.signature };
    return { owner, member, memberKey, nodeKey, networkId, target, phone, headless, roster, a, b, close, memberNode, node, laptop };
}

test('both Connect hosts inherit the local Mesh network without requesting a relay during setup', async () => {
    const s = await scenario();
    const original = config.network;
    const requestRelay = mock(async (): Promise<never> => { throw Error('unexpected request'); });
    const local = { ...original, requestRelay, relayOnly: true };
    try {
        config.network = local;
        expect((await s.a.direct()).network).toBe(local);
        expect((await s.a.open()).network).toBe(local);
        expect(requestRelay).not.toHaveBeenCalled();
    } finally { config.network = original; s.close(); }
});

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

async function enrollBrowser(s: Awaited<ReturnType<typeof scenario>>, scan = false, site = testOrigin) {
    const host = await s.a.direct();
    const channel = { network: config.network, transport: bus.transport };
    const signal = new AbortController().signal;
    const options = { ...channel, signal, origin: site, confirm: async () => true };
    let invite!: (text: string) => void;
    const invitation = new Promise<string>(resolve => { invite = resolve; });
    const temporary = site === browserScope;
    const browser = scan && joinConnect({ ...options, showRequest: invite, temporary });
    const request = scan ? await invitation : undefined;
    const intent = { networkId: s.networkId, browserRequest: request };
    // Mesh signs temporary device declarations. The restricted autofill host
    // verifies and registers the resulting link without that signing authority.
    const ready = pairConnect({ ...options, identity: temporary ? s.owner : host.identity, invite,
        intent: temporary ? { ...intent, temporary: true, name: 'Laptop' } : intent,
        prepareAdmission: () => host.verify() });
    const [profile, link] = await Promise.all([browser || joinConnect({ ...options, invitation: await invitation }), ready]);
    const secret = (await providerLink(link, s.memberKey)).secret;
    const routes = new Map([[s.memberKey, secret]]);
    await host.register(link, routes);
    const owner = await s.a.direct();
    const [devices] = await Promise.all([
        receiveDirectDirectory(channel, profile, signal),
        sendDirectDirectory(channel, owner.identity, link, owner.providers, signal)
    ]);
    expect(devices).toEqual([s.owner.publicKey, s.memberKey]);
    expect(owner.clients).toEqual([link]);
    expect(await owner.allows(s.a.file, link.admission)).toBe(false);
    return { channel, link, profile, signal, routes, owner, secret, devices };
}

test('automatic owner directory updates bind only new signed members, once, without granting a vault', async () => {
    const s = await scenario();
    const { a, phone, headless, owner, networkId } = s;
    const ownerKey = owner.publicKey;
    try {
        const { link, routes, owner: first } = await enrollBrowser(s);
        const { admission } = link;
        await first.grant(a.file, admission, true);
        const before = await sendAccess(ownerKey, phone);
        const initial = await a.direct();
        const expected = [ownerKey, phone.key];
        expect(await initial.updateProviders(admission, routes)).toEqual(expected);
        expect(await initial.updateProviders(admission, routes)).toEqual(expected);
        expect(await sendAccess(ownerKey, phone)).toEqual(before);

        const newcomer = { ...phone, key: (await identity(await generateIdentity())).publicKey,
            admission: nonce(), secret: nonce() };
        const devices = [phone, headless, newcomer];
        a.storage.seed(['device-sync-devices', 1], devices);
        // Presence in local storage alone cannot introduce a provider.
        expect((await a.direct()).providers).toEqual(expected);
        const roster = await issueDeviceRoster(owner, networkId, 3, devices.map(({ key, name, admission, kind }) =>
            ({ key, name, admission, kind })));
        a.storage.seed(rosterKey, { roster });
        a.storage.seed(['device-sync-membership', 1], { phase: 'joined', role: 'owner', networkId, ownerKey, revision: 3 });
        await expect(initial.updateProviders(admission, routes)).rejects.toThrow();
        const next = await a.direct();
        const secret = (await providerLink(link, newcomer.key)).secret;
        routes.set(newcomer.key, secret);
        await expect(next.updateProviders(admission, routes, () => false)).rejects.toThrow();
        expect(await sendAccess(ownerKey, newcomer)).toBeUndefined();
        expected.push(newcomer.key);
        expect(await next.updateProviders(admission, routes)).toEqual(expected);
        const installed = await sendAccess(ownerKey, newcomer);
        expect(installed?.clients[0].secret).toBe(secret);
        expect(installed?.permissions).toEqual([]);
        expect(installed?.revision).toBe(before!.revision + 1);
        expect((await sendAccess(ownerKey, phone))?.permissions).toEqual(before!.permissions);
        expect(await sendAccess(ownerKey, headless)).toBeUndefined();
        const fresh = await a.direct();
        expect(await fresh.updateProviders(admission, routes)).toEqual(expected);
        expect(await sendAccess(ownerKey, newcomer)).toEqual(installed);
        await fresh.remove(admission);
        await expect(fresh.updateProviders(admission, routes)).rejects.toThrow();
        expect((await sendAccess(ownerKey, newcomer))?.clients).toEqual([]);
    } finally { s.close(); }
});

test('a returning provider key cannot inherit a browser route after a change of admission or contact', async () => {
    const s = await scenario();
    const { a, phone, headless, owner, networkId } = s;
    const ownerKey = owner.publicKey;
    try {
        const { link, routes, owner: initial } = await enrollBrowser(s);
        const { admission } = link;
        const changed = { ...phone, secret: nonce() };
        a.storage.seed(['device-sync-devices', 1], [changed, headless]);
        await expect(initial.verify()).rejects.toThrow();
        expect(await (await a.direct()).updateProviders(admission, routes)).toEqual([ownerKey]);
        expect(await sendAccess(ownerKey, changed)).toBeUndefined();
        const rejoined = { ...phone, admission: nonce() };
        const devices = [rejoined, headless];
        const roster = await issueDeviceRoster(owner, networkId, 4, devices.map(({ key, name, admission, kind }) =>
            ({ key, name, admission, kind })));
        a.storage.seed(rosterKey, { roster });
        a.storage.seed(['device-sync-membership', 1], { phase: 'joined', role: 'owner', networkId, ownerKey, revision: 4 });
        a.storage.seed(['device-sync-devices', 1], devices);
        const fresh = await a.direct();
        expect(await fresh.updateProviders(admission, routes)).toEqual([ownerKey]);
        expect(await sendAccess(ownerKey, rejoined)).toBeUndefined();
        await fresh.grant(a.file, admission, false);
        expect((await sendAccess(ownerKey, rejoined))?.clients).toEqual([]);
        expect(await (await a.direct()).updateProviders(admission, routes)).toEqual([ownerKey]);
    } finally { s.close(); }
});

test('viewing a client’s access cannot bind a previously unseen copy to a grant', async () => {
    const s = await scenario();
    const { a, b, phone, laptop, memberKey } = s;
    try {
        const { owner, link } = await enrollBrowser(s);
        await owner.grant(a.file, link.admission, true);
        const packet = (await sendAccess(s.owner.publicKey, phone))!;
        await b.activate();
        // Simulate permission arriving before the recipient opens the shared copy.
        await receiveAccess(memberKey, laptop, packet, () => true, () => undefined);
        const member = await b.direct();
        await expect(member.allows(b.file, link.admission, 'inspect')).rejects.toThrow('Copy not yet verified');
        expect((await remoteState(memberKey, laptop))?.copies).toEqual({});
        expect(await member.allows(b.file, link.admission)).toBe(true);
        expect(await member.allows(b.file, link.admission, 'inspect')).toBe(true);
    } finally { s.close(); }
});

test('Connect needs distinct enrollment and vault permission, works with an offline owner, and rejects replay', async () => {
    const s = await scenario();
    const { a, b, phone, laptop, headless, memberKey } = s;
    try {
        const { owner, channel, profile, link, signal, routes, secret } = await enrollBrowser(s);
        const { admission } = link;
        const issue = () => sendAccess(s.owner.publicKey, phone);
        const install = (packet: NonNullable<Awaited<ReturnType<typeof issue>>>) =>
            receiveAccess(memberKey, laptop, packet, () => true, () => b.file.id);
        expect(await sendAccess(s.owner.publicKey, headless)).toBeUndefined();
        const first = (await issue())!;
        expect(first.permissions).toEqual([]);
        expect(JSON.stringify(first)).not.toContain(link.secret);
        expect(first.clients[0].secret).toEqual(secret);
        await owner.grant(a.file, admission, true);
        await expect(owner.verify()).rejects.toThrow();
        const granted = (await issue())!;
        expect(await (await a.direct()).allows(a.file, admission)).toBe(true);
        await b.activate();
        await install(first);
        const member = await b.direct();
        expect(await member.allows(b.file, admission)).toBe(false);
        await expect(member.remove(admission)).rejects.toThrow();
        await expect(member.register(link, routes)).rejects.toThrow();
        await expect(member.updateProviders(admission, routes)).rejects.toThrow();
        await expect(member.grant(b.file, admission, true)).rejects.toThrow();
        await expect(member.identity.sign(encode('roster', nonce()))).rejects.toThrow();
        await expect(install({ ...granted, revision: 999 })).rejects.toThrow();
        await install(granted);
        await expect(member.verify()).rejects.toThrow();
        const unlocked = await b.direct();
        expect(unlocked.clients).toEqual([{ ...link, secret }]);
        expect(await unlocked.allows(b.file, admission)).toBe(true);
        const fixture = { username: 'demo', password: 'test only' };
        // Only the browser and the unlocked member are on this transport.
        const offline = wire();
        const transport = offline.transport;
        const result = await Promise.all([
            serveDirectFill({ ...unlocked, transport, link: unlocked.clients[0], current: () => true,
                allowOrigin: site => site === testOrigin, approve: async () => {
                    await unlocked.verify();
                    return await unlocked.allows(b.file, admission) ? { current: () => true, read: () => fixture } : null;
                } }),
            requestDirectFill({ ...channel, transport }, profile, testOrigin, signal, memberKey)
        ]);
        expect(result).toEqual(['sent', fixture]);
        const newCopy = structuredClone(b.record);
        newCopy.peers[0].grantId = nonce();
        b.storage.seed(vaultStateKey(b.file.id), newCopy);
        expect(await unlocked.allows(b.file, admission)).toBe(false);
        b.storage.seed(vaultStateKey(b.file.id), { peers: [] });
        expect(await unlocked.allows(b.file, admission)).toBe(false);
        b.storage.seed(vaultStateKey(b.file.id), b.record);
        const issuer = await a.direct();
        Object.assign(a.file, { dirty: true });
        expect(await issuer.granted(a.file, admission)).toBe(true);
        expect(await issuer.allows(a.file, admission)).toBe(false);
        await issuer.grant(a.file, admission, false);
        Object.assign(a.file, { dirty: false });
        const withdrawn = (await issue())!;
        await b.activate();
        await install(withdrawn);
        await install(granted);
        await expect(unlocked.verify()).rejects.toThrow();
        expect(await (await b.direct()).allows(b.file, admission)).toBe(false);
        await (await a.direct()).remove(admission);
        const removed = (await issue())!;
        await b.activate();
        await install(removed);
        await install(first);
        expect((await b.direct()).clients).toEqual([]);
    } finally { s.close(); }
});

test('Connect cannot admit a regular device, activate from an unsigned roster or auto-grant a new browser', async () => {
    const s = await scenario();
    try {
        const { owner, link, routes } = await enrollBrowser(s, true);
        await expect(owner.identity.sign(encode('message', nonce(), s.owner.publicKey, 1,
            ['join', nonce(), nonce()], nonce()))).rejects.toThrow();
        await expect(owner.register({ ...link, clientKey: s.nodeKey, admission: nonce() }, routes)).rejects.toThrow();
        await owner.grant(s.a.file, link.admission, true);
        await (await s.a.direct()).remove(link.admission);
        const next = { ...link, admission: nonce() };
        await (await s.a.direct()).register(next, routes);
        expect(await (await s.a.direct()).allows(s.a.file, next.admission)).toBe(false);
        s.a.storage.seed(rosterKey, { roster: { ...s.roster, signature: nonce() } });
        await expect(s.a.direct()).rejects.toThrow();
        s.b.storage.seed(deviceKey(), undefined);
        await expect(s.b.direct()).rejects.toThrow();
    } finally { s.close(); }
});

test('the member who owns a different vault controls its autofill permission independently of the network owner', async () => {
    const s = await scenario();
    const { a, b, phone, laptop, memberKey } = s;
    try {
        const { link } = await enrollBrowser(s);
        const admission = (await sendAccess(s.owner.publicKey, phone))!;
        // Reverse the vault direction while keeping the network roles unchanged.
        const root = b.file.db.getDefaultGroup().uuid.id;
        const id = await offerId(phone, root);
        const source = { id, owner: await ownerTag(phone, id) };
        Object.assign(a.info, { shareSource: source });
        Object.assign(b.info, { shareSource: undefined });
        a.storage.seed(vaultStateKey(a.file.id), { peers: [{ ...a.record.peers[0], source }] });
        b.storage.seed(vaultStateKey(b.file.id), { peers: [{ ...b.record.peers[0], source: undefined }],
            copyGrants: [{ key: s.owner.publicKey, id, sync: true }] });

        const networkOwner = await a.direct();
        await expect(networkOwner.grant(a.file, link.admission, true)).rejects.toThrow('Vault owner required');
        expect(await networkOwner.allows(a.file, link.admission)).toBe(false);
        await b.activate();
        await receiveAccess(memberKey, laptop, admission, () => true, () => undefined);
        const vaultOwner = await b.direct();
        await vaultOwner.grant(b.file, link.admission, true);
        const decision = (await sendAccess(memberKey, laptop))!;
        expect(decision.clients).toEqual([]);
        expect(decision.permissions).toHaveLength(1);
        await a.activate();
        const install = (packet: typeof decision) => receiveAccess(s.owner.publicKey, phone, packet, () => true, () => a.file.id);
        await install(decision);
        expect(await networkOwner.allows(a.file, link.admission)).toBe(true);

        const saved = await b.direct();
        await saved.grant(b.file, link.admission, false);
        const revoked = (await sendAccess(memberKey, laptop))!;
        await a.activate();
        await install(revoked);
        await install(decision);
        expect(await networkOwner.allows(a.file, link.admission)).toBe(false);
        a.lease.abort();
        await expect(networkOwner.verify()).rejects.toThrow();
        await expect(networkOwner.remove(link.admission)).rejects.toThrow();
    } finally { s.close(); }
});

test('cancellation during Connect registration prevents writing the prepared restricted membership', async () => {
    const s = await scenario();
    try {
        const { link, routes, owner } = await enrollBrowser(s, false);
        const clientKey = (await identity(await generateIdentity())).publicKey;
        const next = { ...link, clientKey, admission: nonce(), secret: nonce() };
        let active = true;
        const saving = owner.register(next, routes, () => active);
        active = false;
        await expect(saving).rejects.toThrow('Pairing cancelled');
        expect((await s.a.direct()).clients).toEqual([link]);
    } finally { s.close(); }
});

test('a full Connect roster blocks pairing until the owner removes a browser', async () => {
    const s = await scenario();
    try {
        const { link, routes, owner } = await enrollBrowser(s, false);
        expect(owner.atBrowserLimit).toBe(false);
        for (let i = 1; i < 8; i++) {
            const clientKey = (await identity(await generateIdentity())).publicKey;
            await (await s.a.direct()).register({ ...link, clientKey, admission: nonce(), secret: nonce() }, routes);
        }
        const full = await s.a.direct();
        expect(full.atBrowserLimit).toBe(true);
        await expect(full.register(link, routes)).rejects.toThrow('Connect browser limit reached');
        await full.remove(link.admission);
        expect((await s.a.direct()).atBrowserLimit).toBe(false);
    } finally { s.close(); }
});

const lookupProtocol = 'connect.lookup.v1';

test('Sites signs a restricted browser identity and binds one lookup grant to that admission and scope', async () => {
    const s = await scenario();
    try {
        expect(browserScope).toBe('urn:keewebx:connect:sites:1');
        const { localKey, localState, lookupAudience, verifyLookup } = await import('../autofill-records');
        const { link, profile, signal, owner } = await enrollBrowser(s, true, browserScope);
        const { ownerKey, admission } = link;
        expect(profile.link).toEqual(link);
        expect(link.origin).toBe(browserScope);
        await expect(owner.lookup(admission, signal)).rejects.toThrow();
        await owner.grant(s.a.file, admission, true, lookupProtocol);
        const state = await localState(localKey(s.networkId, ownerKey, ownerKey));
        expect(state.clients).toHaveLength(1);
        expect(state.permissions).toHaveLength(1);
        const [{ member }] = state.clients;
        const [grant] = state.permissions;
        await verifyConnectMember(member, link);
        expect([member.role, member.permission]).toEqual(['connect', 'fill']);
        expect(grant.lookup!.audience).toBe(await lookupAudience(link));
        await verifyLookup(ownerKey, grant);
        for (const change of [{ origin }, { clientKey: s.memberKey }, { admission: nonce() }]) {
            const changed = { ...link, ...change };
            await expect(verifyConnectMember({ ...member, ...change }, changed)).rejects.toThrow();
            const audience = await lookupAudience(changed);
            expect(audience).not.toBe(grant.lookup!.audience);
            await expect(verifyLookup(ownerKey, { ...grant, lookup: { ...grant.lookup!, audience } })).rejects.toThrow();
        }
    } finally { s.close(); }
});

test('one Sites grant serves separate HTTPS origins and a withdrawal cancels a pending selection', async () => {
    const s = await scenario();
    const { a, b, memberKey, phone, laptop } = s;
    let discovery: ConnectDiscovery | undefined;
    try {
        const { channel, profile, link, signal, owner, devices } = await enrollBrowser(s, true, browserScope);
        const { admission, ownerKey } = link;
        const first = 'https://mail.example.test', second = 'https://shop.example.test';
        const reads: string[] = [], reviews: string[] = [], fills: unknown[] = [];
        function add(file: typeof b.file, site: string, username: string) {
            const entry = file.db.createEntry(file.db.getDefaultGroup());
            const secret = ProtectedValue.fromString('synthetic-' + username);
            const read = secret.getBinary.bind(secret);
            secret.getBinary = () => { reads.push(username); return read(); };
            entry.fields.set('URL', site + '/login');
            entry.fields.set('Title', 'Login');
            entry.fields.set('UserName', username);
            entry.fields.set('Password', secret);
        }
        add(a.file, first, 'mail');
        add(a.file, second, 'shop');
        add(a.file, first + ':8443', 'other-port');
        const hidden = modelFixture('unshared');
        Object.assign(hidden.file, { db: Kdbx.create(new Credentials(null), 'Private') });
        b.model.files.push(hidden.file);
        b.model.fileInfos.push(hidden.model.fileInfos[0]);
        b.storage.seed(hidden.file.id, new Uint8Array([1]).buffer);
        add(hidden.file, first, 'unshared');

        await owner.grant(a.file, admission, true, lookupProtocol);
        const allowed = (await sendAccess(ownerKey, phone))!;
        await (await a.direct()).grant(a.file, admission, false);
        const revoked = (await sendAccess(ownerKey, phone))!;
        a.lease.abort();
        await b.activate();
        const install = (packet: typeof allowed) => receiveAccess(memberKey, laptop, packet, () => true, () => b.file.id);
        await install(allowed);
        const member = await b.direct();
        const options = { ...channel, profile, signal, timeoutMs: 2500, current: () => true,
            async deliver(fields: unknown) { fills.push(fields); } };
        for (const invalid of [browserScope, testOrigin, first + '/login', 'http://mail.example.test']) {
            expect(() => new ConnectDiscovery({ ...options, providers: devices, origin: invalid, onChange() {} })).toThrow();
        }
        let cancelled = false;
        const serve = (withdraw = false) => serveKdbxLookup(member, admission, signal, {
            name: file => file.id,
            async confirm(row, active) {
                reviews.push(row.origin);
                if (withdraw) {
                    // A positive answer arriving after the signed withdrawal must not release the password.
                    await install(revoked);
                    cancelled = active.aborted;
                }
                return row.clientKey === link.clientKey;
            }
        });
        let prior: EntryMatch | undefined;
        for (const [site, username] of [[first, 'mail'], [second, 'shop']]) {
            const client = withLookupClient({ ...options, origin: site, provider: { id: memberKey, name: 'Phone' } }, async session => {
                await expect(session.query(site === first ? second : first)).rejects.toThrow('forbidden');
                const rows = await session.query(site);
                expect(rows.map(row => [row.username, row.vaultName])).toEqual([[username, b.file.id]]);
                expect(reads.length).toBe(fills.length);
                expect(reviews.length).toBe(fills.length);
                if (prior) await expect(session.requestFill(prior)).rejects.toThrow('stale');
                prior = rows[0];
                return session.requestFill(rows[0]);
            });
            expect(await Promise.all([serve(), client])).toEqual([undefined, 'filled']);
        }
        expect(reviews).toEqual([first, second]);
        expect(fills).toEqual([{ username: 'mail', password: 'synthetic-mail' },
            { username: 'shop', password: 'synthetic-shop' }]);

        const ready = Promise.withResolvers<void>(), listed = Promise.withResolvers<void>();
        discovery = new ConnectDiscovery({ ...options, origin: first, providers: devices,
            onChange(view) {
                if (view.sources.some(source => source.online)) ready.resolve();
                if (!view.checking && view.accounts.length) listed.resolve();
            }
        });
        const pending = async () => {
            discovery!.prepare();
            await ready.promise;
            discovery!.searchOnline();
            await listed.promise;
            return discovery!.requestAccount(discovery!.snapshot.accounts[0]);
        };
        const results = await Promise.allSettled([serve(true), pending()]);
        expect(results.map(outcome => outcome.status)).toEqual(['rejected', 'rejected']);
        expect(reviews).toEqual([first, second, first]);
        expect(cancelled).toBe(true);
        expect(reads).toEqual(['mail', 'shop']);
        expect(fills).toHaveLength(2);
        await install(allowed);
        await expect((await b.direct()).lookup(admission, signal)).rejects.toThrow();
    } finally { discovery?.close(); s.close(); }
}, 10_000);

test('a signed HTTPS site pairing scopes member lookup to one origin and one live vault grant', async () => {
    const site = 'https://login.example.test';
    const other = 'https://other.example.test';
    const s = await scenario();
    const { a, b, memberKey, phone, laptop } = s;
    try {
        const { channel, profile, link, signal, owner } = await enrollBrowser(s, true, site);
        const { admission, ownerKey } = link;
        expect(link.origin).toBe(site);
        await expect(owner.lookup(admission, signal)).rejects.toThrow();
        const reads: string[] = [], reviews: string[] = [], fills: unknown[] = [];
        for (const url of [other, 'https://sub.login.example.test', site + ':8443', site + '/sign-in?next=home']) {
            const entry = a.file.db.createEntry(a.file.db.getDefaultGroup());
            const password = ProtectedValue.fromString('synthetic');
            const read = password.getBinary.bind(password);
            password.getBinary = () => { reads.push(url); return read(); };
            entry.fields.set('URL', url);
            entry.fields.set('Title', 'Login');
            entry.fields.set('UserName', 'demo');
            entry.fields.set('Password', password);
        }
        await owner.grant(a.file, admission, true, lookupProtocol);
        const allowed = (await sendAccess(ownerKey, phone))!;
        await (await a.direct()).grant(a.file, admission, false);
        const revoked = (await sendAccess(ownerKey, phone))!;
        a.lease.abort();
        await b.activate();
        const install = (packet: typeof allowed) => receiveAccess(memberKey, laptop, packet, () => true, () => b.file.id);
        await install(allowed);
        const member = await b.direct();
        const client = {
            ...channel, profile, signal, origin: site, provider: { id: memberKey, name: 'Phone' },
            timeoutMs: 2500, current: () => true, async deliver(fields: unknown) { fills.push(fields); }
        };
        await expect(withLookupClient({ ...client, origin: other }, async () => {})).rejects.toThrow('unavailable');
        const server = serveKdbxLookup(member, admission, signal, {
            name: file => file.id,
            async confirm(review) { reviews.push(review.origin); return review.origin === site; }
        });
        const browser = withLookupClient(client, async session => {
            await expect(session.query(other)).rejects.toThrow('forbidden');
            const { matches } = await session.queryVersions(site, nonce());
            expect(matches.map(row => row.vaultName)).toEqual([b.file.id]);
            expect([reads, reviews, fills]).toEqual([[], [], []]);
            return session.requestFill(matches[0]);
        });
        expect(await Promise.all([server, browser])).toEqual([undefined, 'filled']);
        expect(reviews).toEqual([site]);
        expect(reads).toEqual([site + '/sign-in?next=home']);
        expect(fills).toEqual([{ username: 'demo', password: 'synthetic' }]);
        await install(revoked);
        await expect((await b.direct()).lookup(admission, signal)).rejects.toThrow();
    } finally { s.close(); }
});

for (const action of ['empty', 'single', 'overflow', 'allow', 'withdraw', 'lock'] as const) {
    test('KDBX lookup isolates browser grants and follows the live Mesh session · ' + action, async () => {
        const s = await scenario();
        const { a } = s;
        try {
            const { channel, profile, link, signal } = await enrollBrowser(s);
            const reads: string[] = [], scans: string[] = [], prompts: string[] = [], fills: unknown[] = [];
            function add(file: typeof a.file, path = '/connect/demo.html') {
                const entry = file.db.createEntry(file.db.getDefaultGroup());
                const password = ProtectedValue.fromString('synthetic-' + file.id);
                const read = password.getBinary.bind(password);
                password.getBinary = () => { reads.push(file.id); return read(); };
                entry.fields.set('URL', testOrigin + path);
                entry.fields.set('Title', 'Login');
                entry.fields.set('UserName', 'demo');
                entry.fields.set('Password', password);
            }
            const queryOnly = action === 'empty' || action === 'single';
            if (!queryOnly) add(a.file);
            add(a.file, '/app');
            for (const name of ['work', 'legacy', 'unshared']) {
                const { file, model } = modelFixture(name);
                Object.assign(file, { db: Kdbx.create(new Credentials(null), name) });
                a.model.files.push(file);
                a.model.fileInfos.push(model.fileInfos[0]);
                a.storage.seed(file.id, new Uint8Array([1]).buffer);
                add(file, name === 'work' && action === 'empty' ? '/other' : '/connect/demo.html');
                if (name === 'work' && action === 'overflow') {
                    for (let i = 1; i < maxMatches; i++) add(file);
                }
                if (name !== 'unshared') await (await a.direct()).grant(file, link.admission, true,
                    name === 'work' ? lookupProtocol : undefined);
            }
            await (await a.direct()).grant(a.file, link.admission, true, lookupProtocol);
            const host = await a.direct();
            const server = serveKdbxLookup(host, link.admission, signal, {
                name(file) { scans.push(file.id); return file.id; },
                async confirm(review) {
                    prompts.push(review.vaultName);
                    if (action === 'withdraw') await host.grant(a.file, link.admission, false);
                    if (action === 'lock') sessionEvents.emit('invalidate');
                    return true;
                }
            });
            let listed: string[] = [];
            const browser = withLookupClient({
                ...channel, profile, signal, origin: testOrigin, provider: { id: s.owner.publicKey, name: 'Laptop' },
                timeoutMs: 2500, current: () => true, async deliver(fields) { fills.push(fields); }
            }, async client => {
                const rows = await client.query(testOrigin);
                listed = rows.map(row => row.vaultName);
                if (queryOnly || action === 'overflow') return;
                return client.requestFill(rows.find(row => row.vaultName === a.file.id)!);
            });
            const outcomes = await Promise.allSettled([server, browser]);
            expect([...new Set(scans)].sort()).toEqual([a.file.id, 'work'].sort());
            if (queryOnly || action === 'overflow') {
                const status = action === 'overflow' ? 'rejected' : 'fulfilled';
                expect(outcomes.map(o => o.status)).toEqual([status, status]);
                expect(listed).toEqual(action === 'single' ? ['work'] : []);
                expect(prompts).toEqual([]);
                expect(reads).toEqual([]);
                expect(fills).toEqual([]);
                return;
            }
            expect(listed.sort()).toEqual([a.file.id, 'work'].sort());
            expect(prompts).toEqual([a.file.id]);
            if (action === 'allow') {
                expect(outcomes).toEqual([{ status: 'fulfilled', value: undefined }, { status: 'fulfilled', value: 'filled' }]);
                expect(reads).toEqual([a.file.id]);
                expect(fills).toEqual([{ username: 'demo', password: 'synthetic-' + a.file.id }]);
            } else {
                expect(outcomes.map(o => o.status)).toEqual(['rejected', 'rejected']);
                expect(reads).toEqual([]);
                expect(fills).toEqual([]);
            }
        } finally { s.close(); }
    });
}

test('lookup requires explicit renewal of a fill grant and applies to one browser and vault', async () => {
    const s = await scenario();
    const { a, b, phone, laptop, memberKey } = s;
    try {
        const { owner, link, signal } = await enrollBrowser(s);
        const { admission } = link;
        expect(await owner.permission(a.file, admission)).toBeUndefined();
        await expect(owner.lookup(admission, signal)).rejects.toThrow();
        await owner.grant(a.file, admission, true);
        const legacy = (await sendAccess(s.owner.publicKey, phone))!;
        expect(Object.keys(legacy.permissions[0]).sort()).toEqual(['admission', 'decision', 'offer']);
        const fill = await a.direct();
        expect(await fill.permission(a.file, admission)).toBe('fill');
        expect(await fill.allows(a.file, admission)).toBe(true);
        await expect(fill.lookup(admission, signal)).rejects.toThrow();
        await b.activate();
        await receiveAccess(memberKey, laptop, legacy, () => true, () => b.file.id);
        const copy = await b.direct();
        expect(await copy.allows(b.file, admission)).toBe(true);
        await expect(copy.lookup(admission, signal)).rejects.toThrow();

        const other = modelFixture('unrelated');
        Object.assign(other.file, { db: Kdbx.create(new Credentials(null), 'Other') });
        a.model.files.push(other.file);
        a.model.fileInfos.push(other.model.fileInfos[0]);
        a.storage.seed(other.file.id, new Uint8Array([1]).buffer);
        const clientKey = (await identity(await generateIdentity())).publicKey;
        const second = { ...link, clientKey, admission: nonce(), secret: nonce() };
        await (await a.direct()).register(second, new Map([[memberKey, (await providerLink(second, memberKey)).secret]]));
        await (await a.direct()).grant(other.file, admission, true);
        await (await a.direct()).grant(a.file, admission, true, lookupProtocol);
        const renewed = await a.direct();
        expect(await renewed.permission(a.file, admission)).toBe(lookupProtocol);
        expect(await renewed.permission(other.file, admission)).toBe('fill');
        expect(await renewed.permission(a.file, second.admission)).toBeUndefined();
        expect(await renewed.allows(a.file, admission)).toBe(true);
        await expect(renewed.lookup(second.admission, signal)).rejects.toThrow();
        const lease = await renewed.lookup(admission, signal);
        expect(lease.files).toEqual([a.file]);
        expect(lease.link).toEqual(link);
        const frame = (operation: string) => encode('message', nonce(), s.owner.publicKey, 1,
            [lookupProtocol, operation, nonce()], nonce());
        await expect(renewed.identity.sign(frame('ready'))).rejects.toThrow();
        await expect(lease.identity.sign(frame('select'))).rejects.toThrow();
        await expect(lease.identity.sign(frame('approve'))).rejects.toThrow();
        await lease.verify();
        await renewed.grant(a.file, admission, false);
        await expect(lease.verify()).rejects.toThrow();
        expect(lease.current()).toBe(false);
        await (await a.direct()).grant(a.file, admission, true, lookupProtocol);
        await expect(lease.verify()).rejects.toThrow();
        const fresh = await a.direct();
        const active = await fresh.lookup(admission, signal);
        expect(active.current()).toBe(true);
        sessionEvents.emit('invalidate');
        expect(active.signal.aborted).toBe(true);
        await fresh.remove(admission);
        await expect((await a.direct()).lookup(admission, signal)).rejects.toThrow();
    } finally { s.close(); }
});

test('a local lookup grant cannot be forged or transplanted to a different decision or vault', async () => {
    const s = await scenario();
    const { a, networkId, owner } = s;
    try {
        const { localKey, localState, signLookup } = await import('../autofill-records');
        const { owner: issuer, link: { admission }, signal } = await enrollBrowser(s);
        await issuer.grant(a.file, admission, true, lookupProtocol);
        const key = localKey(networkId, owner.publicKey, owner.publicKey);
        const saved = await localState(key);
        const [permission] = saved.permissions;
        const proof = permission.lookup!;
        expect(proof.signature).toBeTruthy();
        const open = async () => (await a.direct()).lookup(admission, signal);
        await (await open()).verify();
        for (const change of [
            { lookup: await signLookup(s.member, permission, proof.audience) },
            { lookup: await signLookup(owner, permission, nonce()) },
            { decision: nonce() }
        ]) {
            a.storage.seed(key, { ...saved, permissions: [{ ...permission, ...change }] });
            await expect(open()).rejects.toThrow();
        }
        // Replace the KDBX root and update the stored scope to match. The original
        // owner's proof still refers to the original vault.
        Object.assign(a.file, { db: Kdbx.create(new Credentials(null), 'Replacement') });
        a.storage.seed(key, { ...saved, permissions: [{ ...permission, vaultId: await scope(a.file) }] });
        await expect(open()).rejects.toThrow();
    } finally { s.close(); }
});

test('only signed lookup scope reaches a verified copy and replacing that copy invalidates the lease', async () => {
    const s = await scenario();
    const { a, b, phone, laptop, memberKey, networkId } = s;
    try {
        const { owner, link: { admission }, signal } = await enrollBrowser(s);
        const ownerKey = s.owner.publicKey;
        await owner.grant(a.file, admission, true, lookupProtocol);
        const packet = (await sendAccess(ownerKey, phone))!;
        const [permission] = packet.permissions;
        expect(permission.lookup).toBeTruthy();
        expect(JSON.stringify(packet)).not.toContain(a.vaultId);
        await b.activate();
        const install = (value: typeof packet) => receiveAccess(memberKey, laptop, value, () => true, () => b.file.id);
        const sign = (issuer: typeof s.owner, value: typeof packet) => issuer.sign(encode('kwx/mesh/connect-access/1',
            networkId, ownerKey, ownerKey, memberKey, value.binding, value.revision, value.clients, value.permissions));
        await expect(install({ ...packet, signature: await sign(s.member, packet) })).rejects.toThrow();
        await expect(install({ ...packet, permissions: [{ ...permission, lookup: nonce() }] })).rejects.toThrow();
        const promoted = structuredClone(packet);
        Object.assign(promoted.clients[0].member, { role: 'member' });
        promoted.signature = await sign(s.owner, promoted);
        await expect(install(promoted)).rejects.toThrow();
        expect(await remoteState(memberKey, laptop)).toBeUndefined();
        // Even an authentic earlier snapshot cannot authorize a different browser's audience.
        const mismatch = { ...packet, revision: packet.revision - 1, permissions: [{ ...permission, lookup: nonce() }] };
        await install({ ...mismatch, signature: await sign(s.owner, mismatch) });
        await expect((await b.direct()).lookup(admission, signal)).rejects.toThrow();
        await install(packet);
        a.lease.abort();
        const member = await b.direct();
        await expect(member.grant(b.file, admission, true, lookupProtocol)).rejects.toThrow('Vault owner required');
        const lease = await member.lookup(admission, signal);
        expect(lease.files).toEqual([b.file]);
        await lease.verify();
        const replacement = structuredClone(b.record);
        replacement.peers[0].grantId = nonce();
        b.storage.seed(vaultStateKey(b.file.id), replacement);
        await expect(lease.verify()).rejects.toThrow();
        expect(lease.current()).toBe(false);
        await install(packet);
        await expect((await b.direct()).lookup(admission, signal)).rejects.toThrow();
    } finally { s.close(); }
});

test('owner and signed copy share opaque lookup references only for the same query, grant and saved version', async () => {
    const s = await scenario();
    const { a, b, phone, laptop, memberKey } = s;
    try {
        const { rememberLocalSave } = await import('hooks/local-save');
        CryptoEngine.setArgon2Impl(argon2);
        const db = a.file.db, group = db.getDefaultGroup();
        const entryId = db.createEntry(group).uuid.id;
        const otherId = db.createEntry(group).uuid.id;
        const bytes = await db.save();
        for (const { file, storage } of [a, b]) {
            file.db = await Kdbx.load(bytes.slice(0), new Credentials(null));
            storage.seed(file.id, bytes);
        }
        rememberLocalSave(a.model, a.file, bytes);
        const { owner, link: { admission, ownerKey }, signal } = await enrollBrowser(s);
        await owner.grant(a.file, admission, true, lookupProtocol);
        const packet = (await sendAccess(ownerKey, phone))!;
        const query = nonce();
        const issuer = await (await a.direct()).lookup(admission, signal);
        const refs = (await issuer.references(a.file, query, entryId))!;
        const next = (await issuer.references(a.file, nonce(), entryId))!;
        expect(Object.keys(refs).sort()).toEqual(['entryRef', 'vaultRef', 'versionRef']);
        for (const key of ['vaultRef', 'entryRef', 'versionRef'] as const) {
            expect(isDigest(refs[key])).toBe(true);
            expect(next[key]).not.toBe(refs[key]);
        }
        for (const id of [a.vaultId, group.uuid.id, entryId, await hash(bytes), packet.permissions[0].decision]) {
            expect(Object.values(refs)).not.toContain(id);
        }
        const other = (await issuer.references(a.file, query, otherId))!;
        expect(other.vaultRef).toBe(refs.vaultRef);
        expect(other.entryRef).not.toBe(refs.entryRef);
        await expect(issuer.references(b.file, query, entryId)).rejects.toThrow();

        await b.activate();
        await receiveAccess(memberKey, laptop, packet, () => true, () => b.file.id);
        const member = await b.direct();
        const untracked = await member.lookup(admission, signal);
        const unproven = (await untracked.references(b.file, query, entryId))!;
        expect(unproven.entryRef).toBe(refs.entryRef);
        expect(unproven.versionRef).not.toBe(refs.versionRef);
        expect(await untracked.version(b.file, query)).toEqual({
            vaultRef: refs.vaultRef, head: null, ancestors: [], complete: false, superseded: false
        });
        rememberLocalSave(b.model, b.file, bytes);
        const copy = await member.lookup(admission, signal);
        expect(await copy.references(b.file, query, entryId)).toEqual(refs);
        const saved = await copy.version(b.file, query);
        expect(saved.vaultRef).toBe(refs.vaultRef);
        expect(isDigest(saved.head)).toBe(true);
        expect(saved.head).not.toBe(await hash(bytes));
        expect((await copy.version(b.file, nonce())).head).not.toBe(saved.head);

        // A save can replace the baseline without changing the open database or edit counter.
        b.file.db.getDefaultGroup().entries[0].fields.set('Password', ProtectedValue.fromString('synthetic'));
        const changed = await b.file.db.save();
        b.storage.seed(b.file.id, changed);
        rememberLocalSave(b.model, b.file, changed);
        await expect(copy.verify()).rejects.toThrow();
        expect(copy.current()).toBe(false);
        await expect(copy.references(b.file, query, entryId)).rejects.toThrow();
        await expect(copy.version(b.file, query)).rejects.toThrow();
        const newer = await member.lookup(admission, signal);
        expect((await newer.references(b.file, query, entryId))!.versionRef).not.toBe(refs.versionRef);

        await (await a.direct()).grant(a.file, admission, true, lookupProtocol);
        const renewed = await (await a.direct()).lookup(admission, signal);
        expect((await renewed.references(a.file, query, entryId))!.vaultRef).not.toBe(refs.vaultRef);
    } finally { s.close(); }
});

test('a member vault owner can withdraw lookup from the network owner and an old lease never revives', async () => {
    const s = await scenario();
    const { a, b, phone, laptop, memberKey } = s;
    try {
        const { link: { admission }, signal } = await enrollBrowser(s);
        const ownerKey = s.owner.publicKey;
        const registration = (await sendAccess(ownerKey, phone))!;
        const id = await offerId(phone, b.file.db.getDefaultGroup().uuid.id);
        const source = { id, owner: await ownerTag(phone, id) };
        Object.assign(a.info, { shareSource: source });
        Object.assign(b.info, { shareSource: undefined });
        a.storage.seed(vaultStateKey(a.file.id), { peers: [{ ...a.record.peers[0], source }] });
        b.storage.seed(vaultStateKey(b.file.id), { peers: [{ ...b.record.peers[0], source: undefined }],
            copyGrants: [{ key: ownerKey, id, sync: true }] });
        await b.activate();
        await receiveAccess(memberKey, laptop, registration, () => true, () => undefined);
        async function issue(allow: boolean) {
            await (await b.direct()).grant(b.file, admission, allow, lookupProtocol);
            return (await sendAccess(memberKey, laptop))!;
        }
        const granted = await issue(true);
        const revoked = await issue(false);
        const renewed = await issue(true);
        const finalWithdrawal = await issue(false);
        expect(granted.clients).toEqual([]);
        expect(revoked.permissions).toEqual([]);
        expect(renewed.permissions[0].decision).not.toBe(granted.permissions[0].decision);
        await a.activate();
        const install = (value: typeof granted) => receiveAccess(ownerKey, phone, value, () => true, () => a.file.id);
        await install(granted);
        const first = await (await a.direct()).lookup(admission, signal);
        await first.verify();
        await install(revoked);
        expect(first.signal.aborted).toBe(true);
        await install(granted);
        await expect(first.verify()).rejects.toThrow();
        expect(first.current()).toBe(false);
        await expect((await a.direct()).lookup(admission, signal)).rejects.toThrow();
        await install(renewed);
        await expect(first.verify()).rejects.toThrow();
        const fresh = await (await a.direct()).lookup(admission, signal);
        await fresh.verify();

        // Another tab committed the withdrawal but this tab missed its storage event.
        const { autofillNamespace } = await import('../store');
        a.storage.seed([autofillNamespace, s.networkId, ownerKey, ownerKey, memberKey], { ...finalWithdrawal, copies: {} });
        expect(fresh.signal.aborted).toBe(false);
        await expect(fresh.verify()).rejects.toThrow();
        expect(fresh.signal.aborted).toBe(true);
    } finally { s.close(); }
});

test('a member serves the signed directory independently and a received withdrawal removes its open choices', async () => {
    const s = await scenario();
    const { a, b, phone, laptop, memberKey, nodeKey } = s;
    let discovery: ConnectDiscovery | undefined;
    try {
        const { channel, profile, owner, devices, link, signal } = await enrollBrowser(s);
        expect(devices).not.toContain(nodeKey);
        const { admission, ownerKey } = link;
        await owner.grant(a.file, admission, true, lookupProtocol);
        const allowed = (await sendAccess(ownerKey, phone))!;
        await (await a.direct()).grant(a.file, admission, false);
        const withdrawn = (await sendAccess(ownerKey, phone))!;
        a.lease.abort();
        await b.activate();
        const install = (packet: typeof allowed) => receiveAccess(memberKey, laptop, packet, () => true, () => b.file.id);
        await install(allowed);
        const entry = b.file.db.createEntry(b.file.db.getDefaultGroup());
        let reads = 0, prompts = 0, deliveries = 0;
        const password = ProtectedValue.fromString('synthetic');
        const read = password.getBinary.bind(password);
        password.getBinary = () => { reads++; return read(); };
        entry.fields.set('URL', testOrigin + '/connect/demo.html');
        entry.fields.set('UserName', 'demo');
        entry.fields.set('Title', 'Site');
        entry.fields.set('Password', password);
        const server = Promise.allSettled([serveKdbxLookup(await b.direct(), admission, signal, {
            name: file => file.id, async confirm() { prompts++; return true; }
        })]);
        const listed = Promise.withResolvers<void>(), removed = Promise.withResolvers<void>();
        discovery = new ConnectDiscovery({
            ...channel, profile, signal, providers: devices, origin: testOrigin, current: () => true,
            timeoutMs: 1500, async deliver() { deliveries++; },
            onChange({ sources }) {
                const source = sources.find(item => item.provider.id === memberKey);
                if (source?.matches.length) listed.resolve();
                if (source?.status === 'unavailable') removed.resolve();
            }
        });
        const scan = discovery.refresh();
        await listed.promise;
        const rows = discovery.snapshot.sources.flatMap(source => source.matches);
        expect(rows.map(row => row.provider.id)).toEqual([memberKey]);
        await install(withdrawn);
        await Promise.all([removed.promise, server]);
        expect(discovery.snapshot.sources.flatMap(source => source.matches)).toEqual([]);
        await expect(discovery.requestFill(rows[0])).rejects.toThrow();
        expect([reads, prompts, deliveries]).toEqual([0, 0, 0]);
        discovery.close();
        await scan;
    } finally {
        discovery?.close();
        s.close();
    }
});

// The network owner is disconnected during the entire session. The delayed withdrawal
// represents the first time the serving member could learn about an offline change.
for (const when of ['offline', 'query', 'selection', 'approval', 'dispatch'] as const) {
    test('restricted browser uses a signed member session · withdrawal at ' + when, async () => {
        const s = await scenario();
        const { a, b, memberKey, laptop, phone } = s;
        try {
            const { owner, channel, profile, link, signal } = await enrollBrowser(s);
            const { admission, ownerKey } = link;
            await owner.grant(a.file, admission, true, lookupProtocol);
            const allowed = (await sendAccess(ownerKey, phone))!;
            await (await a.direct()).grant(a.file, admission, false);
            const revoked = (await sendAccess(ownerKey, phone))!;
            a.lease.abort();
            await b.activate();
            const install = (packet: typeof allowed) => receiveAccess(memberKey, laptop, packet, () => true, () => b.file.id);
            await install(allowed);
            const member = await b.direct();
            let reads = 0, approvals = 0, delivered = 0, rows = 0, finds = 0;
            let cancelled = false;
            const sent: string[] = [];
            const open = bus.transport.open;
            bus.transport.open = (...args) => {
                const port = open(...args);
                const send = port.send;
                port.send = async (frame, body, authorize) => {
                    const op = frame[3] === lookupProtocol && frame[4];
                    if (op === 'result' && when === 'dispatch') await install(revoked);
                    await send(frame, body, authorize);
                    if (op) sent.push(op);
                };
                return port;
            };
            const server = serveAppLookup(member, admission, signal, async (file, request, active) => {
                finds++;
                expect(file).toBe(b.file);
                expect(request.origin).toBe(testOrigin);
                if (when === 'query') await install(revoked);
                return [{
                    metadata: { title: 'Synthetic', vaultName: 'Demo', username: 'demo',
                        vaultRef: nonce(), entryRef: nonce(), versionRef: nonce() },
                    async approve() {
                        approvals++;
                        if (when === 'approval') {
                            await install(revoked);
                            cancelled = active.aborted;
                        }
                        return {
                            current: () => true,
                            read() { reads++; return { username: 'demo', password: 'fixture' }; }
                        };
                    }
                }];
            });
            const browser = withLookupClient({
                ...channel, profile, signal, origin: testOrigin, provider: { id: memberKey, name: 'Phone' },
                timeoutMs: 2500, current: () => true, async deliver() { delivered++; }
            }, async client => {
                const choices = await client.query(testOrigin);
                rows = choices.length;
                if (when === 'selection') await install(revoked);
                return client.requestFill(choices[0]);
            });
            const outcomes = await Promise.allSettled([server, browser]);
            expect(finds).toBe(1);
            expect(rows).toBe(when === 'query' ? 0 : 1);
            expect(approvals).toBe(when === 'query' || when === 'selection' ? 0 : 1);
            expect(reads).toBe(when === 'offline' || when === 'dispatch' ? 1 : 0);
            expect(cancelled).toBe(when === 'approval');
            if (when === 'offline') {
                expect(outcomes).toEqual([{ status: 'fulfilled', value: undefined }, { status: 'fulfilled', value: 'filled' }]);
                expect(delivered).toBe(1);
                await install(revoked);
            } else {
                expect(outcomes.map(o => o.status)).toEqual(['rejected', 'rejected']);
                expect(sent).not.toContain('result');
                expect(delivered).toBe(0);
            }
            await install(allowed);
            await expect((await b.direct()).lookup(admission, signal)).rejects.toThrow();
        } finally { s.close(); }
    });
}
