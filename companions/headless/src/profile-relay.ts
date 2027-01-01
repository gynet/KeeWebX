import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, type Identity } from '@keewebx/crypto';
import { authorizeProfileRelay, newerClientProfile, profileDelta, rosterClient, sameClientDetails, signClientProfile,
    verifyClientProfile, verifyRelayedProfile, type ClientDetails, type RelayedProfile, type DeviceRoster, type ProfileCursor } from '@keewebx/mesh';
import { version } from '../package.json';
import { flushDirectory, requirePrivate } from './files';

// Kept separate from the authoritative rollback checkpoint. An invalid cache
// can suppress optional profile exchange but can never admit or retain a peer.
const maxBytes = 96 * 1024;
function restore(file: string, binding: string) {
    let fd: number;
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
    }
    try {
        const info = fstatSync(fd);
        requirePrivate(info);
        check(info.size <= maxBytes, 'invalid client profile cache');
        const saved = JSON.parse(readFileSync(fd, 'utf8'));
        if (saved?.binding !== binding) return [];
        check(Array.isArray(saved.rows) && saved.rows.length <= 65, 'invalid client profile cache');
        return saved.rows as RelayedProfile[];
    } finally { closeSync(fd); }
}

function persist(directory: string, file: string, binding: string, rows: readonly RelayedProfile[], current: () => void) {
    const data = JSON.stringify({ binding, rows });
    check(Buffer.byteLength(data) <= maxBytes, 'client profile cache full');
    current();
    const pending = file + '.' + crypto.randomUUID();
    const fd = openSync(pending, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
        writeFileSync(fd, data);
        fsyncSync(fd);
        current();
        renameSync(pending, file);
    } catch (error) {
        unlinkSync(pending);
        throw error;
    } finally { closeSync(fd); }
    flushDirectory(directory);
}

/** Open only after durable re-admission. Reconstruct the allowed slots from
 * the signed roster. No stored row, including our own, supplies a role. */
export async function openProfileRelay(directory: string, binding: string, local: Identity,
    roster: DeviceRoster, current: () => void, name = 'Headless') {
    const self = rosterClient(roster, local.publicKey);
    check(self.role === 'headless', 'headless profile required');
    const file = join(directory, 'client-profiles.json');
    const stored = restore(file, binding);
    const keys = [roster.ownerKey, ...roster.members.map(row => row.key)];
    let rows = new Map<string, RelayedProfile | undefined>(keys.map(key => [key, undefined]));
    for (const raw of stored) {
        const row = await verifyRelayedProfile(roster, raw).catch(() => undefined);
        if (!row) continue;
        const key = row.profile.clientKey;
        if (newerClientProfile(rows.get(key)?.profile, row.profile)) rows.set(key, row);
    }
    const previous = rows.get(self.clientKey);
    const original = stored.find(row => row?.profile?.clientKey === self.clientKey);
    const prior = previous?.profile ?? await verifyClientProfile(original?.profile, self).catch(() => undefined);
    const details: ClientDetails = { clientType: 'headless', name, version, capabilities: [], vapidPublicKey: null };
    const profile = prior && sameClientDetails(prior, details) ? prior :
        await signClientProfile(local, self, (prior?.revision ?? 0) + 1, details);
    if (!previous || previous.profile !== profile) {
        rows.set(self.clientKey, await authorizeProfileRelay(local, roster, profile));
    }
    const write = (next: typeof rows) => {
        const values = [...next.values()].filter((row): row is RelayedProfile => !!row);
        persist(directory, file, binding, values, current);
    };
    current();
    if (stored.length !== [...rows.values()].filter(Boolean).length || rows.get(self.clientKey) !== previous) write(rows);
    return {
        roster,
        send(peer: string, remote?: ProfileCursor) {
            return profileDelta(roster, self.clientKey, peer, rows, remote);
        },
        // Only verified results of readProfileDelta enter this queue. Compare
        // against the durable floor, even if another peer supplied the update.
        install(updates: readonly RelayedProfile[]) {
            const next = new Map(rows);
            let changed = false;
            for (const row of updates) {
                const key = row.profile.clientKey;
                check(key !== self.clientKey && rows.has(key), 'invalid profile relay');
                if (!newerClientProfile(next.get(key)?.profile, row.profile)) continue;
                next.set(key, row);
                changed = true;
            }
            if (changed) {
                write(next);
                rows = next;
            }
            return changed;
        }
    };
}
