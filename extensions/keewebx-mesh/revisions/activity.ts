import { check, hash, isDigest, type Identity } from '@keewebx/crypto';
import { signRevision, verifyRevision, type VaultRevision } from '@keewebx/sync/revision';
import { fileRecords } from 'storage/file-records';
import { fileTransaction, type CheckWrite, type Guard, type Operation } from './transaction';
import { notifyReportCommit } from './report-changes';
import type { VaultState } from '../store';

// Local observations are not a publication graph. In particular a member can
// receive a newer copy without having seen all of its author's intermediate edits.
export const activityLimit = 50;
export const activityByteLimit = 64 * 1024 * 1024;
export interface Activity {
    head: string;
    prior: string;
    size: number;
    recorded: number;
    kind: 'edit' | 'merge' | 'receive';
    origin?: VaultRevision;
}

export function tracksActivity(record: VaultState | undefined, vaultId: string) {
    return !!record?.peers.some(peer => peer.scope === vaultId &&
        !peer.paused && !peer.removed && !peer.awaitingConsent);
}

// This is a standalone attribution for exactly these bytes, never a grant
// to fetch another version or an assertion about the recipient's ancestry.
export async function authoredVersion(vaultId: string, bytes: ArrayBuffer, author: () => Promise<Identity>) {
    return signRevision(await author(), { vaultId, parents: [], timestamp: Date.now() }, bytes);
}

// Attribution is optional for ordinary saves and merges. Publication still
// requires its own signed revision, and the primary write rechecks its lease.
export async function optionalOrigin(vaultId: string, bytes: ArrayBuffer, author: () => Promise<Identity>) {
    try { return await authoredVersion(vaultId, bytes, author); }
    catch { return undefined; }
}

function validTime(value: number) {
    return Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
}

function rows(value: unknown): Activity[] {
    if (value === undefined) return [];
    check(Array.isArray(value) && value.length <= activityLimit && value.every(row =>
        row && isDigest(row.head) && isDigest(row.prior) && row.head !== row.prior &&
        Number.isSafeInteger(row.size) && row.size > 0 && row.size <= activityByteLimit &&
        validTime(row.recorded) && ['edit', 'merge', 'receive'].includes(row.kind)), 'invalid activity index');
    return value;
}

// Commit order is authoritative, even if two device clocks disagree. Returning
// to earlier bytes is a new change. Replaying the same receipt is not.
export function retainActivity(previous: readonly Activity[], next: Activity): Activity[] {
    return bounded([next, ...previous]);
}

function bounded(items: readonly Activity[]) {
    const result: Activity[] = [];
    let size = 0;
    for (const row of items) {
        if (result.length === activityLimit || size + row.size > activityByteLimit) break;
        size += row.size;
        result.push(row);
    }
    return result;
}

// A direct sync can skip multiple edits. A complete sequence from the
// owner replaces that jump, but must not erase a distinct local branch.
export function includeHistory(local: readonly Activity[], prefix: readonly Activity[]) {
    const heads = new Set(prefix.map(row => row.head));
    return bounded([...prefix, ...local.filter(row => !heads.has(row.head))]);
}

export function activityStore(fileId: string, vaultId: string) {
    const records = fileRecords(fileId, 'mesh-activity', vaultId);
    const index = records.key('index');
    const payload = (head: string) => records.key('prior', head);

    // Keep the compact event in the primary write. Archiving the displaced
    // KDBX is best effort: low storage must not roll back a vault edit.
    async function archive(db: IDBDatabase, head: string, bytes: ArrayBuffer) {
        await fileTransaction<void>(db, fileId, 'readwrite', () => {}, ({ store, read, finish }) => {
            read(store.get(index), value => {
                // Removal, a new file under the same key, or retention may
                // have invalidated this copy while the transaction was queued.
                if (rows(value).some(row => row.prior === head)) store.put(bytes, payload(head));
                finish(undefined);
            });
        });
    }

    function replace(store: IDBObjectStore, previous: Activity[], kept: Activity[]) {
        const remaining = new Set(kept.map(item => item.prior));
        for (const old of previous) if (!remaining.has(old.prior)) store.delete(payload(old.prior));
        store.put(kept, index);
    }

    function append({ store, read }: Pick<Operation<void>, 'store' | 'read'>,
        prior: ArrayBuffer, input: Omit<Activity, 'size' | 'recorded'>) {
        if (input.head === input.prior || !prior.byteLength || prior.byteLength > activityByteLimit) return;
        const event = { ...input, size: prior.byteLength, recorded: Date.now() };
        read(store.get(index), value => {
            let previous: Activity[];
            // Leave corrupt auxiliary records for the history panel to report.
            // They must never abort a primary save or an ordinary sync.
            try { previous = rows(value); } catch { return; }
            replace(store, previous, retainActivity(previous, event));
            const tx = store.transaction;
            tx.addEventListener('complete', () => {
                // Missing bytes are reported explicitly when comparing versions.
                void archive(tx.db, input.prior, prior).catch(() => {});
            }, { once: true });
        });
    }

    function readIndex(db: IDBDatabase, current: Guard) {
        return fileTransaction<Activity[]>(db, fileId, 'readonly', current, ({ store, read, finish }) =>
            read(store.get(index), value => finish(rows(value))));
    }

    async function originOf(item: Activity) {
        const origin = item.origin;
        if (origin && origin.contentHash === item.head && validTime(origin.timestamp)) {
            return verifyRevision(vaultId, origin).catch(() => undefined);
        }
    }

    return {
        append,
        async missing(db: IDBDatabase, incoming: readonly Activity[], current: Guard) {
            return fileTransaction<string[]>(db, fileId, 'readonly', current, ({ store, read, finish }) => {
                const heads = [...new Set(incoming.map(row => row.prior))];
                const requests = heads.map(head => store.getKey(payload(head)));
                read(store.get(index), value => {
                    // A single local A→D receipt may be superseded by A→B→C→D.
                    // As each prefix commits, pruning the old receipt can evict
                    // A before B arrives. Only reuse copies that survive pruning.
                    const available = new Set(heads.filter((_, i) => requests[i].result !== undefined));
                    let local = rows(value);
                    for (let i = 1; i < incoming.length && available.size; i++) {
                        if (available.has(incoming[i].prior)) continue;
                        local = includeHistory(local, incoming.slice(0, i));
                        const retained = new Set(local.map(row => row.prior));
                        for (const head of available) if (!retained.has(head)) available.delete(head);
                    }
                    finish(heads.filter(head => !available.has(head)));
                });
            });
        },
        // Install one verified predecessor at a time. A broken transfer leaves
        // a readable prefix, never a second set of unbounded staging copies.
        async include(db: IDBDatabase, prefix: Activity[], current: Guard, validate: CheckWrite,
            copy?: { head: string; bytes: ArrayBuffer }) {
            check(prefix.length && bounded(rows(prefix)).length === prefix.length, 'invalid history');
            if (copy) check(prefix.some(row => row.prior === copy.head && row.size === copy.bytes.byteLength) &&
                await hash(copy.bytes) === copy.head, 'invalid history copy');
            await fileTransaction<void>(db, fileId, 'readwrite', current, op => {
                const { store, read, finish } = op;
                validate(op);
                read(store.get(index), value => {
                    const previous = rows(value);
                    const kept = includeHistory(previous, prefix);
                    if (copy) store.put(copy.bytes, payload(copy.head));
                    if (copy || JSON.stringify(kept) !== JSON.stringify(previous)) {
                        replace(store, previous, kept);
                        notifyReportCommit(store, fileId, 'history');
                    }
                    finish(undefined);
                });
            });
        },
        async has(db: IDBDatabase, current: Guard) {
            return (await readIndex(db, current)).length > 0;
        },
        async list(db: IDBDatabase, current: Guard) {
            const items = await readIndex(db, current);
            for (const item of items) {
                if (item.origin) item.origin = await originOf(item);
                current();
            }
            return items;
        },
        async origin(db: IDBDatabase, head: string, current: Guard) {
            const [latest] = await readIndex(db, current);
            const origin = latest?.head === head ? await originOf(latest) : undefined;
            current();
            return origin;
        },
        async read(db: IDBDatabase, head: string, current: Guard) {
            check(isDigest(head), 'invalid version');
            const bytes = await fileTransaction<ArrayBuffer>(db, fileId, 'readonly', current, ({ store, read, finish }) => {
                read(store.get(payload(head)), cached => {
                    if (cached !== undefined) finish(cached);
                    else read(store.get(fileId), finish);
                });
            });
            check(bytes instanceof ArrayBuffer && await hash(bytes) === head, 'version unavailable');
            current();
            return { head, bytes };
        }
    };
}
