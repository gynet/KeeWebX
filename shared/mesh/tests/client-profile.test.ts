import { expect, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { issueDeviceRoster, joinDeviceNetwork, newerClientProfile, readDeviceNetwork, rosterClient,
    signClientProfile, vaultMembership, verifyClientProfile, verifyDeviceRoster, type ClientDetails } from '../src';
import { ConnectMembers, verifyConnectMember } from '../src/connect';
import { signer } from './network-fixture';

const browser: ClientDetails = { name: 'Firefox', clientType: 'web', version: '0.5.2-beta.12',
    capabilities: [], vapidPublicKey: null };

async function group() {
    const [owner, web, node, script] = await Promise.all([signer(), signer(), signer(), signer()]);
    const networkId = nonce(), ownerKey = owner.publicKey;
    const members = [
        { key: web.publicKey, admission: nonce(), name: 'Firefox' },
        { key: node.publicKey, admission: nonce(), name: 'Desktop', kind: 'headless' as const }
    ];
    const pin = { networkId, ownerKey };
    const roster = await verifyDeviceRoster(await issueDeviceRoster(owner, networkId, 1, members), pin);
    const network = joinDeviceNetwork(readDeviceNetwork(undefined), networkId, ownerKey, 'owner');
    const clients = new ConnectMembers(owner, () => ({ network, devices: members }));
    const link = { ...pin, clientKey: script.publicKey, admission: nonce(), origin: 'https://site.example' };
    const lease = await clients.admit(link, new AbortController().signal);
    const connect = await verifyConnectMember(lease.member, link);
    return { owner, web, node, script, roster, members, clients, connect, lease, link,
        user: rosterClient(roster, web.publicKey) };
}

test('the device model distinguishes two Firefox clients plus a PWA, an extension and Headless', async () => {
    const { owner, web, node, script, roster, clients, connect, user, link } = await group();
    const extension = await signer();
    const admission = { ...link, clientKey: extension.publicKey, admission: nonce() };
    const lease = await clients.admit(admission, new AbortController().signal);
    const chrome = await verifyConnectMember(lease.member, admission);
    const instances = [
        [owner, rosterClient(roster, owner.publicKey), 'iPhone', 'pwa'],
        [web, user, 'Firefox', 'web'],
        [script, connect, 'Firefox', 'userscript'],
        [extension, chrome, 'Chrome', 'extension'],
        [node, rosterClient(roster, node.publicKey), 'Mac mini', 'headless']
    ] as const;
    const rows = await Promise.all(instances.map(async ([me, binding, name, clientType]) => {
        const signed = await signClientProfile(me, binding, 1, { ...browser, name, clientType });
        const profile = await verifyClientProfile(signed, binding);
        return { key: binding.clientKey, type: profile.clientType, role: binding.role };
    }));
    expect(new Set(rows.map(row => row.key)).size).toBe(5);
    expect(rows.map(row => [row.type, row.role])).toEqual([
        ['pwa', 'owner'], ['web', 'member'], ['userscript', 'connect'],
        ['extension', 'connect'], ['headless', 'headless']
    ]);
    clients.revoke(connect);
    expect(lease.permits(extension.publicKey, admission.origin)).toBe(true);
    expect(rosterClient(roster, web.publicKey)).toEqual(user);
});

test('client instances on one browser have independent keys, roles, scopes and lifetimes', async () => {
    const { web, script, user, clients, connect, roster, lease, link } = await group();
    const normal = await signClientProfile(web, user, 1, browser);
    const restricted = await signClientProfile(script, connect, 1, { ...browser, clientType: 'userscript' });
    expect(user.role).toBe('member');
    expect(connect.role).toBe('connect');
    expect(normal.name).toBe(restricted.name);
    expect(JSON.stringify(restricted)).not.toContain(link.origin);
    expect(() => rosterClient(roster, script.publicKey)).toThrow();
    await expect(verifyClientProfile(restricted, user)).rejects.toThrow();
    await expect(verifyClientProfile(normal, connect)).rejects.toThrow();
    await expect(verifyClientProfile(restricted, { ...connect, origin: 'urn:keewebx:connect:sites:1' })).rejects.toThrow();
    await expect(signClientProfile(web, connect, 1, browser)).rejects.toThrow();
    await expect(signClientProfile(script, connect, 2, browser)).rejects.toThrow();
    expect(await verifyClientProfile(restricted, connect)).toEqual(restricted);
    clients.revoke(connect);
    expect(lease.permits(script.publicKey, link.origin)).toBe(false);
    expect(await verifyClientProfile(normal, user)).toEqual(normal);
    const next = { ...link, admission: nonce(), origin: 'urn:keewebx:connect:sites:1' };
    const replacement = await clients.admit(next, new AbortController().signal);
    const rejoined = await verifyConnectMember(replacement.member, next);
    await expect(verifyClientProfile(restricted, rejoined)).rejects.toThrow();
    expect((await signClientProfile(script, rejoined, 1, { ...browser, clientType: 'extension' })).revision).toBe(1);
});

test('only the current admission can publish metadata, independently of roster version', async () => {
    const { owner, roster, user, members, web } = await group();
    expect(() => rosterClient(structuredClone(roster), web.publicKey)).toThrow('unverified');
    const first = await signClientProfile(web, user, 1, browser);
    const same = await signClientProfile(web, user, 1, browser);
    const fork = await signClientProfile(web, user, 1, { ...browser, name: 'Another name' });
    const newer = await signClientProfile(web, user, 7, { ...browser, clientType: 'pwa' });
    expect(newerClientProfile(first, same)).toBe(false);
    expect(() => newerClientProfile(first, fork)).toThrow('fork');
    expect(newerClientProfile(first, newer)).toBe(true);
    expect(newerClientProfile(newer, first)).toBe(false);
    const modify = (version: number, list: typeof members) => issueDeviceRoster(owner, roster.networkId, version, list);
    const retained = rosterClient(await modify(2, members), web.publicKey);
    expect(await verifyClientProfile(first, retained)).toEqual(first);
    const removed = await modify(3, [members[1]]);
    expect(() => rosterClient(removed, web.publicKey)).toThrow();
    const next = rosterClient(await modify(4, [{ ...members[0], admission: nonce() }]), web.publicKey);
    await expect(verifyClientProfile(first, next)).rejects.toThrow();
    expect(() => newerClientProfile(first, { ...first, admission: next.admission })).toThrow();
    await expect(verifyClientProfile(first, { ...user, ownerKey: (await signer()).publicKey })).rejects.toThrow();
    await expect(verifyClientProfile(first, { ...user, networkId: nonce() })).rejects.toThrow();
});

test('network ownership, capability hints and vault grants are independent', async () => {
    const { roster, owner, node, web, script, connect } = await group();
    const issuer = rosterClient(roster, owner.publicKey);
    expect(issuer.role).toBe('owner');
    expect(issuer.admission).toBeNull();
    const storage = rosterClient(roster, node.publicKey);
    expect(storage.role).toBe('headless');
    await expect(signClientProfile(node, storage, 1, browser)).rejects.toThrow();
    const push = (await signer()).publicKey;
    const hint: ClientDetails = { ...browser, capabilities: ['push.send.v1'], vapidPublicKey: push };
    for (const [me, binding, info] of [
        [owner, issuer, hint], [node, storage, { ...hint, clientType: 'headless' }],
        [script, connect, { ...hint, clientType: 'userscript' }]
    ] as const) {
        const metadata = await signClientProfile(me, binding, 1, info);
        expect(await verifyClientProfile(JSON.parse(JSON.stringify(metadata)), binding)).toEqual(metadata);
    }
    const vault = vaultMembership(nonce(), web.publicKey, null);
    await expect(vault.issue(owner, [])).rejects.toThrow();
    const acl = await vault.issue(web, [{ ...await vault.prove(node), capabilities: ['storage-only'] }]);
    acl.guard(web.publicKey)('manage');
    for (const key of [owner.publicKey, script.publicKey]) expect(() => acl.guard(key)).toThrow();
    const guard = acl.guard(node.publicKey);
    guard('storage-only');
    expect(() => guard('read')).toThrow();
    await vault.issue(web, []);
    expect(() => guard('storage-only')).toThrow();
});

test('rejects tampering, role injection, secrets, bad revisions and noncanonical metadata', async () => {
    const { user, web } = await group();
    const signed = await signClientProfile(web, user, 1, browser);
    for (const patch of [
        { name: 'Changed' }, { role: 'owner' }, { protocol: 2 }, { revision: 2 }, { clientType: 'headless' },
        { capabilities: ['push.receive.v1'] }, { endpoint: 'https://test.invalid' }, { version: null },
        { admission: nonce() }, { signature: '0'.repeat(128) }
    ]) await expect(verifyClientProfile({ ...signed, ...patch }, user)).rejects.toThrow();
    for (const revision of [0, 1.5, -1, 2 ** 53]) {
        await expect(signClientProfile(web, user, revision, browser)).rejects.toThrow();
    }
    for (const patch of [
        { role: 'owner' }, { auth: nonce() }, { name: 'a'.repeat(51) }, { name: 'a\u202eb' },
        { capabilities: ['read'] }, { capabilities: ['push.receive.v1', 'push.receive.v1'] },
        { capabilities: ['push.send.v1'] }, { capabilities: ['push.send.v1'], vapidPublicKey: web.publicKey },
        { capabilities: ['push.send.v1'], vapidPublicKey: '04' + '0'.repeat(128) },
        { vapidPublicKey: (await signer()).publicKey }
    ]) await expect(signClientProfile(web, user, 2, { ...browser, ...patch } as ClientDetails)).rejects.toThrow();
});

test('validation snapshots inputs before awaiting signature verification', async () => {
    const { web, user } = await group();
    const signed = await signClientProfile(web, user, 1, { ...browser, capabilities: ['push.receive.v1'] });
    const wire = structuredClone(signed);
    const pending = verifyClientProfile(wire, user);
    Object.assign(wire, { name: 'After', capabilities: [] });
    const result = await pending;
    expect(result).toEqual(signed);
    expect(Object.isFrozen(result.capabilities)).toBe(true);
    expect(Object.isFrozen(result)).toBe(true);
});
