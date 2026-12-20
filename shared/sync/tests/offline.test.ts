import { expect, mock, test } from 'bun:test';
import { encode, generateIdentity, hash, identity, nonce, verify } from '@keewebx/crypto';
import { issueDeviceRoster } from '@keewebx/mesh';
import { offerId } from '../src/catalog';
import { decodeOffline, encodeOffline, signMemberEdit, signOfflineGrant, verifyMemberEdit, verifyMemberTip, verifyOfflineGrant, type OfflineGrant } from '../src/offline';

const device = () => generateIdentity().then(identity);
const [admin, owner, node, recipient] = await Promise.all([device(), device(), device(), device()]);
const networkId = nonce();
const list = await issueDeviceRoster(admin, networkId, 4, [
    { key: owner.publicKey, admission: nonce(), name: 'Desktop' },
    { key: node.publicKey, admission: nonce(), name: 'Backup', kind: 'headless' },
    { key: recipient.publicKey, admission: nonce(), name: 'Phone' }
]);
const root = nonce();
const input = {
    networkId, roster: list.signature, node: node.publicKey, recipient: recipient.publicKey,
    sourceId: await offerId({ key: node.publicKey, secret: nonce() }, root),
    id: await offerId({ key: recipient.publicKey, secret: nonce() }, root),
    name: '私人资料 🔑', head: await hash(Uint8Array.of(0x12, 0x34).buffer)
};

test('one vault owner signs one snapshot for one recipient independently of the network owner', async () => {
    const grant = await signOfflineGrant(owner, input);
    expect(grant.owner).toBe(owner.publicKey);
    expect(grant.owner).not.toBe(list.ownerKey);
    expect(grant.sourceId).not.toBe(grant.id);
    expect(Object.isFrozen(grant)).toBe(true);
    const { networkId, roster, node, recipient, sourceId, id, name, head } = input;
    await verify(owner.publicKey, encode('kwx/offline-grant/1', networkId, roster, owner.publicKey, node,
        recipient, sourceId, id, name, head), grant.signature);
    const reversed = Object.fromEntries(Object.entries(grant).reverse());
    const copy = await verifyOfflineGrant(decodeOffline(encodeOffline(reversed)));
    expect(copy).toStrictEqual(grant);
    expect(Object.isFrozen(copy)).toBe(true);
    expect(JSON.stringify(copy)).not.toContain(root);
});

test('a change to any signed field invalidates the grant, including another valid roster or recipient', async () => {
    const grant = await signOfflineGrant(owner, input);
    const next = await issueDeviceRoster(admin, networkId, 5, list.members);
    const replacements: OfflineGrant = {
        networkId: nonce(), roster: next.signature, owner: admin.publicKey, node: admin.publicKey,
        recipient: admin.publicKey, sourceId: nonce(), id: nonce(), name: 'A different vault',
        head: nonce(), signature: next.signature
    };
    for (const [key, value] of Object.entries(replacements)) {
        await expect(verifyOfflineGrant({ ...grant, [key]: value })).rejects.toThrow('signature');
    }
    await expect(signOfflineGrant({ publicKey: owner.publicKey, sign: node.sign }, input)).rejects.toThrow('signature');
});

test('signing and verifying detach the request from mutable caller objects before yielding', async () => {
    const draft = { ...input };
    const signing = signOfflineGrant(owner, draft);
    draft.recipient = admin.publicKey;
    const signed = await signing;
    expect(signed.recipient).toBe(input.recipient);
    const received = { ...signed };
    const verifying = verifyOfflineGrant(received);
    received.head = nonce();
    const copy = await verifying;
    expect(copy).toStrictEqual(signed);
    expect(copy).not.toBe(received);
});

test('invalid fields and overlapping identities fail before the signer is called', async () => {
    const sign = mock(owner.sign);
    const signer = { publicKey: owner.publicKey, sign };
    const grant = await signOfflineGrant(owner, input);
    for (const change of [
        { networkId: 'A'.repeat(64) }, { roster: nonce() }, { roster: 'A'.repeat(128) },
        { node: owner.publicKey }, { recipient: owner.publicKey }, { recipient: node.publicKey },
        { node: '02' + '0'.repeat(128) }, { recipient: '04' + 'a'.repeat(127) },
        { sourceId: '' }, { id: 'A'.repeat(64) }, { head: nonce() + '0' },
        { name: ' ' }, { name: 'path/vault' }, { name: 'vault\u202e' }, { name: 'x'.repeat(121) }
    ]) {
        await expect(signOfflineGrant(signer, { ...input, ...change })).rejects.toThrow();
        await expect(verifyOfflineGrant({ ...grant, ...change })).rejects.toThrow();
    }
    expect(sign).not.toHaveBeenCalled();
});

test('unknown fields, inherited values, accessors and bundled grants cannot accompany a grant', async () => {
    const grant = await signOfflineGrant(owner, input);
    const another = await signOfflineGrant(owner, { ...input, recipient: admin.publicKey });
    const getter = mock(() => grant.recipient);
    const accessor = Object.defineProperty({ ...grant }, 'recipient', { get: getter, enumerable: true });
    const hidden = Object.defineProperty({ ...grant }, 'extra', { value: another });
    const { signature, ...body } = grant;
    for (const bad of [null, [], [grant, another], { ...grant, another }, hidden, accessor,
        Object.assign(Object.create({ signature }), body), { ...grant, signature: 'A'.repeat(128) },
        { ...grant, name: ['private'] }, { ...grant, recipient: undefined }]) {
        await expect(verifyOfflineGrant(bad)).rejects.toThrow();
    }
    expect(getter).not.toHaveBeenCalled();
});

test('the 512 KiB limit counts UTF-8 bytes including the JSON envelope', () => {
    const limit = 512 * 1024;
    const exact = 'é'.repeat((limit - 2) / 2);
    const bytes = encodeOffline(exact);
    expect(bytes.byteLength).toBe(limit);
    expect(decodeOffline(bytes)).toBe(exact);
    for (const invalid of [exact + 'x', 'x'.repeat(limit)]) {
        expect(() => encodeOffline(invalid)).toThrow('offline size');
    }
    for (const invalid of [undefined, new ArrayBuffer(0), new ArrayBuffer(limit + 1)]) {
        expect(() => decodeOffline(invalid)).toThrow('offline size');
    }
});

test('invalid UTF-8, malformed JSON and invalid encoder inputs never echo private content', () => {
    const utf8 = (value: string) => new TextEncoder().encode(value).buffer;
    for (const bytes of [
        utf8('\ufeff{}'), utf8('{"name":private-name}'), utf8('[] 0'), Uint8Array.of(34, 0xff, 34).buffer
    ]) expect(() => decodeOffline(bytes)).toThrow(/^offline encoding$/);
    for (const value of [undefined, 1n, { toJSON() { throw Error('private-name'); } }]) {
        expect(() => encodeOffline(value)).toThrow(/^offline encoding$/);
    }
    expect(decodeOffline(encodeOffline({ grants: [] }))).toStrictEqual({ grants: [] });
});

test('the network owner cannot turn a snapshot grant into a shared edit', async () => {
    const grant = await signOfflineGrant(owner, input, true);
    const { edits, ...legacy } = grant;
    expect(await verifyOfflineGrant(legacy)).toEqual(legacy);
    await expect(verifyMemberTip({ grant: legacy })).rejects.toThrow();
    const other = await signOfflineGrant(owner, { ...input, id: nonce(), head: nonce() }, true);
    await expect(verifyOfflineGrant({ ...other, edits })).rejects.toThrow();
    const manager = await signOfflineGrant(admin, input, true);
    const bytes = Uint8Array.of(7).buffer;
    const edit = await signMemberEdit(recipient, grant, input.head, bytes);
    await expect(verifyMemberTip({ grant: manager, author: grant, edit })).rejects.toThrow();
    await expect(verifyMemberTip({ grant: other, author: grant, edit })).rejects.toThrow();
    await expect(verifyMemberTip({ grant, author: legacy, edit })).rejects.toThrow();
});

test('an edit is bound to its member, vault, network, node, parent and content', async () => {
    const grant = await signOfflineGrant(owner, input, true);
    const bytes = Uint8Array.of(7).buffer;
    const edit = await signMemberEdit(recipient, grant, grant.head, bytes);
    await verifyMemberEdit(grant, edit, bytes);
    expect(await verifyMemberTip({ grant, author: grant, edit })).toEqual({ grant, author: grant, edit });
    for (const change of [{ networkId: nonce() }, { owner: admin.publicKey }, { recipient: admin.publicKey },
        { node: admin.publicKey }, { id: nonce() }, { sourceId: nonce() }]) {
        await expect(verifyMemberEdit({ ...grant, ...change }, edit, bytes)).rejects.toThrow();
    }
    await expect(verifyMemberEdit(grant, { ...edit, base: nonce() }, bytes)).rejects.toThrow();
    await expect(verifyMemberEdit(grant, edit, Uint8Array.of(6).buffer)).rejects.toThrow();
    await expect(signMemberEdit(admin, grant, grant.head, bytes)).rejects.toThrow();
    await expect(signMemberEdit(recipient, grant, edit.head, bytes)).rejects.toThrow();
    await expect(signMemberEdit(recipient, grant, grant.head, new ArrayBuffer(0))).rejects.toThrow();
});
