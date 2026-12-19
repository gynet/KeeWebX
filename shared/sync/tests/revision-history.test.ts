import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { revisionGraph, signRevision, type RevisionSnapshot, type RevisionStore } from '../src/revision';
import { completeLocalHistory } from '../src/revision-history';

const vault = nonce();
const active = () => {};

async function writer() {
    const author = await identity(await generateIdentity());
    return async (value: number, ...ancestors: RevisionSnapshot[]) => {
        const bytes = Uint8Array.of(value).buffer;
        const parents = ancestors.map(row => row.revision.revisionId);
        const revision = await signRevision(author, { vaultId: vault, parents, timestamp: value }, bytes);
        return { revision, bytes };
    };
}

async function chain() {
    const create = await writer();
    const root = await create(1);
    const middle = await create(2, root);
    return [root, middle, await create(3, middle)] as const;
}

function copy(...entries: RevisionSnapshot[]) {
    const versions = new Map(entries.map(row => [row.revision.revisionId, row]));
    const writes: string[] = [];
    const reads: string[] = [];
    const store: RevisionStore = {
        async list() { return [...versions.values()].map(row => row.revision); },
        async read(_, id) {
            reads.push(id);
            return versions.get(id);
        },
        async putIfAbsent(snapshot, guard) {
            guard();
            const id = snapshot.revision.revisionId;
            writes.push(id);
            if (!versions.has(id)) versions.set(id, snapshot);
        }
    };
    return { store, writes, reads };
}

test('leaving a history view stops a pending graph read before it reaches the next version', async () => {
    const [root, child] = await chain();
    let open = true;
    let visitedChild = false;
    const rows = [root.revision, child.revision];
    Object.defineProperty(rows, 1, { get() { visitedChild = true; return child.revision; } });
    const pending = revisionGraph(vault, rows, () => { if (!open) throw Error('view closed'); });
    open = false;
    await expect(pending).rejects.toThrow('view closed');
    expect(visitedChild).toBe(false);
});

test('an unavailable ancestor stays missing until a later copy supplies it', async () => {
    const [root, middle, tip] = await chain();
    const local = copy(tip);
    const gap = await completeLocalHistory(vault, local.store, copy(middle).store, active);
    expect(gap).toEqual({
        copied: [middle.revision.revisionId], heads: [], missing: [root.revision.revisionId],
        pending: [middle.revision.revisionId, tip.revision.revisionId].sort()
    });
    const source = copy(root, middle);
    expect(await completeLocalHistory(vault, local.store, source.store, active)).toEqual({
        copied: [root.revision.revisionId], heads: [tip.revision.revisionId], pending: [], missing: []
    });
    expect(source.reads).toEqual([root.revision.revisionId]);
});

test('partial replicas repair a merge through local gaps without losing concurrent edits', async () => {
    const [alice, bob, cara] = await Promise.all([writer(), writer(), writer()]);
    const root = await alice(1);
    const left = await alice(2, root), right = await bob(2, root);
    const merge = await alice(3, left, right);
    const a = await alice(4, merge), b = await bob(4, merge), c = await cara(4, merge);
    const id = (row: RevisionSnapshot) => row.revision.revisionId;
    const local = copy(a, b, right);

    // The first source lacks both parents. The local right branch links
    // the two gaps, so the root must precede the merge in the write order.
    const first = copy(merge, root);
    expect(await completeLocalHistory(vault, local.store, first.store, active)).toEqual({
        copied: [id(root), id(merge)], heads: [id(right)], missing: [id(left)],
        pending: [a, b, merge].map(id).sort()
    });

    // The local merge is still pending. Its other parent must be restored
    // before the third concurrent edit, without recopying any shared rows.
    const second = copy(c, merge, left, root);
    const heads = [a, b, c].map(id).sort();
    expect(await completeLocalHistory(vault, local.store, second.store, active)).toEqual({
        copied: [id(left), id(c)], heads, pending: [], missing: []
    });
    expect(second.reads).toEqual([id(left), id(c)]);
    const graph = await revisionGraph(vault, await local.store.list(vault));
    expect(graph.plan(id(a))).toEqual({ kind: 'merge', base: id(merge), parents: heads });
    expect((await completeLocalHistory(vault, local.store, first.store, active)).copied).toEqual([]);
    expect(local.writes).toEqual([root, merge, left, c].map(id));
});

test('an interrupted copy resumes after the last committed ancestor without re-reading its payload', async () => {
    const [root, middle, tip] = await chain();
    const source = copy(tip, middle, root);
    const local = copy();
    const guard = () => { if (local.writes.length) throw Error('stopped'); };
    await expect(completeLocalHistory(vault, local.store, source.store, guard)).rejects.toThrow('stopped');
    expect(local.writes).toEqual([root.revision.revisionId]);
    const result = await completeLocalHistory(vault, local.store, source.store, active);
    expect(result.copied).toEqual([middle.revision.revisionId, tip.revision.revisionId]);
    expect(source.reads).toEqual([root.revision.revisionId, ...result.copied]);
    expect(local.writes).toEqual(source.reads);
});

test('an unsuitable source result cannot be saved under the requested version', async () => {
    const [root, middle] = await chain();
    const source = copy(root);
    const local = copy();
    source.store.read = async () => middle;
    await expect(completeLocalHistory(vault, local.store, source.store, active)).rejects.toThrow('wrong revision');
    source.store.read = async () => undefined;
    await expect(completeLocalHistory(vault, local.store, source.store, active)).rejects.toThrow('missing source revision');
    expect(local.writes).toEqual([]);
});

test('a write without a durable readback cannot complete the history or start a child', async () => {
    const [root, middle] = await chain();
    const source = copy(middle, root);
    const local = copy();
    local.store.putIfAbsent = async () => {};
    await expect(completeLocalHistory(vault, local.store, source.store, active)).rejects.toThrow('missing saved revision');
    expect(source.reads).toEqual([root.revision.revisionId]);
});

test('matching metadata cannot hide an unreadable local payload on an empty plan', async () => {
    const [root] = await chain();
    const source = copy(root), local = copy();
    // The index survived, but the local store has no corresponding bytes.
    local.store.list = async () => [root.revision];
    await expect(completeLocalHistory(vault, local.store, source.store, active)).rejects.toThrow('missing revision payload');
    expect(local.reads).toEqual([root.revision.revisionId]);
    expect(source.reads).toEqual([]);
    expect(local.writes).toEqual([]);
});

test('an absent local parent stops a repair before fetching or storing its child', async () => {
    const [root, child] = await chain();
    const source = copy(root, child), local = copy();
    local.store.list = async () => [root.revision];
    await expect(completeLocalHistory(vault, local.store, source.store, active)).rejects.toThrow('missing revision payload');
    expect(source.reads).toEqual([]);
    expect(local.writes).toEqual([]);
});

test('a payload removed between the initial and final listings invalidates completion', async () => {
    const [root] = await chain();
    const source = copy(root), local = copy(root);
    let available = true;
    local.store.read = async () => {
        if (!available) return;
        available = false;
        return root;
    };
    await expect(completeLocalHistory(vault, local.store, source.store, active)).rejects.toThrow('missing revision payload');
    expect(source.reads).toEqual([]);
    expect(local.writes).toEqual([]);
});

test('a concurrent removal invalidates an empty plan without copying stale payloads', async () => {
    const [root] = await chain();
    const source = copy(root), local = copy(root);
    let reads = 0;
    local.store.list = async () => ++reads === 1 ? [root.revision] : [];
    await expect(completeLocalHistory(vault, local.store, source.store, active)).rejects.toThrow('incomplete local history');
    expect(source.reads).toEqual([]);
    expect(local.writes).toEqual([]);
});
