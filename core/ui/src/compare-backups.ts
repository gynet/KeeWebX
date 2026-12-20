import { ByteUtils, Kdbx } from 'kdbxweb';
import { BackupHistoryError, readBackupVersion, type BackupVersion } from '@keewebx/backup-history/storage';
import { getSessionAccess } from 'comp/app/session-access';
import { historyCaptureEnabled } from 'comp/app/vault-history';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { credentialChangeVersion } from 'util/kdbxweb/credential-changes';
import { hasPendingDrafts } from './pending-drafts';
import { vaultVersionChanges } from './vault-version-changes';

/** The archive is newest first and interleaves all vaults in this browser. */
export function previousBackups(versions: readonly BackupVersion[]) {
    const previous = new Map<BackupVersion, BackupVersion>();
    const latest = new Map<string, BackupVersion>();
    for (const version of versions) {
        const newer = latest.get(version.vaultId);
        if (newer) previous.set(newer, version);
        latest.set(version.vaultId, version);
    }
    return previous;
}

/** Bind a comparison to this unlock. Read the two local snapshots only on demand. */
export function backupComparison(model: AppModel, file: FileModel, before: BackupVersion, after: BackupVersion) {
    const { id, db, editSeq } = file;
    const session = getSessionAccess(model), epoch = session.epoch;
    if (before.vaultId !== id || after.vaultId !== id || before.id === after.id ||
        !file.active || file.demo || !db || session.state !== 'open') return;
    const root = db.getDefaultGroup().uuid.id;
    const { credentials } = db, generation = credentialChangeVersion(credentials);
    const { passwordHash, keyFileHash } = credentials;
    const current = () => session.isCurrent(epoch) && session.state === 'open' && historyCaptureEnabled(model) &&
        file.active && !file.demo && !file.chalResp && !file.syncing && !hasPendingDrafts(id) &&
        file.id === id && model.files.get(id) === file && file.editSeq === editSeq && file.db === db &&
        db.getDefaultGroup().uuid.id === root && db.credentials === credentials &&
        credentialChangeVersion(credentials) === generation && !!(passwordHash || keyFileHash) &&
        credentials.passwordHash === passwordHash && credentials.keyFileHash === keyFileHash;
    if (!current()) return;

    return async (signal: AbortSignal) => {
        const guard = () => {
            signal.throwIfAborted();
            if (!current()) throw new BackupHistoryError('canceled');
        };
        async function read(version: BackupVersion) {
            guard();
            const bytes = await readBackupVersion(version, signal);
            try {
                guard();
                const copy = await Kdbx.load(bytes, credentials);
                guard();
                if (copy.getDefaultGroup().uuid.id !== root) throw new BackupHistoryError('verification');
                return copy;
            } finally { ByteUtils.zeroBuffer(bytes); }
        }
        const previous = await read(before);
        const next = await read(after);
        guard();
        return vaultVersionChanges(previous, next);
    };
}
