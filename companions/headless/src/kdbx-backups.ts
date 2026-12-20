import { createHash } from 'node:crypto';
import { constants, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDigest } from '@keewebx/crypto';
import { maxBytes } from '@keewebx/p2p/transport';
import type { Diagnostic } from './diagnostics';
import { StorageError, storageError } from './errors';
import { assertFile, flushDirectory, publishExport, publishKdbx, requirePrivate, requireSeparateDirectories } from './files';

export interface BackupCopy {
    vaultId: string;
    name: string;
    bytes: ArrayBuffer;
    known(hash: string): boolean;
    current(): void;
}

export type KdbxBackup = (copy: BackupCopy) => Promise<void>;
export class KdbxBackupError extends StorageError {}

const prefix = '.keewebx-';
const suffix = '.owner';

function label(name: string) {
    // Leave space for the ownership marker and a collision suffix even for
    // multibyte names. The display name never supplies a directory.
    const clean = name.normalize('NFC').replace(/\.kdbx$/i, '')
        .replace(/[\x00-\x1f\x7f/\\:*?"<>|\u202a-\u202e\u2066-\u2069]/g, '_')
        .replace(/^[.\s]+|[.\s]+$/g, '');
    return Array.from(clean).slice(0, 48).join('') || 'Vault';
}

function prepare(directory: string, profile: string, store: string) {
    const parent = dirname(directory);
    if (!lstatSync(parent, { throwIfNoEntry: false })) {
        mkdirSync(parent, { mode: 0o700 });
        flushDirectory(dirname(parent));
    }
    if (realpathSync(parent) !== parent) throw new StorageError('unsafe-path');
    for (const root of [profile, store]) {
        if (directory === root || directory.startsWith(root + '/')) throw new StorageError('unsafe-path');
    }
    if (!lstatSync(directory, { throwIfNoEntry: false })) {
        mkdirSync(directory, { mode: 0o700 });
        flushDirectory(parent);
    }
    requirePrivate(lstatSync(directory), true);
    requireSeparateDirectories(profile, directory);
    requireSeparateDirectories(store, directory);
}

// A hidden immutable reservation keeps the friendly filename stable across
// restarts, sender renames, missing files and identically named vaults.
function destination(directory: string, store: string, vaultId: string, name: string) {
    if (!isDigest(vaultId)) throw new StorageError('invalid-id');
    const stem = label(name);
    function owned(marker: string) {
        const stat = lstatSync(marker, { throwIfNoEntry: false });
        return stat?.isFile() && stat.size === 64 && stat.nlink === 1 && readFileSync(marker, 'utf8') === vaultId;
    }
    function bind(filename: string) {
        const marker = join(directory, prefix + filename + suffix);
        requirePrivate(lstatSync(marker));
        const stat = lstatSync(marker, { bigint: true });
        return { path: join(directory, filename), check: () => assertFile(marker, stat) };
    }
    const preferred = stem + '.kdbx';
    if (owned(join(directory, prefix + preferred + suffix))) return bind(preferred);
    for (const marker of readdirSync(directory)) {
        if (marker.startsWith(prefix) && marker.endsWith('.kdbx' + suffix) && owned(join(directory, marker))) {
            return bind(marker.slice(prefix.length, -suffix.length));
        }
    }
    for (const filename of [preferred, stem + '-' + vaultId.slice(0, 16) + '.kdbx']) {
        const marker = join(directory, prefix + filename + suffix);
        if (lstatSync(marker, { throwIfNoEntry: false }) || lstatSync(join(directory, filename), { throwIfNoEntry: false })) continue;
        publishExport(store, marker, Buffer.from(vaultId));
        return bind(filename);
    }
    throw new StorageError('already-exists');
}

async function update(path: string, copy: BackupCopy, check: () => void) {
    const bytes = Buffer.from(copy.bytes);
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (existing) {
        requirePrivate(existing);
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        let previous;
        try {
            const info = await file.stat();
            requirePrivate(info);
            if (info.size > maxBytes) throw new StorageError('already-exists');
            previous = await file.stat({ bigint: true });
            const data = await file.readFile();
            check();
            assertFile(path, previous);
            if (data.equals(bytes)) {
                flushDirectory(dirname(path));
                return 'current';
            }
            // Only advance a known version. An independently edited KDBX
            // belongs to its user and must not be overwritten by a sync.
            if (!copy.known(createHash('sha256').update(data).digest('hex'))) throw new StorageError('already-exists');
        } finally { await file.close(); }
        await publishKdbx(path, bytes, check, previous);
    } else {
        await publishKdbx(path, bytes, check);
    }
    return 'updated';
}

export function kdbxBackups(directory: string, profile: string, store: string, diagnostic?: Diagnostic): KdbxBackup {
    return async copy => {
        const start = performance.now();
        try {
            copy.current();
            prepare(directory, profile, store);
            const output = destination(directory, store, copy.vaultId, copy.name);
            const result = await update(output.path, copy, () => {
                copy.current();
                output.check();
            });
            diagnostic?.(result === 'updated' ? 'kdbx.updated' : 'kdbx.current', { durationMs: performance.now() - start });
        } catch (error) {
            const reason = storageError(error).code;
            diagnostic?.('kdbx.failed', { reason, durationMs: performance.now() - start });
            throw new KdbxBackupError(reason);
        }
    };
}
