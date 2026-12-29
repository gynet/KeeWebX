import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { openedLocalHash } from 'hooks/local-save';
import { fileRecords } from 'storage/file-records';
import { createVaultSyncHost, vaultRoot } from 'app/vault-sync-host';
import { check, hash, isDigest, nonce } from '@keewebx/crypto';
import { maxBytes } from '@keewebx/p2p/transport';
import { verifyOfflineGrant } from '@keewebx/sync/offline';
import { isRosterMember } from './device-groups';
import { sourceDevice, syncGrant } from './enrollment';
import { clean, vaultAccess } from './host';
import type { OfflineOffer } from './offline-vaults';
import { vaultStateKey } from './records';
import { activityStore, optionalOrigin } from './revisions/activity';
import { memberBranches } from './revisions/member-branches';
import { fileTransaction, sameBytes, type CheckWrite, type Guard } from './revisions/transaction';
import { assertDeviceLinks, cacheDb, deviceIdentity, openConflictCopies, update, type VaultState } from './store';

interface Snapshot {
    head: string;
    bytes: ArrayBuffer;
}

interface Checkpoint extends Snapshot {
    token: string;
    grantId: string;
    sourceId: string;
    admission?: string;
    direct: string;
}

function copy({ head, bytes }: Snapshot): Snapshot {
    check(isDigest(head) && bytes instanceof ArrayBuffer && bytes.byteLength > 0 && bytes.byteLength <= maxBytes,
        'invalid member snapshot');
    return { head, bytes: bytes.slice(0) };
}

// A member has two independent baselines. Only the original editor link
// advances peer.head. The node checkpoint tracks the last published snapshot
// incorporated locally, even if the local merge still needs publishing.
export async function openMemberSync(model: AppModel, file: FileModel, offer: OfflineOffer, current: Guard) {
    current();
    const { owner, node } = offer;
    const fileId = file.id;
    const source = model.fileInfos.get(fileId)?.shareSource;
    check(source && clean(model, file) && isRosterMember(owner) && owner.kind !== 'headless' &&
        isRosterMember(node) && node.kind === 'headless' && owner.ownerKey === node.ownerKey &&
        owner.networkId === node.networkId, 'inactive member vault');
    const { id, owner: tag } = source;
    const root = vaultRoot(file);
    function guard() {
        current();
        const link = model.fileInfos.get(fileId)?.shareSource;
        check(file.id === fileId && link?.id === id && link.owner === tag &&
            clean(model, file) && vaultRoot(file) === root, 'member vault changed');
    }

    let installing: Snapshot | undefined, installedHead: string | undefined;
    const host = createVaultSyncHost(model, file, {
        ...vaultAccess(model, fileId, guard),
        async commit(expected, next, validate) {
            const tip = installing;
            check(tip, 'missing member snapshot');
            const merged = next.head !== tip.head;
            const origin = merged ? await optionalOrigin(vault, next.bytes, async () => me) : undefined;
            validate();
            await update(fileId, (record, store, read) => {
                recheck(record);
                saveCheckpoint(tip)({ store, read });
                activityStore(fileId, vault).append({ store, read }, expected, {
                    prior: local.head, head: next.head, kind: merged ? 'merge' : 'receive', origin
                });
            }, expected, next.bytes, validate);
        }
    });
    const [grant, me, binding, db, opened] = await Promise.all([
        verifyOfflineGrant(offer.grant), deviceIdentity(), syncGrant(file, owner), cacheDb(), openedLocalHash(model, file)
    ]);
    host.assertCurrent();
    check(grant.edits && grant.networkId === node.networkId && grant.node === node.key && grant.recipient === me.publicKey &&
        grant.owner === owner.key && grant.id === id && isDigest(opened), 'wrong member offer');
    await sourceDevice({ id, owner: tag }, root, [owner]);
    const vault = binding.scope;
    const key = fileRecords(fileId, 'member-checkpoint', vault, owner.key, node.key).key();
    const membership: CheckWrite = ({ store, read }) => assertDeviceLinks(store, read, [owner, node], 'membership');
    function editor(record: VaultState) {
        const peer = record.peers.find(p => p.key === owner.key);
        check(peer?.source?.id === id && peer.source.owner === tag && peer.scope === vault &&
            peer.secret === binding.secret && isDigest(peer.grantId) && isDigest(peer.head) && peer.base &&
            !peer.removed && !peer.paused && !peer.awaitingConsent && !peer.pending && !peer.pendingHead,
            'inactive member grant');
        return { peer, grantId: peer.grantId, head: peer.head, bytes: peer.base };
    }

    const local = await host.getEncryptedSnapshot();
    check(local.head === opened, 'open vault changed');
    const initial = await fileTransaction<{ record: VaultState; previous?: Checkpoint }>(
        db, fileId, 'readonly', host.assertCurrent, op => {
            membership(op);
            const previous = op.store.get(key), disk = op.store.get(fileId);
            op.read(op.store.get(vaultStateKey(fileId)), record => {
                check(record && sameBytes(disk.result, local.bytes), 'member vault changed on disk');
                op.finish({ record, previous: previous.result });
            });
        });
    const { grantId, head: direct, bytes: directBytes } = editor(initial.record);
    const ancestor = copy({ head: direct, bytes: directBytes });
    check(await hash(ancestor.bytes) === direct, 'invalid editor baseline');
    const previous = initial.previous;
    const aligned = previous?.grantId === grantId && previous.admission === node.admission &&
        previous.sourceId === grant.sourceId ? previous : undefined;
    const base = aligned ? copy(aligned) : ancestor;
    if (aligned) {
        check(isDigest(aligned.token) && isDigest(aligned.direct) && await hash(base.bytes) === base.head,
            'invalid member checkpoint');
    }
    host.assertCurrent();

    function recheck(record: VaultState) {
        const active = editor(record);
        check(active.grantId === grantId && active.head === direct &&
            sameBytes(active.bytes, ancestor.bytes), 'member grant changed');
        return active.peer;
    }
    function saveCheckpoint(tip: Snapshot): CheckWrite {
        return op => {
            membership(op);
            op.read(op.store.get(key), (stored?: Checkpoint) => {
                check(stored?.token === previous?.token, 'member checkpoint changed');
            });
            op.store.put({ ...tip, token: nonce(), direct, grantId, admission: node.admission,
                sourceId: grant.sourceId } satisfies Checkpoint, key);
        };
    }
    function remember(tip: Snapshot) {
        return fileTransaction<void>(db, fileId, 'readwrite', host.assertCurrent, op => {
            const disk = op.store.get(fileId);
            op.read(op.store.get(vaultStateKey(fileId)), record => {
                check(record && sameBytes(disk.result, local.bytes), 'member vault changed on disk');
                recheck(record);
                saveCheckpoint(tip)(op);
                op.finish();
            });
        });
    }

    async function merge(remote: Snapshot & { base?: string }): Promise<'applied' | 'review' | 'deferred'> {
        host.assertCurrent();
        const tip = copy(remote), parent = remote.base;
        check(await hash(tip.bytes) === tip.head, 'invalid member snapshot');
        host.assertCurrent();
        if (tip.head === local.head) {
            await remember(local);
            return 'applied';
        }
        // A lagging node must not restore a snapshot the editor already
        // advanced past. A direct exchange can also overtake the checkpoint.
        const advanced = aligned && aligned.direct !== direct;
        if (tip.head === direct && advanced) {
            await remember(ancestor);
            return 'applied';
        }
        if (tip.head === base.head || tip.head === direct) return 'deferred';
        if (advanced && !parent) return 'deferred';
        if (!aligned && parent !== direct && grant.head !== direct) return 'deferred';
        const common = advanced && parent === direct ? ancestor : base;

        async function install(bytes: ArrayBuffer) {
            check(!installing, 'concurrent member merge');
            installing = tip;
            try { installedHead = (await host.applySnapshot(local.head, bytes)).head; }
            finally { installing = undefined; }
        }
        if (local.head === common.head) {
            await install(tip.bytes);
            return 'applied';
        }
        const result = await host.mergeSnapshots(local.head, tip.bytes, common.bytes);
        if (result.kind === 'review') {
            const copies = await openConflictCopies(fileId, vault, host.assertCurrent);
            const branches = memberBranches(db, fileId, vault, owner.key, host.assertCurrent);
            await copies.stage(local, result, record => {
                const active = recheck(record);
                active.pending = result.bytes;
                active.pendingHead = result.head;
                active.conflictBase = common.head;
                delete active.resolved;
            }, op => {
                saveCheckpoint(tip)(op);
                branches.stageReview(grantId, tip, common)(op);
            });
            return 'review';
        }
        if (result.kind === 'current') await remember(tip);
        else await install(result.kind === 'equal' ? tip.bytes : result.bytes);
        return 'applied';
    }

    // A matching direct baseline alone is not proof this node held it.
    // Once verified, persist that first match even for an untouched import.
    const checkpointed = aligned?.head === local.head && aligned.direct === direct;
    return { local: copy(local), base: copy(base), direct, checkpointed,
        get installedHead() { return installedHead; }, validate: host.assertCurrent,
        remember: () => remember(local), merge };
}
