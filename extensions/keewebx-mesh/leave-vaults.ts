import type { AppModel } from 'models/app-model';
import type { FileInfoModel } from 'models/file-info-model';
import { getSessionAccess } from 'comp/app/session-access';
import { fileRecords } from 'storage/file-records';
import { check, hash, isDigest } from '@keewebx/crypto';
import { ownerTag } from '@keewebx/sync/catalog';
import { blocksVaultReplacement } from 'app/pending-drafts';
import { receivedVaultRemovals, type ReceivedVaultRemoval } from 'app/vault-sync-host';
import { download } from './download';
import { memberName } from './member-state';
import { confirmationDate } from './progress';
import { vaultStateKey } from './records';
import { fileTransaction, requestReader, sameBytes, type Operation } from './revisions/transaction';
import { cacheDb, devices, type Device, type VaultState } from './store';
import { withdrawnByOwner } from './withdrawal-state';

export interface LeaveVault {
    id: string;
    name: string;
    open: boolean;
    unsynced: boolean;
    conflicts: boolean;
    unknown: boolean;
    blocked: boolean;
    pending?: boolean;
    owner?: string;
    incomplete?: boolean;
    incoming: (() => Promise<void>)[];
    backup(): Promise<void>;
    remove(): Promise<void>;
}

type Location = Partial<Pick<FileInfoModel, 'storage' | 'path' | 'shareSource'>>;
const received = (row: Location) => !row.storage && !row.path && row.shareSource != null;

// Check both the app and the latest persisted list. A different tab can
// import a new copy after the user has confirmed the list in this tab.
export function assertNoReceivedVaults(model: AppModel) {
    check(!model.fileInfos.some(received) && !model.fileInfos.somePersisted(received), 'received vaults remain');
}

interface Snapshot {
    bytes: ArrayBuffer;
    record: VaultState;
    stamp: string;
}

function readSnapshot(store: IDBObjectStore, id: string, read: Operation<Snapshot>['read'], done: (value: Snapshot) => void) {
    const state = store.get(vaultStateKey(id));
    const history = store.count(fileRecords(id).range());
    read(store.get(id), bytes => {
        check(bytes instanceof ArrayBuffer && bytes.byteLength, 'missing local copy');
        const record: VaultState = state.result === undefined ? { peers: [] } : state.result;
        check(record && Array.isArray(record.peers) && !record.copyGrants?.length && !record.storageGrants?.length,
            'ambiguous vault ownership');
        const stamp = JSON.stringify([history.result, record.peers.map(peer => [
            peer.key, peer.secret, peer.scope, peer.grantId, peer.head, peer.confirmed, peer.paused, peer.removed,
            peer.awaitingConsent, peer.pendingHead, peer.pending !== undefined, peer.conflictBase, peer.resolved
        ])]);
        done({ bytes, record, stamp });
    });
}

async function snapshot(id: string, current: () => void) {
    return fileTransaction<Snapshot>(await cacheDb(), id, 'readonly', current, ({ store, read, finish }) =>
        readSnapshot(store, id, read, finish));
}

// The host opened the whole incoming KDBX before staging it. Check the
// KDBX4 framing through the final empty block as well as the staged digest,
// without requiring the user to unlock a withdrawn vault.
function completeKdbx(bytes: ArrayBuffer) {
    const view = new DataView(bytes);
    if (bytes.byteLength < 12 || view.getUint32(0, true) !== 0x9aa2d903 ||
        view.getUint32(4, true) !== 0xb54bfb67 || view.getUint16(10, true) !== 4) return false;
    let offset = 12;
    for (;;) {
        if (offset + 5 > bytes.byteLength) return false;
        const field = view.getUint8(offset);
        offset += 5 + view.getUint32(offset + 1, true);
        if (!field) break;
    }
    offset += 64; // Header hash and authentication tag.
    let data = false;
    while (offset + 36 <= bytes.byteLength) {
        const size = view.getUint32(offset + 32, true);
        offset += 36 + size;
        if (!size) return data && offset === bytes.byteLength;
        data = true;
    }
    return false;
}

async function incomingCopies(record: VaultState) {
    const copies = new Map<string, ArrayBuffer>();
    let incomplete = false;
    for (const { pending, pendingHead } of record.peers) {
        if (pending === undefined && pendingHead === undefined) continue;
        if (!(pending instanceof ArrayBuffer) || !isDigest(pendingHead) || !completeKdbx(pending) ||
            await hash(pending) !== pendingHead) incomplete = true;
        else copies.set(pendingHead, pending);
    }
    return { copies, incomplete };
}

async function inspect(model: AppModel, info: FileInfoModel, cleanup: ReceivedVaultRemoval,
    session: () => void, withdrawn?: readonly Device[]): Promise<LeaveVault | undefined> {
    const { id, name, shareSource } = info;
    const source = { ...shareSource };
    const opened = info.openDate?.getTime();
    const saved = info.syncDate?.getTime();
    const file = model.files.get(id);
    const open = !!file?.active;
    const editing = () => {
        const latest = model.files.get(id);
        return info.modified || blocksVaultReplacement(id) ||
            !!(latest && (latest.dirty || latest.modified || latest.syncing || latest.syncError));
    };
    const current = () => {
        session();
        check(model.fileInfos.get(id) === info && name === info.name && received(info) &&
            isDigest(source.id) && isDigest(source.owner) &&
            source.id === info.shareSource?.id && source.owner === info.shareSource.owner &&
            info.openDate?.getTime() === opened && info.syncDate?.getTime() === saved &&
            !info.cacheInvalid && model.fileInfos.matchesPersisted(info), 'received vault changed');
    };
    const removable = () => {
        current();
        check(!open && !model.files.get(id)?.active && model.settings.canRemoveLatest &&
            Number.isFinite(opened) && !editing(), 'cannot remove received vault');
    };
    const unavailable = async () => { throw Error('received vault unavailable'); };
    const item: LeaveVault = {
        id, name, open, unsynced: editing(), conflicts: false, unknown: true, blocked: true,
        incoming: [], backup: unavailable, remove: unavailable
    };
    try {
        check(isDigest(source.id) && isDigest(source.owner), 'invalid vault source');
        current();
        if (cleanup.pending) {
            removable();
            return { ...item, pending: true, blocked: false, unknown: false, async remove() {
                removable();
                await cleanup.retry();
            } };
        }
        // Keep only a version identifier while the review is visible. Read
        // one saved KDBX again for each explicit download or removal.
        const { bytes, stamp, record } = await snapshot(id, current);
        if (withdrawn && !await withdrawnByOwner({ id: source.id, owner: source.owner }, record)) return;
        const head = await hash(bytes);
        item.conflicts = record.peers.some(peer => peer.pending !== undefined || peer.pendingHead !== undefined);
        for (const peer of record.peers) {
            if (await ownerTag(peer, source.id) !== source.owner) continue;
            if (withdrawn) item.owner = memberName(peer, withdrawn);
            item.unknown = !!peer.awaitingConsent || !isDigest(peer.head) || !confirmationDate(peer.confirmed);
            if (peer.head && peer.head !== head) item.unsynced = true;
        }
        current();
        async function reviewed() {
            current();
            const latest = await snapshot(id, current);
            check(latest.stamp === stamp && await hash(latest.bytes) === head, 'received vault changed');
            current();
            return latest;
        }
        item.backup = async () => {
            const copy = await reviewed();
            check(model.settings.canSaveTo, 'download disabled');
            download(name.replace(/\.kdbx$/i, '') + '-backup-' + Date.now() + '.kdbx', copy.bytes);
        };
        if (item.conflicts) {
            // Whole-network cleanup never silently includes a conflict. A
            // withdrawn vault has its own explicit, single-copy confirmation.
            if (!withdrawn) return item;
            const { copies, incomplete } = await incomingCopies(record);
            item.incomplete = incomplete;
            item.incoming = Array.from(copies.keys(), digest => async () => {
                const latest = await reviewed();
                const incoming = await incomingCopies(latest.record);
                const copy = incoming.copies.get(digest);
                current();
                check(copy && model.settings.canSaveTo, 'incoming copy unavailable');
                download(name.replace(/\.kdbx$/i, '') + '-incoming-' + digest.slice(0, 12) + '.kdbx', copy);
            });
            if (incomplete) return item;
        }
        removable();
        item.blocked = false;
        item.remove = async () => {
            removable();
            const expected = await reviewed();
            if (item.conflicts) check(!(await incomingCopies(expected.record)).incomplete, 'incoming copy changed');
            removable();
            await cleanup.remove(store => {
                // The last read and the deletes must share a transaction.
                // A write racing the asynchronous hash must roll back all
                // removal steps, including notices and the retry marker.
                const read = requestReader(removable, () => store.transaction.abort());
                readSnapshot(store, id, read, row => {
                    check(row.stamp === stamp && sameBytes(row.bytes, expected.bytes) &&
                        expected.record.peers.every(({ pending }, i) => pending === undefined ||
                            sameBytes(row.record.peers[i].pending, pending)), 'received vault changed');
                });
            });
        };
    } catch { /* Keep the row visible and block removal if inspection failed. */ }
    return item;
}

function reviewSession(model: AppModel) {
    const access = getSessionAccess(model), epoch = access.epoch;
    return () => {
        access.assertOpen(epoch);
        check(model.settings.canOpenStorage && !model.settings.disableOfflineStorage, 'browser storage unavailable');
    };
}

export async function inspectLeaveVaults(model: AppModel): Promise<LeaveVault[]> {
    const session = reviewSession(model);
    session();
    const selected = model.fileInfos.filter(received);
    const ids = new Set(selected.map(info => info.id));
    check(!model.fileInfos.somePersisted(row => received(row) && !ids.has(row.id)), 'received vaults changed');
    if (!selected.length) return [];
    const cleanup = await receivedVaultRemovals(model);
    const result: LeaveVault[] = [];
    for (const info of selected) {
        const item = await inspect(model, info, cleanup(info.id), session);
        check(item, 'received vaults changed');
        result.push(item);
    }
    session();
    return result;
}

export async function inspectWithdrawnVaults(model: AppModel, ids: ReadonlySet<string>,
    active: () => boolean): Promise<LeaveVault[]> {
    const session = reviewSession(model);
    session();
    const selected = model.fileInfos.filter(info => ids.has(info.id) && received(info));
    if (!selected.length) return [];
    const cleanup = await receivedVaultRemovals(model);
    const paired = await devices().catch(() => []);
    const result: LeaveVault[] = [];
    for (const info of selected) {
        const current = () => {
            session();
            check(active() && ids.has(info.id), 'withdrawal changed');
        };
        current();
        const item = await inspect(model, info, cleanup(info.id), current, paired);
        if (item) result.push(item);
    }
    session();
    return result;
}
