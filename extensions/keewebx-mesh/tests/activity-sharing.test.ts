import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { maxBytes } from '@keewebx/p2p/transport';
import { offerId } from '@keewebx/sync/catalog';
import { signRevision } from '@keewebx/sync/revision';
import type { Device, Peer, VaultState } from '../store';
import { activityByteLimit, activityLimit, authoredVersion, type Activity } from '../revisions/activity';
import { canOfferHistory, decodeHistory, encodeHistory } from '../revisions/activity-sharing';

const vaultId = nonce();
const author = await identity(await generateIdentity());
const bytes = new Uint8Array([1, 2, 3]).buffer;

function chain(length: number): Activity[] {
    let head = nonce();
    return Array.from({ length }, (_, i) => {
        const row: Activity = { head, prior: nonce(), size: 1, recorded: 1000 + i, kind: 'edit' };
        head = row.prior;
        return row;
    });
}

test('a remote edit retains its verified author without attributing other versions to the sender', async () => {
    const origin = await authoredVersion(vaultId, bytes, async () => author);
    const rows = chain(3);
    rows[0] = { ...rows[0], head: origin.contentHash, origin };
    rows[1].kind = 'receive';
    rows[2].kind = 'merge';
    const incoming = await decodeHistory(vaultId, rows[0].head, encodeHistory(vaultId, rows));
    // Clock order disagrees with commit order, and the earlier author is unknown.
    expect(incoming).toEqual([{ ...rows[0], kind: 'receive' }, rows[1], rows[2]]);
    expect(incoming[0].origin?.deviceId).toEqual(author.publicKey);
    expect(incoming[1].origin).toBeUndefined();
    expect(rows[0].kind).toBe('edit');
});

test('a manifest belongs to one vault and its confirmed head', async () => {
    const rows = chain(2);
    const manifest = encodeHistory(vaultId, rows);
    await expect(decodeHistory(nonce(), rows[0].head, manifest)).rejects.toThrow();
    await expect(decodeHistory(vaultId, rows[1].head, manifest)).rejects.toThrow();
    await expect(decodeHistory(vaultId, rows[0].head, manifest.slice(0, -1))).rejects.toThrow();
    await expect(decodeHistory(vaultId, rows[0].head, encodeHistory(vaultId, []))).rejects.toThrow();
    // JSON still parses with trailing spaces. The wire size alone must reject it.
    const padded = new Uint8Array(65537).fill(0x20);
    padded.set(new Uint8Array(manifest));
    await expect(decodeHistory(vaultId, rows[0].head, padded.buffer)).rejects.toThrow();
});

test('an origin must authenticate the exact version and vault, even on an older row', async () => {
    const origin = await authoredVersion(vaultId, bytes, async () => author);
    const otherVault = await authoredVersion(nonce(), bytes, async () => author);
    const otherHead = await authoredVersion(vaultId, bytes.slice(0, 1), async () => author);
    const invalidDate = await signRevision(author, { vaultId, parents: [], timestamp: 0 }, bytes);
    const [first, second] = chain(2);
    first.prior = origin.contentHash;
    second.head = origin.contentHash;
    for (const invalid of [otherVault, otherHead, invalidDate, { ...origin, signature: nonce() + nonce() }]) {
        const manifest = encodeHistory(vaultId, [first, { ...second, origin: invalid }]);
        await expect(decodeHistory(vaultId, first.head, manifest)).rejects.toThrow();
    }
});

test('history rejects gaps, self-links, invalid digests and malformed observations', async () => {
    const [first, second] = chain(2);
    for (const change of [
        { head: nonce() }, { prior: second.head }, { prior: 'invalid' },
        { size: 0 }, { size: -1 }, { size: 1.5 }, { size: maxBytes + 1 },
        { recorded: 0 }, { recorded: -1 }, { recorded: 1.5 }, { recorded: 8.64e15 + 1 }
    ]) {
        const manifest = encodeHistory(vaultId, [first, { ...second, ...change }]);
        await expect(decodeHistory(vaultId, first.head, manifest)).rejects.toThrow();
    }
});

test('enforce the version and cumulative byte limits without allocating snapshot payloads', async () => {
    const rows = chain(activityLimit + 1);
    const decode = (items: Activity[]) => decodeHistory(vaultId, items[0].head, encodeHistory(vaultId, items));
    expect(await decode(rows.slice(0, activityLimit))).toHaveLength(activityLimit);
    await expect(decode(rows)).rejects.toThrow();
    const large = chain(4);
    for (const row of large) row.size = activityByteLimit / 4;
    expect(await decode(large)).toHaveLength(4);
    large[3].size++;
    await expect(decode(large)).rejects.toThrow();
});

const networkId = nonce();
const member: Device = {
    key: (await identity(await generateIdentity())).publicKey, name: 'Tablet', kind: 'mobile', secret: nonce(),
    ownerKey: author.publicKey, networkId, admission: nonce(), roster: true
};
const link: Peer = {
    key: member.key, name: member.name, secret: nonce(), grantId: nonce(), scope: vaultId, head: nonce(), confirmed: 123
};
const grant = { key: member.key, id: await offerId(member, nonce()), sync: true } as const;
const historyShare = { vaultId, networkId, id: nonce() };
const record: VaultState = { peers: [{ ...link }], copyGrants: [grant], historyShare };

test('a live grant alone never authorizes history without a matching history grant', () => {
    const canOffer = (state: VaultState) => canOfferHistory(state, member, link, grant.id, vaultId);
    expect(canOffer(record)).toBe(true);
    expect(canOfferHistory(record, member, link, nonce(), vaultId)).toBe(false);
    expect(canOfferHistory(record, member, link, grant.id, nonce())).toBe(false);
    expect(canOffer({ ...record, historyShare: undefined })).toBe(false);
    for (const change of [{ vaultId: nonce() }, { networkId: nonce() }, { id: 'invalid' }]) {
        expect(canOffer({ ...record, historyShare: { ...historyShare, ...change } })).toBe(false);
    }
    for (const copyGrants of [[], [{ ...grant, id: nonce() }], [{ ...grant, key: author.publicKey }],
        [{ ...grant, sync: undefined }]]) {
        expect(canOffer({ ...record, copyGrants })).toBe(false);
    }
});

test('only the same active, confirmed grant can deliver history to a roster browser', () => {
    const canOffer = (device: Device, peers: Peer[]) =>
        canOfferHistory({ ...record, peers }, device, link, grant.id, vaultId);
    expect(canOffer(member, [])).toBe(false);
    for (const device of [{ ...member, roster: undefined }, { ...member, networkId: nonce() },
        { ...member, ownerKey: undefined }, { ...member, key: author.publicKey }]) {
        expect(canOffer(device, [link])).toBe(false);
    }
    expect(canOffer({ ...member, kind: 'headless' }, [link])).toBe(false);
    for (const change of [
        { key: author.publicKey }, { secret: nonce() }, { scope: nonce() }, { grantId: nonce() },
        { head: undefined }, { confirmed: undefined }, { paused: true }, { removed: true },
        { awaitingConsent: true }, { pending: bytes }, { source: { owner: nonce(), id: nonce() } }
    ]) {
        expect(canOffer(member, [{ ...link, ...change }])).toBe(false);
    }
});
