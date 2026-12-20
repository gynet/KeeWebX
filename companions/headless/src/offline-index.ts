import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { OfflineGrant } from '@keewebx/sync/offline';
import { StorageError, storageError } from './errors';
import { assertFile, flushDirectory, publishFile, requirePrivate } from './files';

const maxRecords = 8192;
const maxBytes = 16 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const fields = [
    'networkId', 'roster', 'owner', 'node', 'recipient', 'sourceId', 'id', 'name', 'head', 'signature'
] as const satisfies readonly (keyof OfflineGrant)[];

// Check only the storage shape here. The caller must authenticate every
// grant and match the live roster before it can disclose a single offer.
function records(value: unknown): value is OfflineGrant[] {
    if (!Array.isArray(value) || value.length > maxRecords) return false;
    for (const grant of value) {
        if (!grant || typeof grant !== 'object' || Array.isArray(grant)) return false;
        const extended = Object.hasOwn(grant, 'edits');
        if ((extended && typeof grant.edits !== 'string') || Object.keys(grant).length !== fields.length + Number(extended) ||
            !fields.every(key => Object.hasOwn(grant, key) && typeof grant[key] === 'string')) return false;
    }
    return true;
}

function decode(bytes: Buffer): OfflineGrant[] {
    try {
        const data = JSON.parse(decoder.decode(bytes));
        if (data?.version === 1 && records(data.grants)) return data.grants;
    } catch { /* Never report parser errors containing private data. */ }
    return [];
}

/** A disposable cache in the single-writer device profile. No backup or
 * roster file is ever opened, rewritten or needed to recover this index. */
export function offlineIndex(directory: string, current: () => void) {
    const root = resolve(directory);
    const file = join(root, 'offline-index.json');
    function guard() {
        current();
        if (!directory.trim() || realpathSync(root) !== root) throw new StorageError('unsafe-path');
        requirePrivate(lstatSync(root), true);
    }
    function read(): OfflineGrant[] {
        try {
            guard();
            if (!lstatSync(file, { throwIfNoEntry: false })) return [];
            const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            try {
                const original = fstatSync(fd, { bigint: true });
                requirePrivate(fstatSync(fd));
                if (!original.size || original.size > maxBytes) return [];
                const bytes = Buffer.alloc(Number(original.size));
                if (readSync(fd, bytes) !== bytes.byteLength) return [];
                guard();
                assertFile(file, original);
                return decode(bytes);
            } finally { closeSync(fd); }
        } catch (error) { throw storageError(error); }
    }
    function write(all: OfflineGrant[]) {
        try {
            guard();
            const previous = lstatSync(file, { throwIfNoEntry: false });
            if (previous) {
                requirePrivate(previous);
                // Persist the empty state before even serializing a replacement.
                // A failed or interrupted revocation must never restore old grants.
                unlinkSync(file);
                flushDirectory(root);
            }
            if (!records(all)) throw new StorageError('integrity');
            if (!all.length) return;
            const data = JSON.stringify({ version: 1, grants: all });
            if (Buffer.byteLength(data) > maxBytes) throw new StorageError('storage-full');
            const written = publishFile(file + '.' + crypto.randomUUID(), file, data, guard);
            flushDirectory(root);
            assertFile(file, written);
        } catch (error) { throw storageError(error); }
    }
    return { read, write };
}
