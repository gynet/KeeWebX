import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { joinDeviceNetwork, readDeviceNetwork, beginNetworkExit, issueDeviceRoster, vaultMembership } from '../src';
import { ConnectMembers, verifyConnectMember } from '../src/connect';

const origin = 'https://login.example.test';
async function setup() {
    const [owner, client] = await Promise.all([generateIdentity().then(identity), generateIdentity().then(identity)]);
    const input = { networkId: nonce(), ownerKey: owner.publicKey, clientKey: client.publicKey, admission: nonce(), origin };
    const directory = { network: joinDeviceNetwork(readDeviceNetwork(undefined), input.networkId, owner.publicKey, 'owner'),
        devices: [] as { key: string }[] };
    const members = new ConnectMembers(owner, () => directory);
    return { owner, client, input, directory, members, signal: new AbortController().signal };
}

test('restricted members have no regular roster entry, vault membership or backup rights', async () => {
    const { members, input, signal, owner, directory } = await setup();
    const wire = { ...input, secret: nonce() };
    const lease = await members.admit(wire, signal);
    expect(lease.member).not.toHaveProperty('secret');
    await verifyConnectMember(lease.member, input);
    expect(lease.permits(input.clientKey, origin)).toBe(true);
    expect(directory.devices).toHaveLength(0);
    expect((await issueDeviceRoster(owner, input.networkId, 1, [])).members).toEqual([]);
    const vault = await vaultMembership(nonce(), owner.publicKey, null).issue(owner, []);
    expect(() => vault.guard(input.clientKey)).toThrow();
    for (const site of [origin + ':8443', 'https://www.login.example.test', 'http://login.example.test',
        'https://login.example.test.invalid', 'https://example.test', origin + '/']) {
        expect(lease.permits(input.clientKey, site)).toBe(false);
    }
    expect(lease.permits(owner.publicKey, origin)).toBe(false);
});

test('identity, site, admission and role cannot be changed on a signed record', async () => {
    const { members, input, signal } = await setup();
    const { member } = await members.admit(input, signal);
    for (const patch of [{ admission: nonce() }, { networkId: nonce() }, { origin: 'https://different.example' },
        { permission: 'read' }, { role: 'member' }, { backup: true }, { clientKey: '04' + '3'.repeat(128) }]) {
        const changed = { ...member, ...patch } as typeof member;
        await expect(verifyConnectMember(changed, changed)).rejects.toThrow();
    }
});

test('site grants cannot be relabeled as a browser grant or downgraded to a single-site lease', async () => {
    const scope = 'urn:keewebx:connect:sites:1';
    for (const [from, to] of [[origin, scope], [scope, origin]]) {
        const { members, input, signal } = await setup();
        const lease = await members.admit({ ...input, origin: from }, signal);
        await verifyConnectMember(lease.member, { ...input, origin: from });
        const changed = { ...lease.member, origin: to };
        await expect(verifyConnectMember(changed, changed)).rejects.toThrow();
        expect(lease.permits(input.clientKey, from)).toBe(true);
        expect(lease.permits(input.clientKey, to)).toBe(false);
    }
    for (const value of ['*', scope + '/', 'urn:keewebx:connect:sites:2']) {
        const { members, input, signal } = await setup();
        await expect(members.admit({ ...input, origin: value }, signal)).rejects.toThrow();
    }
});

test('only the active owner may admit a separate, newly paired key', async () => {
    const { input, members, signal, owner, client, directory } = await setup();
    expect(() => new ConnectMembers(client, () => directory)).toThrow();
    expect(() => new ConnectMembers(owner, () => ({ ...directory, network:
        joinDeviceNetwork(readDeviceNetwork(undefined), input.networkId, owner.publicKey, 'member') }))).toThrow();
    for (const patch of [{ networkId: nonce() }, { ownerKey: client.publicKey }, { clientKey: owner.publicKey },
        { origin: 'http://example.test' }, { origin: origin + '/path' }]) {
        await expect(members.admit({ ...input, ...patch }, signal)).rejects.toThrow();
    }
    directory.devices.push({ key: client.publicKey });
    await expect(members.admit(input, signal)).rejects.toThrow();
});

test('revocation aborts existing operations and neither signatures nor old admissions reactivate them', async () => {
    const { members, input, signal } = await setup();
    const first = await members.admit(input, signal);
    expect(members.revoke(first.member)).toBe(true);
    expect(first.signal.aborted).toBe(true);
    await verifyConnectMember(first.member, input);
    await expect(members.admit(first.member, signal)).rejects.toThrow();
    const second = await members.admit({ ...input, admission: nonce() }, signal);
    expect(members.revoke(first.member)).toBe(false);
    expect(first.permits(input.clientKey, origin)).toBe(false);
    expect(second.permits(input.clientKey, origin)).toBe(true);
    members.close();
    expect(second.signal.aborted).toBe(true);
    await expect(members.admit({ ...input, admission: nonce() }, signal)).rejects.toThrow();
});

test('leaving, losing ownership and competing admissions invalidate stale decisions', async () => {
    const { input, members, signal, directory } = await setup();
    const pending = members.admit(input, signal);
    directory.network = beginNetworkExit(directory.network);
    await expect(pending).rejects.toThrow();
    const fresh = await setup();
    const concurrent = await Promise.allSettled([fresh.members.admit(fresh.input, signal),
        fresh.members.admit({ ...fresh.input, admission: nonce() }, signal)]);
    const winners = concurrent.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
    expect(winners.length).toBe(1);
    fresh.directory.network = beginNetworkExit(fresh.directory.network);
    expect(winners[0].permits(fresh.input.clientKey, origin)).toBe(false);
    expect(winners[0].signal.aborted).toBe(true);
});
