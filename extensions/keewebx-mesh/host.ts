import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { Storage } from 'storage';
import { getSessionAccess } from 'comp/app/session-access';
import type { FieldConflict } from 'comp/app/vault-merge';
import { check, hash } from '@keewebx/crypto';
import { maxBytes } from '@keewebx/p2p/transport';
import type { Snapshot, VaultHost } from '@keewebx/sync/exchange';
import { canSyncVault, createVaultSyncHost, hasSavedVault, readSharedVault, reviewVaultMerge, vaultReadGuard } from 'app/vault-sync-host';
import { blocksVaultReplacement } from 'app/pending-drafts';
import { activityStore, optionalOrigin } from './revisions/activity';
import { clearMemberReview, memberBranches, rememberDirectEdit } from './revisions/member-branches';
import { sameBytes } from './revisions/transaction';
import { cacheDb, deviceIdentity, openConflictCopies, saved, state, update, type Peer, type VaultState } from './store';
import { scope } from './enrollment';

export function allowed(model: AppModel) {
    return window.isSecureContext && !!window.RTCPeerConnection && !!crypto.subtle &&
        model.settings.canSaveTo && model.settings.canOpen && model.settings.canOpenStorage && model.settings.canOpenSettings && !model.settings.disableOfflineStorage &&
        Storage.cache.enabled && window.top === window;
}
// The browser profile owns the device list. Joining, managing and contacting
// peers all use the app session, even with no vault open.
export function canAccessDevices(model: AppModel) {
    return allowed(model) && getSessionAccess(model).state === 'open';
}
export function eligible(model: AppModel, file: FileModel) {
    return allowed(model) && canSyncVault(model, file);
}
// Only locally created/imported vaults can be offered to another device.
// A received vault stays editable and can sync without becoming a new source.
export function ownsVault(model: AppModel, file: FileModel) {
    const info = model.fileInfos.get(file.id);
    return !!info && !info.shareSource;
}
export function hasSavedVersion(model: AppModel, file: FileModel) {
    return allowed(model) && hasSavedVault(model, file);
}
export function clean(model: AppModel, file: FileModel) {
    return hasSavedVersion(model, file) && !blocksVaultReplacement(file.id);
}

function grant({ key, secret, grantId, editor, pendingHead, conflictBase }: Peer, resolving: boolean) {
    return ({ peers, editorPolicy }: VaultState) => {
        if (editor) check(editorPolicy && peers.some(p => p.key === editorPolicy.owner && p.source &&
            !p.removed && !p.paused && !p.awaitingConsent), 'inactive editor source');
        const peer = peers.find(p => p.key === key && p.secret === secret);
        check(peer && peer.editor === editor && peer.grantId === grantId && !peer.paused && !peer.removed &&
            (!resolving || (peer.pending && pendingHead && peer.pendingHead === pendingHead &&
                peer.conflictBase === conflictBase)), 'pair changed');
        return peer;
    };
}

export function vaultAccess(model: AppModel, id: string, current: () => void) {
    return {
        hash, maxBytes, read: () => saved(id),
        current() {
            current();
            check(allowed(model), 'vault changed');
        }
    };
}

export function readSharedCopy(model: AppModel, file: FileModel, current: () => void) {
    return readSharedVault(model, file, vaultAccess(model, file.id, current));
}

export function recoveryGuard(model: AppModel, file: FileModel, current: () => void) {
    return vaultReadGuard(model, file, vaultAccess(model, file.id, current));
}

// Headless can deliver an edit whose earlier baseline has already expired.
// Its archived copies remain reviewable, even with a newer live receipt.
export async function memberReviewStatus(file: FileModel, peer: Peer, current: () => void) {
    if (!peer.scope || !peer.grantId || !peer.pendingHead || !peer.conflictBase) return;
    const branches = memberBranches(await cacheDb(), file.id, peer.scope, peer.key, current);
    return branches.reviewStatus(peer.grantId, peer.pendingHead);
}

type DeviceVaultHost = VaultHost & {
    review(): Promise<{ head: string; mode: 'initial' | 'expired' | 'manual' | 'current' } |
        { head: string; mode: 'merge'; conflicts: FieldConflict[] }>;
    reviewFirstSync(): Promise<string>;
    keepLocal(expected: string): Promise<void>;
    onVaultSaved(callback: () => void): () => void;
};

// Only this adapter understands pairings, consent, staged branches and receipts.
export function vaultHost(model: AppModel, file: FileModel, pair: Peer, current: () => void, resolving = false): DeviceVaultHost {
    const id = file.id, find = grant(pair, resolving);
    // A newer pending branch can arrive without changing the saved vault.
    let observed: Pick<Peer, 'head' | 'pendingHead' | 'conflictBase'> | undefined;
    function forWrite(record: VaultState) {
        const peer = find(record);
        check(observed && observed.head === peer.head && observed.pendingHead === peer.pendingHead &&
            observed.conflictBase === peer.conflictBase, 'stale branch');
        return peer;
    }
    const activity = pair.scope && activityStore(id, pair.scope);
    let installing: Pick<Snapshot, 'head' | 'origin'> & { merge: boolean; memberHead?: string } | undefined;
    const vault = createVaultSyncHost(model, file, {
        ...vaultAccess(model, id, current),
        commit(expected, next, validate) {
            return update(id, (record, store, read) => {
                validate();
                const peer = forWrite(record);
                if (activity && installing) {
                    const { head, origin, merge } = installing;
                    const input = resolving ? peer.pendingHead : installing.memberHead ?? next.head;
                    if (input) rememberDirectEdit(store, id, peer, input);
                    activity.append({ store, read }, expected, {
                        prior: head, head: next.head, kind: merge ? 'merge' : 'receive',
                        origin: origin?.contentHash === next.head ? origin : undefined
                    });
                }
                if (resolving) peer.resolved = { head: next.head, replaces: peer.pendingHead! };
                clearMemberReview(store, id, peer);
                delete peer.pending;
                delete peer.pendingHead;
                delete peer.conflictBase;
            }, expected, next.bytes, validate);
        }
    });
    async function activePeer() {
        vault.assertCurrent();
        const peer = find(await state(id));
        // A fresh live round cannot acknowledge away a pending Headless edit.
        // A round already in flight is also pinned by forWrite() above.
        if (!resolving && peer.pendingHead) {
            check(!await memberReviewStatus(file, peer, current), 'member review required');
        }
        vault.assertCurrent();
        return peer;
    }
    async function read() {
        await activePeer();
        const { bytes, head } = await vault.getEncryptedSnapshot();
        // Optional history cannot prevent the current vault from syncing.
        const origin = activity ? await activity.origin(await cacheDb(), head, current).catch(() => undefined) : undefined;
        const peer = await activePeer();
        observed = { head: peer.head, pendingHead: peer.pendingHead, conflictBase: peer.conflictBase };
        return { bytes, head, origin, base: peer.head || '', pending: peer.pendingHead,
            replaces: peer.resolved?.head === head ? peer.resolved.replaces : undefined };
    }
    function change(head: string, edit: (peer: Peer, record: VaultState, bytes: ArrayBuffer, store: IDBObjectStore) => void) {
        return vault.updateMetadata(head, (bytes, validate) => update(id, (record, store) => {
            validate();
            edit(forWrite(record), record, bytes, store);
        }, bytes, undefined, validate));
    }
    function stage(local: Snapshot, remote: { bytes: ArrayBuffer; head: string }, sharedBase: boolean) {
        return vault.updateMetadata(local.head, async (bytes, validate) => {
            const vaultId = await scope(file);
            const copies = await openConflictCopies(id, vaultId, validate);
            await copies.stage({ bytes, head: local.head }, remote, (record, incoming) => {
                const peer = forWrite(record);
                check(!peer.scope || peer.scope === vaultId, 'wrong vault');
                // Older installations may have a pending copy but no archive.
                if (peer.pending && peer.pendingHead !== incoming.head) record.previous = peer.pending;
                peer.pending = incoming.bytes;
                peer.pendingHead = incoming.head;
                peer.conflictBase = sharedBase ? local.base : undefined;
                delete peer.resolved;
            });
        });
    }
    async function install({ head, base }: Snapshot, bytes: ArrayBuffer, origin?: Snapshot['origin'],
        merge = resolving, memberHead?: string): Promise<Snapshot> {
        // Only a newly serialized merge is a local edit. Relaying another
        // member's exact snapshot must preserve its original attribution.
        check(!installing, 'concurrent installation');
        installing = { head, merge, origin, memberHead };
        try {
            if (merge && pair.scope) installing.origin = await optionalOrigin(pair.scope, bytes, deviceIdentity);
            const installed = await vault.applySnapshot(head, bytes);
            if (observed) {
                delete observed.pendingHead;
                delete observed.conflictBase;
            }
            return installing.origin ? { ...installed, base, origin: installing.origin } : { ...installed, base };
        } finally {
            installing = undefined;
        }
    }
    async function inspect(expected?: string) {
        check(resolving, 'stale review');
        const peer = await activePeer();
        const { pending, pendingHead } = peer;
        check(pending && pendingHead, 'stale review');
        observed = { pendingHead, head: peer.head, conflictBase: peer.conflictBase };
        const local = await vault.getEncryptedSnapshot();
        const { head } = local;
        check((expected === undefined || head === expected) && await hash(pending) === pendingHead, 'stale review');
        const initial = !peer.head && !peer.confirmed && !peer.conflictBase && !peer.base;
        const expired = !initial && await memberReviewStatus(file, peer, current) === 'expired';
        const copy = { head, incoming: pendingHead, bytes: pending };
        if (initial || expired) {
            const result = await vault.mergeSnapshots(head, pending);
            await activePeer();
            if (result.kind === 'equal') return { ...copy, mode: 'current' as const };
            check(result.kind === 'review' && result.head === pendingHead, 'stale review');
            return { ...copy, mode: expired ? 'expired' as const : 'initial' as const };
        }
        const plan = await reviewPlan(model, file, peer, { ...local, base: peer.head ?? '' }, current);
        return plan.mode === 'merge' ? { ...copy, mode: plan.mode, conflicts: plan.conflicts } :
            { ...copy, mode: plan.mode };
    }
    return {
        read, install, onVaultSaved: vault.onVaultSaved,
        async stage(local, bytes, sharedBase) {
            await stage(local, await vault.verifySnapshot(bytes), sharedBase);
        },
        async equivalent(local, bytes) {
            const result = await vault.mergeSnapshots(local.head, bytes);
            await activePeer();
            return result.kind === 'equal';
        },
        async review() {
            const result = await inspect();
            const { mode, head } = result;
            return mode === 'merge' ? { mode, head, conflicts: result.conflicts } : { mode, head };
        },
        async reviewFirstSync() {
            const { head, mode } = await inspect();
            check(mode === 'initial' || mode === 'expired', 'has baseline');
            return head;
        },
        async keepLocal(expected) {
            const { bytes, incoming, mode } = await inspect(expected);
            check(mode !== 'merge', 'merge available');
            await change(expected, (peer, record, _local, store) => {
                check(mode !== 'initial' || (!peer.head && !peer.confirmed && !peer.conflictBase && !peer.base), 'has baseline');
                if (expected !== incoming) record.previous = bytes;
                rememberDirectEdit(store, id, peer, incoming);
                if (expected !== incoming) peer.resolved = { head: expected, replaces: incoming };
                else delete peer.resolved;
                clearMemberReview(store, id, peer);
                delete peer.pending;
                delete peer.pendingHead;
                delete peer.conflictBase;
            });
        },
        async reconcile(local, bytes, sharedBase, origin) {
            const peer = await activePeer();
            const base = sharedBase && peer.base && await hash(peer.base) === local.base ? peer.base : undefined;
            const result = await vault.mergeSnapshots(local.head, bytes, base);
            if (result.kind === 'equal' || result.kind === 'current') {
                await activePeer();
                return local;
            }
            if (result.kind === 'merged') {
                const merged = !sameBytes(result.bytes, bytes);
                const input = merged && pair.scope && !pair.source && !pair.editor ? await hash(bytes) : undefined;
                return install(local, result.bytes, origin, merged, input);
            }
            await stage(local, result, sharedBase);
            return undefined;
        },
        async confirm({ head }) {
            await change(head, (peer, _record, bytes, store) => {
                if (peer.confirmed && peer.head && peer.head !== head) rememberDirectEdit(store, id, peer, peer.head);
                clearMemberReview(store, id, peer);
                delete peer.pending;
                delete peer.pendingHead;
                delete peer.conflictBase;
                delete peer.resolved;
                peer.head = head;
                peer.base = bytes;
                delete peer.awaitingConsent;
                peer.confirmed = Date.now();
            });
        }
    };
}

/** Rebuild choices from local storage for the unlocked conflict dialog. */
export async function reviewPlan(model: AppModel, file: FileModel, peer: Peer, { base, head }: Snapshot,
    current: () => void, picks: ('local' | 'remote')[] = []) {
    const incoming = peer.pendingHead;
    const ancestor = peer.conflictBase;
    check(peer.pending && incoming && ancestor && (peer.head ?? '') === base, 'missing baseline');
    const id = file.id, find = grant(peer, true);
    return reviewVaultMerge(model, file, vaultAccess(model, id, current), head, picks, async () => {
        const stored = find(await state(id));
        check(stored.pending && (stored.head ?? '') === base && stored.conflictBase === ancestor, 'stale review');
        const pending = { bytes: stored.pending, head: incoming };
        if (ancestor === base && stored.base) return { base: { bytes: stored.base, head: base }, pending };
        // A second contribution through Headless may build on a previous
        // member edit without a new direct exchange. Keep the last real
        // receipt intact and review against the saved branch ancestor.
        check(stored.scope && stored.grantId, 'missing member baseline');
        const branches = memberBranches(await cacheDb(), id, stored.scope, stored.key, current);
        return { base: await branches.reviewBase(stored.grantId, incoming, ancestor), pending };
    });
}
