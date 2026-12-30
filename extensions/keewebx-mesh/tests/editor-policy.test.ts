import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { policyOrder, signEditorPolicy, verifyEditorPolicy } from '../editor-policy';

const device = () => generateIdentity().then(identity);
async function fixture() {
    const [owner, peer, admin] = await Promise.all([device(), device(), device()]);
    const member = { key: peer.publicKey, admission: nonce(), id: nonce() };
    const fields = { networkId: nonce(), ownerAdmission: nonce(), vault: nonce(), version: 1,
        members: [member, { key: admin.publicKey, admission: null, id: nonce() }] };
    return { owner, member, fields };
}

test('signing sorts an isolated snapshot, verification requires canonical order and freezes every level', async () => {
    const { owner, fields } = await fixture();
    fields.members.sort((a, b) => a.key > b.key ? -1 : 1);
    const signed = await signEditorPolicy(owner, fields);
    expect(signed.members).toEqual([...fields.members].reverse());
    const wire = structuredClone(signed);
    const pending = verifyEditorPolicy(wire);
    wire.members[0].id = nonce();
    const policy = await pending;
    expect(policy).toEqual(signed);
    for (const item of [policy, policy.members, ...policy.members]) expect(Object.isFrozen(item)).toBe(true);
    await expect(verifyEditorPolicy({ ...signed, members: fields.members })).rejects.toThrow();
});

test('signature covers every field and cannot be replayed from a different protocol', async () => {
    const { owner, member, fields } = await fixture();
    const signed = await signEditorPolicy(owner, { ...fields, members: [member] });
    const { networkId, ownerAdmission, vault, version } = fields;
    const { key, admission, id } = member;
    const other = new TextEncoder().encode(JSON.stringify(['kwx/device-roster/1',
        owner.publicKey, networkId, ownerAdmission, vault, version, [[key, admission, id]]]));
    for (const change of [{ networkId: nonce() }, { ownerAdmission: null }, { vault: nonce() }, { version: 2 },
        { signature: await owner.sign(other) }, { owner: fields.members[1].key }, { members: [] },
        { members: [{ ...member, id: nonce() }] }, { members: [{ ...member, admission: nonce() }] },
        { members: [{ ...member, key: fields.members[1].key }] }, { extra: true }]) {
        await expect(verifyEditorPolicy({ ...signed, ...change })).rejects.toThrow();
    }
});

test('rejects malformed or ambiguous grants before signing', async () => {
    const { owner, fields, member } = await fixture();
    const other = fields.members[1];
    for (const members of [[{ ...member, key: owner.publicKey }], [{ ...member, key: nonce() }],
        [{ ...member, admission: fields.ownerAdmission }], [{ ...member, id: 'bad' }],
        [member, { ...other, key: member.key }], [member, { ...other, id: member.id }],
        [other, { ...member, admission: null }], new Array(1), Array(65).fill(member)]) {
        await expect(signEditorPolicy(owner, { ...fields, members })).rejects.toThrow();
    }
    for (const version of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        await expect(signEditorPolicy(owner, { ...fields, version })).rejects.toThrow();
    }
    await expect(signEditorPolicy(owner, { ...fields, ownerAdmission: null })).rejects.toThrow();
});

test('ordering permits skipped versions, rejects rollback, divergent lists and changed authority', async () => {
    const { owner, fields } = await fixture();
    const first = await signEditorPolicy(owner, fields);
    const revoke = { ...fields, members: [] };
    const later = { ...revoke, version: 4 };
    const last = await signEditorPolicy(owner, later);
    expect(policyOrder(undefined, first)).toBe('newer');
    expect(policyOrder(first, await signEditorPolicy(owner, fields))).toBe('same');
    expect(policyOrder(first, last)).toBe('newer');
    expect(policyOrder(last, first)).toBe('stale');
    expect(policyOrder(first, await signEditorPolicy(owner, revoke))).toBe('fork');
    expect(policyOrder(first, await signEditorPolicy(await device(), later))).toBe('fork');
    for (const change of [{ networkId: nonce() }, { vault: nonce() }, { ownerAdmission: null }]) {
        expect(policyOrder(first, await signEditorPolicy(owner, { ...later, ...change }))).toBe('fork');
    }
});
