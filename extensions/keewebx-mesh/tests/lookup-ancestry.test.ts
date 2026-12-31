import { expect, mock, spyOn, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { revisionGraph, signRevision, type VaultRevision } from '@keewebx/sync/revision';

const vaultId = nonce();
const fileId = 'local-file';
const db = {} as IDBDatabase;
const current = () => {};
const unknown = { ancestors: [], complete: false };
const author = await identity(await generateIdentity());
function version(value: number, parents: VaultRevision[] = [], timestamp = 1) {
    return signRevision(author, {
        vaultId, timestamp, parents: parents.map(row => row.revisionId)
    }, Uint8Array.of(value).buffer);
}

// Substitute only the database read. The local graph still verifies the
// signatures, resolves revision IDs and marks incomplete paths as pending.
const transaction = await import('../revisions/transaction');
const read = mock(async (): Promise<VaultRevision[]> => []);
mock.module('../store', () => ({ cacheDb: async () => db }));
mock.module('../revisions/transaction', () => ({ ...transaction, fileTransaction: read }));
const snapshots = await import('../revisions/snapshots');
const { lookupAncestry } = await import('../lookup-ancestry');

function lookup(rows: VaultRevision[], head: string) {
    read.mockResolvedValueOnce(rows);
    return lookupAncestry(fileId, vaultId, head, current);
}

test('the pinned ciphertext selects its own branch despite clock skew and newer saved versions', async () => {
    const root = await version(1, [], 900);
    const left = await version(2, [root], 200);
    const right = await version(3, [root], 200);
    const merge = await version(4, [left, right], 1);
    const other = await version(5, [], 1000);
    const rows = [right, merge, other, root, left];
    expect(await lookup(rows, left.contentHash)).toEqual({ ancestors: [root.contentHash], complete: true, superseded: true });
    expect(read.mock.calls.at(-1)?.slice(0, 4)).toEqual([db, fileId, 'readonly', current]);
    expect(await lookup(rows, root.contentHash)).toEqual({ ancestors: [], complete: true, superseded: true });
    expect(await lookup(rows, nonce())).toEqual(unknown);

    const merged = await lookup(rows, merge.contentHash);
    expect(merged.complete).toBe(true);
    expect(merged.superseded).toBe(false);
    expect([...merged.ancestors].sort()).toEqual([left.contentHash, right.contentHash, root.contentHash].sort());
});

test('ambiguous ciphertext at the head or an ancestor gives no evidence', async () => {
    const root = await version(1);
    const child = await version(2, [root]);
    const replay = await version(1, [], 2);
    const rows = [root, child, replay];
    expect(await lookup(rows, root.contentHash)).toEqual(unknown);
    expect(await lookup(rows, child.contentHash)).toEqual(unknown);
});

test('a missing merge parent or an invalid signature discards the entire path', async () => {
    const root = await version(1);
    const other = await version(2);
    const merge = await version(3, [root, other]);
    const tip = await version(4, [merge]);
    expect(await lookup([root, merge, tip], tip.contentHash)).toEqual(unknown);
    const damaged = { ...other, signature: '0'.repeat(128) };
    expect(await lookup([root, damaged, merge, tip], tip.contentHash)).toEqual(unknown);
});

test('a cycle in a malformed graph cannot count as a shared ancestor', async () => {
    const root = await version(1);
    const tip = await version(2, [root]);
    const graph = await revisionGraph(vaultId, [root, tip]);
    const readGraph = spyOn(snapshots, 'localVersionGraph').mockResolvedValueOnce({
        ...graph, revisions: [{ ...root, parents: [tip.revisionId] }, tip]
    });
    try {
        expect(await lookupAncestry(fileId, vaultId, tip.contentHash, current)).toEqual(unknown);
        expect(readGraph).toHaveBeenCalledTimes(1);
    } finally {
        readGraph.mockRestore();
    }
});

test('only the nearest 32 ancestors of a long chain are returned, with truncation marked incomplete', async () => {
    const rows = [await version(0)];
    for (let i = 1; i <= 33; i++) rows.push(await version(i, [rows[i - 1]]));
    const hashes = rows.map(row => row.contentHash);
    expect(await lookup(rows, hashes[32])).toEqual({ ancestors: hashes.slice(0, 32).reverse(), complete: true, superseded: true });
    expect(await lookup(rows, hashes[33])).toEqual({ ancestors: hashes.slice(1, 33).reverse(), complete: false, superseded: false });
});

test('a failed read leaves ancestry unknown while session cancellation still propagates', async () => {
    read.mockRejectedValueOnce(Error('missing payload'));
    expect(await lookupAncestry(fileId, vaultId, nonce(), current)).toEqual(unknown);
    let active = true;
    read.mockImplementationOnce(async () => {
        active = false;
        throw Error('missing payload');
    });
    await expect(lookupAncestry(fileId, vaultId, nonce(), () => {
        if (!active) throw Error('locked');
    })).rejects.toThrow('locked');
});
