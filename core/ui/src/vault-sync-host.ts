import { Kdbx } from 'kdbxweb';
import { matchesLocalSaveSource, rememberLocalSave, type LocalSaveSource } from 'hooks/local-save';
import { getSessionAccess } from 'comp/app/session-access';
import { mergePlan } from 'comp/app/vault-merge';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { credentialChangeVersion } from 'util/kdbxweb/credential-changes';
import { blocksVaultReplacement } from './pending-drafts';
import { beginPendingOperation } from './pending-operations';
import { vaultVersionChanges } from './vault-version-changes';
export type { VaultVersionChange, VaultVersionField } from './vault-version-changes';

type EncryptedSnapshot = { bytes: ArrayBuffer; head: string };
type Guard = () => void;

interface VaultSyncAccess {
    current: Guard;
    maxBytes: number;
    hash(bytes: ArrayBuffer): Promise<string>;
    read(): Promise<ArrayBuffer>;
}

interface VaultSyncStorage extends VaultSyncAccess {
    // Compare exact bytes and retain the previous file in the same transaction.
    // Validate again before the transaction can no longer be aborted.
    commit(expected: ArrayBuffer, next: EncryptedSnapshot, validate: Guard): Promise<void>;
}

function check(value: unknown, message: string): asserts value {
    if (!value) throw Error(message);
}

export type ReceivedVaultRemoval =
    | { pending: true; retry(): Promise<void> }
    | { pending: false; remove(beforeDelete: (store: IDBObjectStore) => void): Promise<void> };

// Recent removal calls back into the registered sync provider. Resolve it
// only when reviewing copies, never while the provider is being registered.
declare function require(module: './recent-removal'): typeof import('./recent-removal');

/** Bind cleanup to the specific received browser copy selected for review.
 * A retry may finish a previously committed list update only. */
export async function receivedVaultRemovals(model: AppModel): Promise<(id: string) => ReceivedVaultRemoval> {
    const { pendingRecentRemovals, removeRecent } = require('./recent-removal');
    const pending = await pendingRecentRemovals(model);
    return id => {
        const info = model.fileInfos.get(id);
        const current = () => !!info && model.fileInfos.get(id) === info && !info.storage && !info.path && !!info.shareSource;
        const job = pending.get(id);
        if (job) return {
            pending: true,
            async retry() {
                check(current() && job.remaining === 'recent', 'received vault changed');
                check(await job.retry() === 'removed', 'recent list update pending');
            }
        };
        return {
            pending: false,
            async remove(beforeDelete) {
                check(await removeRecent(model, id, current, beforeDelete) === 'removed', 'recent list update pending');
            }
        };
    };
}

// Expose the stable root only to the trusted local adapter. On the wire the
// offer ID is derived separately for each pairing.
export function vaultRoot(file: FileModel) {
    return file.db.getDefaultGroup().uuid.id;
}

export function isWritableLocalVault(model: AppModel, file: FileModel, source: LocalSaveSource = 'browser') {
    return file.active && !(file as FileModel & { readOnly?: boolean }).readOnly &&
        !file.demo && matchesLocalSaveSource(file, source) && !file.chalResp && model.files.get(file.id) === file;
}

export function canSyncVault(model: AppModel, file: FileModel) {
    return isWritableLocalVault(model, file) && getSessionAccess(model).state === 'open';
}

export function hasSavedVault(model: AppModel, file: FileModel) {
    const info = model.fileInfos.get(file.id);
    return canSyncVault(model, file) && !!info && !info.storage && !info.cacheInvalid &&
        !file.created && !file.dirty && !file.modified && !file.syncing && !file.syncError;
}

function vaultBaseName(value: string) {
    return value.trim().replace(/\.kdbx$/i, '').trim();
}

function vaultName(value: string | undefined) {
    if (typeof value !== 'string' || /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}/\\:]/u.test(value)) return;
    const name = vaultBaseName(value);
    if (name.length <= 120 && !/^[.\s\p{Cf}]*$/u.test(name)) return name;
}

/** Use the same disambiguation as a new received copy, excluding the copy itself. */
export function browserVaultName(model: AppModel, file: FileModel, proposed: string | undefined) {
    const info = model.fileInfos.get(file.id);
    if (!info || info.id !== file.id || model.files.get(file.id) !== file ||
        file.storage || file.path || info.storage || info.path) return;
    const base = vaultName(proposed);
    if (!base) return;
    const taken = new Set<string>();
    for (const other of [...model.files, ...model.fileInfos]) {
        if (other.id !== file.id && other.name) taken.add(vaultBaseName(other.name).toLowerCase());
    }
    let name = base;
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = base + ' (' + i + ')';
    return name;
}

/** Repair an old received label only when the saved database corroborates the offer. */
export function reconcileVaultName(model: AppModel, file: FileModel, offeredName: string): boolean {
    const info = model.fileInfos.get(file.id);
    if (!info?.shareSource || info.modified || !hasSavedVault(model, file) || blocksVaultReplacement(file.id)) return false;
    const name = browserVaultName(model, file, offeredName);
    if (!name || vaultName(file.db.meta.name) !== vaultName(offeredName) ||
        (file.name === name && info.name === name)) return false;
    info.set({ name });
    file.set({ name });
    model.fileInfos.save();
    return true;
}

// A grant belongs to one unlock, file, database and credential generation.
// Only a successful commit by this grant can advance its database and edit sequence.
function bindVault(model: AppModel, file: FileModel, access: VaultSyncAccess) {
    const session = getSessionAccess(model), epoch = session.epoch, id = file.id;
    function authorized() {
        access.current();
        check(session.isCurrent(epoch) && file.id === id && canSyncVault(model, file), 'vault changed');
    }
    authorized();
    let database = file.db, seq = file.editSeq;
    const { credentials } = database, version = credentialChangeVersion(credentials);
    const { passwordHash, keyFileHash } = credentials;
    const root = database.getDefaultGroup().uuid.id;
    function current() {
        authorized();
        check(file.db === database && database.credentials === credentials &&
            credentialChangeVersion(credentials) === version && credentials.passwordHash === passwordHash &&
            credentials.keyFileHash === keyFileHash && database.getDefaultGroup().uuid.id === root, 'vault changed');
    }
    function guard() {
        current();
        check(file.editSeq === seq && hasSavedVault(model, file) &&
            !blocksVaultReplacement(id), 'vault changed');
    }
    function copy(bytes: ArrayBuffer) {
        check(bytes.byteLength > 0 && bytes.byteLength <= access.maxBytes, 'size');
        return bytes.slice(0);
    }
    async function open(bytes: ArrayBuffer, expectedHead?: string) {
        guard();
        const input = copy(bytes);
        if (expectedHead !== undefined) {
            check(await access.hash(input) === expectedHead, 'version changed');
            guard();
        }
        const db = await Kdbx.load(input, credentials);
        guard();
        check(db.getDefaultGroup().uuid.id === root, 'vault mismatch');
        return db;
    }
    function publish(candidate: Kdbx, bytes: ArrayBuffer) {
        guard();
        // A committed rename is already in the KDBX. setName would create another local edit.
        const name = candidate.meta.name !== database.meta.name
            ? browserVaultName(model, file, candidate.meta.name) : undefined;
        const rename = name ? { name } : {};
        file.db = database = candidate;
        rememberLocalSave(model, file, bytes);
        file.set({ editSeq: ++seq, syncDate: new Date(), ...rename });
        file.setOpenFile({ passwordLength: file.passwordLength });
        file.reload();
        const info = model.fileInfos.get(id)!;
        info.set({ editState: file.getLocalEditState(), syncDate: file.syncDate, ...rename });
        model.fileInfos.save();
        guard();
    }
    function onVaultSaved(callback: () => void) {
        current();
        let active = true, queued = false;
        function unsubscribe() {
            active = false;
            file.off('change:syncing', finished);
            file.off('change:active', closed);
            offSession();
        }
        function closed() { if (!file.active) unsubscribe(); }
        function finished() {
            if (file.syncing || queued) return;
            queued = true;
            // setSyncComplete publishes the remaining save flags in the same turn.
            queueMicrotask(() => {
                queued = false;
                if (!active) return;
                try { current(); } catch { unsubscribe(); return; }
                if (hasSavedVault(model, file)) {
                    try { callback(); } catch { /* An observer cannot interrupt a local save. */ }
                }
            });
        }
        const offSession = session.subscribeInvalidation(unsubscribe);
        file.on('change:active', closed);
        file.on('change:syncing', finished);
        // A local save can finish between confirming the snapshot and sending
        // its receipt. publish() already advanced seq for our own installs.
        if (file.editSeq !== seq) finished();
        return unsubscribe;
    }
    async function snapshot() {
        guard();
        const bytes = copy(await access.read());
        // A reused storage key must not grant access to a different vault.
        await open(bytes);
        const head = await access.hash(bytes);
        guard();
        return { bytes, head };
    }
    return { current, guard, open, copy, publish, onVaultSaved, snapshot };
}

// Reading an older encrypted copy never replaces current edits. It still
// requires the same open database, credential generation and unlocked session.
export function vaultReadGuard(model: AppModel, file: FileModel, access: VaultSyncAccess): Guard {
    return bindVault(model, file, access).current;
}

/** Compare saved versions without installing either one or reading the primary file. */
export async function compareVaultVersions(model: AppModel, file: FileModel, access: VaultSyncAccess,
    before: EncryptedSnapshot, after: EncryptedSnapshot) {
    const { guard, open } = bindVault(model, file, access);
    const { bytes: nextBytes, head: nextHead } = after;
    check(before.head && nextHead, 'missing version');
    // Sequential loads keep peak memory bounded and let a closed view cancel the second read.
    const previous = await open(before.bytes, before.head);
    const next = await open(nextBytes, nextHead);
    guard();
    return vaultVersionChanges(previous, next);
}

// Catalog transfers have no authority to install a vault or write metadata.
export async function readSharedVault(model: AppModel, file: FileModel, access: VaultSyncAccess) {
    const vault = bindVault(model, file, access);
    return { ...await vault.snapshot(), validate: vault.guard };
}

/** Only encrypted snapshots and merge outcomes cross the exchange boundary. */
export function createVaultSyncHost(model: AppModel, file: FileModel, storage: VaultSyncStorage) {
    const { guard, open, copy, publish, onVaultSaved, snapshot } = bindVault(model, file, storage);
    // Keep the expected bytes private. Callers may mutate or transfer their copy.
    let saved: EncryptedSnapshot | undefined;
    function revision(head: string) {
        guard();
        check(saved && saved.head === head, 'stale revision');
        return saved;
    }
    async function reread() {
        const bytes = copy(await storage.read());
        return { bytes, head: await storage.hash(bytes) };
    }
    async function getEncryptedSnapshot() {
        guard();
        const { bytes, head } = saved ? await reread() : await snapshot();
        guard();
        check(!saved || saved.head === head, 'stale revision');
        saved = { bytes, head };
        return { bytes: bytes.slice(0), head };
    }
    async function verifySnapshot(data: ArrayBuffer) {
        guard();
        const bytes = copy(data);
        await open(bytes);
        const head = await storage.hash(bytes);
        guard();
        return { bytes, head };
    }
    // Two independent saves of the same database may differ on disk.
    // Compare their full contents without using either as a merge base.
    async function equivalentSnapshots(left: ArrayBuffer, right: ArrayBuffer) {
        guard();
        const first = copy(left), second = copy(right);
        return mergePlan(undefined, await open(first), await open(second)) === 'equal';
    }
    async function mergeSnapshots(expected: string, data: ArrayBuffer, base?: ArrayBuffer) {
        const local = revision(expected);
        const bytes = copy(data);
        const here = await open(local.bytes);
        const there = await open(bytes);
        const plan = mergePlan(base && await open(base), here, there);
        revision(expected);
        if (plan === 'equal') return { kind: 'equal' } as const;
        if (typeof plan === 'object' && !plan.conflicts.length) {
            // Saving again changes the file version even if the full planned
            // result already exists on one side. Prefer the existing bytes.
            const existing = plan.apply();
            if (existing === 'local') return { kind: 'current' } as const;
            if (existing === 'remote') return { kind: 'merged', bytes } as const;
            const merged = await here.save();
            const verified = plan.verify(await open(merged));
            revision(expected);
            if (verified) return { kind: 'merged', bytes: merged } as const;
        }
        const head = await storage.hash(bytes);
        revision(expected);
        return { kind: 'review', bytes, head } as const;
    }
    async function applySnapshot(expected: string, data: ArrayBuffer) {
        const local = revision(expected);
        const bytes = copy(data);
        const candidate = await open(bytes);
        const head = await storage.hash(bytes);
        const validate = () => { revision(expected); };
        validate();
        const finish = beginPendingOperation(model, file.id);
        try {
            await storage.commit(local.bytes, { bytes, head }, validate);
            validate();
            check(await storage.hash(await storage.read()) === head, 'readback');
            validate();
            publish(candidate, bytes);
            saved = { bytes, head };
            return { bytes: bytes.slice(0), head };
        } finally { finish(); }
    }
    async function updateMetadata(expected: string, write: (bytes: ArrayBuffer, validate: Guard) => Promise<void>) {
        const local = revision(expected);
        const validate = () => { revision(expected); };
        await write(local.bytes.slice(0), validate);
        validate();
    }
    return {
        assertCurrent: guard, getEncryptedSnapshot, verifySnapshot, equivalentSnapshots,
        mergeSnapshots, applySnapshot, updateMetadata, onVaultSaved
    };
}

/** Field choices are only for the local review dialog, never an exchange result. */
export async function reviewVaultMerge(model: AppModel, file: FileModel, access: VaultSyncAccess,
    expected: string, picks: ('local' | 'remote')[],
    authorize: () => Promise<{ base: EncryptedSnapshot; pending: EncryptedSnapshot }>) {
    const { guard, open } = bindVault(model, file, access);
    const choices = picks.slice();
    async function validate() {
        guard();
        const branches = await authorize();
        guard();
        return branches;
    }
    const { base, pending } = await validate();
    check(await access.hash(base.bytes) === base.head && await access.hash(pending.bytes) === pending.head, 'missing baseline');
    guard();
    const bytes = await access.read();
    check(await access.hash(bytes) === expected, 'stale review');
    const here = await open(bytes);
    const plan = mergePlan(await open(base.bytes), here, await open(pending.bytes), choices);
    // Other edits can have resolved a staged conflict since it was captured.
    // Distinguish a verified whole-copy decision from a failed read or stale
    // grant. Only the former may offer to keep the local copy.
    let mode: 'manual' | 'current' | 'merge' = 'merge';
    let prepared: ArrayBuffer | undefined;
    if (plan === 'review') mode = 'manual';
    else if (plan === 'equal') mode = 'current';
    else if (!plan.conflicts.length) {
        const existing = plan.apply();
        if (existing === 'local') mode = 'current';
        else if (existing === 'remote') prepared = pending.bytes.slice(0);
        else {
            const merged = await here.save();
            if (plan.verify(await open(merged))) prepared = merged;
            else mode = 'manual';
        }
    }
    await validate();
    return {
        mode,
        get conflicts() { guard(); return typeof plan === 'object' ? plan.conflicts.slice() : []; },
        async apply() {
            await validate();
            check(mode === 'merge' && typeof plan === 'object', 'manual recovery');
            if (prepared) return prepared.slice(0);
            plan.apply();
            const merged = await here.save();
            check(plan.verify(await open(merged)), 'merge verification');
            await validate();
            return merged;
        }
    };
}
