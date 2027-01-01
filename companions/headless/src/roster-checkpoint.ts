import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, encode, hash, isDigest } from '@keewebx/crypto';
import type { RosterPeer } from '@keewebx/mesh';
import type { Pair } from '@keewebx/p2p/pairing';
import { requirePrivate } from './files';

// Retain established browser bindings for roster recovery. A binding can
// carry a signed directory, but cannot itself admit a device after restart.
export interface Checkpoint {
    version: number;
    signature: string;
    admission: string | null;
    handoff?: { owner: Pair; members: RosterPeer[] };
}

// A direct owner notice can arrive before the first signed list does.
// Persist that decision without inventing a list version or a signature.
type SavedMembership = Checkpoint | { removed: true };

const maxCheckpointBytes = 32 * 1024; // Up to 64 bindings, with no device names or roster payload.

function readHandoff(value: unknown, networkId: string | undefined): Checkpoint['handoff'] {
    if (value === undefined) return;
    check(isDigest(networkId) && value && typeof value === 'object' &&
        'owner' in value && 'members' in value && Array.isArray(value.members) &&
        value.members.length < 64, 'invalid transferred roster');
    const keys = new Set<string>();
    const secrets = new Set<string>();
    const admissions = new Set<string>();
    function pair(input: unknown) {
        check(input && typeof input === 'object' && 'key' in input && 'secret' in input &&
            typeof input.key === 'string' && /^04[0-9a-f]{128}$/.test(input.key) &&
            isDigest(input.secret) && !keys.has(input.key) && !secrets.has(input.secret), 'invalid transferred peer');
        keys.add(input.key);
        secrets.add(input.secret);
        return { key: input.key, secret: input.secret };
    }
    const owner = pair(value.owner);
    const pin = { ownerKey: owner.key, networkId, roster: true } as const;
    const members = value.members.map((entry: unknown): RosterPeer => {
        const peer = pair(entry);
        check(entry && typeof entry === 'object' && 'admission' in entry && isDigest(entry.admission) &&
            !admissions.has(entry.admission), 'invalid transferred admission');
        admissions.add(entry.admission);
        const kind = 'kind' in entry ? entry.kind : undefined;
        check(kind === undefined || kind === 'mobile' || kind === 'desktop' || kind === 'headless',
            'invalid transferred device type');
        return { ...peer, ...pin, admission: entry.admission, kind };
    });
    return { owner: { ...owner, ...pin }, members };
}

function read(file: string, binding: string, original: Pair): SavedMembership | undefined {
    let fd: number;
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
    }
    try {
        const info = fstatSync(fd);
        requirePrivate(info);
        check(info.size <= maxCheckpointBytes, 'invalid roster checkpoint');
        const stored = JSON.parse(readFileSync(fd, 'utf8'));
        check(isDigest(stored?.binding), 'invalid roster binding');
        // Re-pairing the same device also creates a new binding.
        if (stored.binding !== binding) return;
        if (stored.removed === true) return { removed: true };
        const { version, signature, admission } = stored;
        check(Number.isSafeInteger(version) && version > 0 && typeof signature === 'string' &&
            /^[0-9a-f]{128}$/.test(signature) && (admission === null || isDigest(admission)), 'invalid roster checkpoint');
        check(stored.members === undefined || stored.handoff === undefined, 'ambiguous roster bindings');
        const links = stored.members === undefined ? stored.handoff : { owner: original, members: stored.members };
        return { version, signature, admission, handoff: readHandoff(links, original.networkId) };
    } finally { closeSync(fd); }
}

export async function rosterCheckpoint(directory: string, owner: Pair, current: () => void) {
    // Backup provenance survives re-pairing. The admission and version floor
    // belong only to this pairing and must survive restarts of that pairing.
    const binding = await hash(encode('headless-roster/v1', owner.networkId, owner.key, owner.secret).buffer);
    current();
    const file = join(directory, 'roster-checkpoint.json');
    const previous = read(file, binding, owner);
    function bindings(handoff: Checkpoint['handoff']) {
        if (!handoff) return;
        const members = handoff.members.map(({ key, secret, admission, kind }) => ({ key, secret, admission, kind }));
        const { key, secret } = handoff.owner;
        // The original owner is already pinned by the profile. Leaving
        // handoff absent also lets older releases recover via that owner.
        if (key === owner.key && secret === owner.secret) return members.length ? { members } : undefined;
        return { handoff: { owner: { key, secret }, members } };
    }
    return {
        previous, binding,
        save(value: SavedMembership) {
            current();
            const pending = file + '.' + crypto.randomUUID();
            const fd = openSync(pending, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
            try {
                const record = 'removed' in value ? { binding, removed: true } : {
                    binding, version: value.version, signature: value.signature, admission: value.admission,
                    ...bindings(value.handoff)
                };
                const data = JSON.stringify(record);
                check(Buffer.byteLength(data) <= maxCheckpointBytes, 'invalid roster checkpoint');
                writeFileSync(fd, data);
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
