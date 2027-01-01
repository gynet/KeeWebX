import { expect, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { authorizeProfileRelay, issueDeviceRoster, joinDeviceNetwork, newerClientProfile, readDeviceNetwork, rosterClient,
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

test('a partitioned roster converges via bounded original signatures and skips unavailable introductions', async () => {
    const { profileDelta, readProfileDelta, maxProfileUpdates, withProfileDelta } = await import('../src');
    const owner = await signer(), networkId = nonce();
    const clients = await Promise.all(Array.from({ length: 15 }, () => signer()));
    const roster = await issueDeviceRoster(owner, networkId, 2,
        clients.map(c => ({ key: c.publicKey, name: '', admission: nonce() })));
    const [a, b, unavailable] = clients.map(c => c.publicKey);
    const signed = await Promise.all([owner, ...clients].map(async c =>
        authorizeProfileRelay(c, roster, await signClientProfile(c, rosterClient(roster, c.publicKey), 5, browser))));
    const source = new Map(signed.map(row => [row.profile.clientKey, row]));
    const target = new Map<string, typeof signed[number] | undefined>(
        signed.filter(p => p.profile.clientKey !== unavailable).map(p => [p.profile.clientKey, undefined]));
    const first = await profileDelta(roster, b, a, target);
    expect(first.updates).toEqual([]);
    const batch = await profileDelta(roster, a, b, source, first);
    expect(batch.updates).toHaveLength(maxProfileUpdates);
    const short = withProfileDelta({ mandatory: 'x'.repeat(62 * 1024) }, batch)!;
    expect(Buffer.byteLength(short)).toBeLessThanOrEqual(64 * 1024);
    expect(JSON.parse(short).profileDelta.updates.length).toBeLessThan(maxProfileUpdates);
    for (let round = 0; round < 3; round++) {
        const want = await profileDelta(roster, b, a, target);
        const page = await profileDelta(roster, a, b, source, want);
        const accepted = await readProfileDelta(roster, b, a, page);
        expect(accepted.updates.length).toBe(round === 0 ? 8 : round === 1 ? 6 : 0);
        for (const row of accepted.updates) {
            expect(row).toEqual(source.get(row.profile.clientKey)!);
            target.set(row.profile.clientKey, row);
        }
    }
    expect(target.get(b)).toBeUndefined();
    expect(target.has(unavailable)).toBe(false);
    expect(target.get(owner.publicKey)).toEqual(signed[0]);
    const update = await authorizeProfileRelay(owner, roster,
        await signClientProfile(owner, rosterClient(roster, owner.publicKey), 6, { ...browser, name: 'Changed' }));
    source.set(owner.publicKey, update);
    const one = await profileDelta(roster, a, b, source, await profileDelta(roster, b, a, target));
    expect(one.updates).toEqual([update]);
});

test('a profile cursor cannot import a Connect identity, an old admission, a forged row or a private field', async () => {
    const { readProfileDelta } = await import('../src');
    const { script, web, owner, node, members, roster, connect, user } = await group();
    const row = await authorizeProfileRelay(web, roster, await signClientProfile(web, user, 1, browser));
    const restricted = await signClientProfile(script, connect, 1, { ...browser, clientType: 'userscript' });
    const valid = { roster: roster.signature, revisions: [0, 0, 0], updates: [row] };
    const read = (input: unknown) => readProfileDelta(roster, owner.publicKey, node.publicKey, input);
    expect((await read(valid)).updates).toEqual([row]);
    for (const input of [
        { ...valid, updates: [restricted] }, { ...valid, updates: [row, row] },
        { ...valid, revisions: [0, -1, 0] }, { ...valid, updates: [{ ...row, profile: { ...row.profile, name: 'Forged' } }] },
        { ...valid, updates: [{ ...row, profile: { ...row.profile, endpoint: 'https://push.invalid/private' } }] },
        { ...valid, roster: nonce() }, { ...valid, updates: new Array(9).fill(row) }
    ]) await expect(read(input)).rejects.toThrow();
    await expect(readProfileDelta(roster, owner.publicKey, script.publicKey, valid)).rejects.toThrow();
    const rejoined = await issueDeviceRoster(owner, roster.networkId, 3,
        [{ ...members[0], admission: nonce() }, members[1]]);
    await expect(readProfileDelta(rejoined, owner.publicKey, node.publicKey,
        { ...valid, roster: rejoined.signature })).rejects.toThrow();
});

test('an owner key returning after a handoff cannot revive an old forwarding proof', async () => {
    const { readProfileDelta } = await import('../src');
    const { owner, web, node, roster, members } = await group();
    const profile = await signClientProfile(owner, rosterClient(roster, owner.publicKey), 50, browser);
    const old = await authorizeProfileRelay(owner, roster, profile);
    const returned = await issueDeviceRoster(owner, roster.networkId, roster.version + 2, members);
    const read = (row: typeof old) => readProfileDelta(returned, node.publicKey, web.publicKey,
        { roster: returned.signature, revisions: [0, 0, 0], updates: [row] });
    await expect(read(old)).rejects.toThrow();
    const current = await authorizeProfileRelay(owner, returned, profile);
    expect((await read(current)).updates).toEqual([current]);
});
