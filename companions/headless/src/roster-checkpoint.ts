import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, encode, hash, isDigest } from '@keewebx/crypto';
import type { Pair } from '@keewebx/p2p/pairing';
import { requirePrivate } from './files';

// A restart remembers the version floor and this admission only. An owner
// must deliver introductions again. No member directory or tickets go to disk.
export interface Checkpoint {
    version: number;
    signature: string;
    admission: string | null;
}

// A direct owner notice can arrive before the first signed list does.
// Persist that decision without inventing a list version or a signature.
type SavedMembership = Checkpoint | { removed: true };

function read(file: string, binding: string): SavedMembership | undefined {
    let fd: number;
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
    }
    try {
        const info = fstatSync(fd);
        requirePrivate(info);
        check(info.size <= 1024, 'invalid roster checkpoint');
        const stored = JSON.parse(readFileSync(fd, 'utf8'));
        check(isDigest(stored?.binding), 'invalid roster binding');
        // Re-pairing the same device also creates a new binding.
        if (stored.binding !== binding) return;
        if (stored.removed === true) return { removed: true };
        const { version, signature, admission } = stored;
        check(Number.isSafeInteger(version) && version > 0 && typeof signature === 'string' &&
            /^[0-9a-f]{128}$/.test(signature) && (admission === null || isDigest(admission)), 'invalid roster checkpoint');
        return { version, signature, admission };
    } finally { closeSync(fd); }
}

export async function rosterCheckpoint(directory: string, owner: Pair, current: () => void) {
    // Backup provenance survives re-pairing. The admission and version floor
    // belong only to this pairing and must survive restarts of that pairing.
    const binding = await hash(encode('headless-roster/v1', owner.networkId, owner.key, owner.secret).buffer);
    current();
    const file = join(directory, 'roster-checkpoint.json');
    const previous = read(file, binding);
    return {
        previous,
        save(value: SavedMembership) {
            current();
            const pending = file + '.' + crypto.randomUUID();
            const fd = openSync(pending, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
            try {
                const record = 'removed' in value ? { binding, removed: true } :
                    { binding, version: value.version, signature: value.signature, admission: value.admission };
                writeFileSync(fd, JSON.stringify(record));
                fsyncSync(fd);
                current();
                renameSync(pending, file);
            } catch (error) {
                unlinkSync(pending);
                throw error;
            } finally { closeSync(fd); }
            const dir = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
            try { fsyncSync(dir); } finally { closeSync(dir); }
        }
    };
}
