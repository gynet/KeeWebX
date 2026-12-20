import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { openedLocalHash } from 'hooks/local-save';
import { createVaultSyncHost, vaultRoot } from 'app/vault-sync-host';
import { check, hash, isDigest } from '@keewebx/crypto';
import { maxBytes } from '@keewebx/p2p/transport';
import { offerId } from '@keewebx/sync/catalog';
import { verifyMemberEdit, type MemberEdit } from '@keewebx/sync/offline';
import { isRosterMember } from './device-groups';
import { scope } from './enrollment';
import { clean, ownsVault, recoveryGuard, vaultAccess } from './host';
import { activityStore, optionalOrigin } from './revisions/activity';
import { memberBranches } from './revisions/member-branches';
import { assertDeviceLinks, cacheDb, deviceIdentity, grantSecret, openConflictCopies, state, update,
    type Device, type VaultState } from './store';
import type { CheckWrite, Guard } from './revisions/transaction';

async function permission(device: Device, id: string, root: string, vault: string) {
    check(id === await offerId(device, root), 'wrong vault offer');
    const secret = await grantSecret(vault, device.secret);
    return (record: VaultState) => {
        const peer = record.peers.find(p => p.key === device.key);
        // A resumed editor must consent again. A Headless node has no editor
        // session: it participates only after storing this vault via catalog.
        check(peer && peer.secret === secret && peer.scope === vault && isDigest(peer.grantId) &&
            !peer.source && !peer.paused && !peer.removed && (device.kind === 'headless' || !peer.awaitingConsent) &&
            record.copyGrants?.some(g => g.key === device.key && g.sync && g.id === id), 'inactive vault share');
        return peer;
    };
}

/** Consume one ordered member contribution. The node supplies transport and
 * storage only. Only a direct exchange can advance a member's live receipt. */
export async function mergeMemberBackup(model: AppModel, file: FileModel, node: Device, member: Device,
    sourceId: string, id: string, edit: MemberEdit, bytes: ArrayBuffer, current: Guard):
    Promise<'applied' | 'review' | 'deferred'> {
    current();
    if (!ownsVault(model, file) || !clean(model, file)) return 'deferred';
    check(isRosterMember(node) && node.kind === 'headless' && isRosterMember(member) && member.kind !== 'headless' &&
        isDigest(node.networkId) && node.networkId === member.networkId && node.ownerKey === member.ownerKey,
        'wrong member network');
    check(bytes instanceof ArrayBuffer && bytes.byteLength && bytes.byteLength <= maxBytes, 'invalid member copy');
    const incoming = bytes.slice(0);
    const change = { head: edit.head, base: edit.base, signature: edit.signature };
    const fileId = file.id, root = vaultRoot(file);
    const guard = () => {
        current();
        check(file.id === fileId && ownsVault(model, file) && clean(model, file) && vaultRoot(file) === root,
            'inactive original vault');
    };
    const preparing = recoveryGuard(model, file, guard);
    const [me, vault, db, opened] = await Promise.all([
        deviceIdentity(), scope(file), cacheDb(), openedLocalHash(model, file)
    ]);
    preparing();
    check(isDigest(opened), 'missing open vault');
    await verifyMemberEdit({ networkId: node.networkId, node: node.key, owner: me.publicKey,
        sourceId, recipient: member.key, id }, change, incoming);
    const [backup, editor, initial] = await Promise.all([
        permission(node, sourceId, root, vault), permission(member, id, root, vault), state(fileId)
    ]);
    const peer = editor(initial), target = backup(initial);
    const membership: CheckWrite = ({ store, read }) => assertDeviceLinks(store, read, [node, member], 'membership');
    const branches = memberBranches(db, fileId, vault, member.key, guard);
    const batch = await branches.prepare(peer.grantId!, node.key, change, incoming, membership);
    preparing();
    if (peer.pendingHead === change.head && peer.pending) return 'review';
    if (batch.seen) return 'applied';
    if (peer.pending || peer.pendingHead) return 'deferred';

    function recheck(record: VaultState) {
        const active = editor(record);
        check(backup(record).grantId === target.grantId && active.grantId === peer.grantId &&
            active.head === peer.head && !active.pending && !active.pendingHead, 'stale member branch');
        return active;
    }
    const journal = activityStore(fileId, vault);
    const host = createVaultSyncHost(model, file, {
        ...vaultAccess(model, fileId, guard),
        async commit(expected, next, validate) {
            const merge = next.head !== change.head;
            const origin = merge ? await optionalOrigin(vault, next.bytes, async () => me) : undefined;
            const prior = await hash(expected);
            validate();
            await update(fileId, (record, store, read) => {
                recheck(record);
                membership({ store, read });
                batch.commit(next.head)({ store, read });
                journal.append({ store, read }, expected, {
                    head: next.head, prior, kind: merge ? 'merge' : 'receive', origin
                });
            }, expected, next.bytes, validate);
        }
    });
    const local = await host.getEncryptedSnapshot();
    check(local.head === opened, 'open vault changed');
    const remember = () => update(fileId, (record, store, read) => {
        recheck(record);
        membership({ store, read });
        batch.commit(local.head)({ store, read });
    }, local.bytes, undefined, host.assertCurrent);
    if (batch.direct || local.head === change.head || peer.head === change.head) {
        await remember();
        return 'applied';
    }
    const base = batch.ancestor ?? (local.head === change.base ? local :
        peer.base && peer.head === change.base ? { head: change.base, bytes: peer.base } :
        await journal.read(db, change.base, guard).catch(() => undefined));
    if (base) check(await hash(base.bytes) === base.head, 'wrong member baseline');
    const result = await host.mergeSnapshots(local.head, incoming, base?.bytes);
    if (result.kind === 'review') {
        const copies = await openConflictCopies(fileId, vault, host.assertCurrent);
        await copies.stage(local, result, (record, copy) => {
            const active = recheck(record);
            active.pending = copy.bytes;
            active.pendingHead = copy.head;
            active.conflictBase = base?.head ?? change.base;
            delete active.resolved;
        }, op => {
            membership(op);
            batch.commit(local.head, { base })(op);
        });
        return 'review';
    }
    if (result.kind === 'merged') await host.applySnapshot(local.head, result.bytes);
    else await remember();
    return 'applied';
}
