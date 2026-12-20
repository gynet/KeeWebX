import { check, hash, isDigest } from '@keewebx/crypto';
import type { MemberEdit } from '@keewebx/sync/offline';
import { fileRecords } from 'storage/file-records';
import type { Peer } from '../store';
import { activityByteLimit, activityLimit } from './activity';
import { fileTransaction, type CheckWrite, type Guard } from './transaction';

interface Snapshot {
    head: string;
    bytes: ArrayBuffer;
}

interface Tip {
    grantId: string;
    head: string;
    base: string;
}

interface Review {
    grantId: string;
    pending: string;
    base?: Snapshot;
}

function recordsFor(fileId: string, vault: string, member: string) {
    return fileRecords(fileId, 'member-merge', vault, member);
}

// Pending reviews pin their ancestor outside the rolling snapshot index.
// Release that copy in the transaction that clears the pending branch.
export function clearMemberReview(store: IDBObjectStore, fileId: string, peer: Peer) {
    if (peer.pendingHead && peer.scope && peer.grantId) {
        store.delete(recordsFor(fileId, peer.scope, peer.key).key('review'));
    }
}

// The same bytes may reach the owner directly and through one or more nodes.
// A merge's output hash cannot identify the raw member input on a later retry.
export function rememberDirectEdit(store: IDBObjectStore, fileId: string, peer: Peer, head: string) {
    if (peer.scope && peer.grantId && !peer.source) {
        store.put(true, recordsFor(fileId, peer.scope, peer.key).key('direct', peer.grantId, head));
    }
}

// A member may have edited a previous contributor's unmerged snapshot on
// Headless. Preserve those exact bytes across restarts, independently of the
// owner's own timeline. Keep the same bounded retention as local history.
function memberSnapshots(fileId: string, vault: string) {
    const records = fileRecords(fileId, 'member-bases', vault);
    const index = records.key('index');
    const payload = (head: string) => records.key('bytes', head);
    type Row = { head: string; size: number };
    function retain(snapshot: Snapshot): CheckWrite {
        return ({ store, read }) => {
            read(store.get(index), (items: Row[] = []) => {
                const { head, bytes } = snapshot;
                const next: Row[] = [{ head, size: bytes.byteLength }];
                let total = bytes.byteLength;
                for (const row of items) {
                    check(isDigest(row.head) && Number.isSafeInteger(row.size) && row.size > 0, 'invalid member index');
                    if (row.head === head) continue;
                    total += row.size;
                    if (next.length < activityLimit && total <= activityByteLimit) next.push(row);
                    else store.delete(payload(row.head));
                }
                store.put(next, index);
                store.put(bytes, payload(head));
            });
        };
    }
    return { payload, retain };
}

export function memberBranches(db: IDBDatabase, fileId: string, vault: string, member: string, current: Guard) {
    const records = recordsFor(fileId, vault, member);
    const snapshots = memberSnapshots(fileId, vault);
    const tip = records.key('tip'), review = records.key('review');
    function stageReview(grantId: string, pending: Snapshot, base?: Snapshot): CheckWrite {
        return ({ store }) => store.put({ grantId, pending: pending.head, base } satisfies Review, review);
    }
    return {
        stageReview,
        async reviewStatus(grantId: string, pending: string) {
            const latest = await fileTransaction<Review | undefined>(db, fileId, 'readonly', current,
                ({ store, read, finish }) => read(store.get(review), finish));
            if (latest?.grantId === grantId && latest.pending === pending) return latest.base ? 'ready' : 'expired';
        },
        async reviewBase(grantId: string, pending: string, expected: string) {
            const latest = await fileTransaction<Review>(db, fileId, 'readonly', current,
                ({ store, read, finish }) => read(store.get(review), finish));
            check(latest?.grantId === grantId && latest.pending === pending && latest.base?.head === expected,
                'stale member conflict');
            return latest.base;
        },
        async prepare(grantId: string, node: string, edit: MemberEdit, bytes: ArrayBuffer, validate: CheckWrite) {
            const receipt = records.key('accepted', edit.head);
            type Batch = { previous?: Tip; seen: boolean; direct: boolean; ancestor?: Snapshot };
            const batch = await fileTransaction<Batch>(db, fileId, 'readonly', current, op => {
                validate(op);
                const { store, read, finish } = op;
                const accepted = store.getKey(receipt);
                const direct = store.get(records.key('direct', grantId, edit.head));
                read(store.get(tip), (previous?: Tip) => {
                    // Several edits can share the last direct sync base. Use
                    // the preceding contribution to avoid a self-conflict.
                    const head = previous?.grantId === grantId && previous.base === edit.base ? previous.head : edit.base;
                    const result = { previous, seen: !!accepted.result, direct: direct.result === true };
                    if (result.seen || result.direct) return finish(result);
                    read(store.get(snapshots.payload(head)), data =>
                        finish({ ...result, ancestor: data && { head, bytes: data } }));
                });
            });
            const { previous, ancestor } = batch;
            if (ancestor) check(await hash(ancestor.bytes) === ancestor.head, 'invalid member ancestor');
            current();
            function commit(result: string, conflict?: { base?: Snapshot }): CheckWrite {
                return op => {
                    const { store, read } = op;
                    // Recheck the tip and insert a unique replay marker in the
                    // same transaction as the KDBX or both conflict copies.
                    read(store.get(tip), (latest?: Tip) => {
                        check(latest?.grantId === previous?.grantId && latest?.head === previous?.head &&
                            latest?.base === previous?.base, 'member tip changed');
                    });
                    store.add({ grantId, node, edit, recorded: Date.now(), result, review: !!conflict }, receipt);
                    if (!batch.direct) store.put({ grantId, head: edit.head, base: edit.base } satisfies Tip, tip);
                    const pending = { head: edit.head, bytes };
                    snapshots.retain(pending)(op);
                    if (conflict) stageReview(grantId, pending, conflict.base)(op);
                };
            }
            return { seen: batch.seen, direct: batch.direct, ancestor, commit };
        }
    };
}
