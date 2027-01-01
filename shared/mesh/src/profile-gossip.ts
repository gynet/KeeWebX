import { check, encode, verify, type Identity } from '@keewebx/crypto';
import { rosterClient, sameClientBinding, verifyClientProfile, type ClientProfile } from './client-profile';
import type { DeviceRoster } from './device-roster';
import { fields, items, maxMembers, validSignature } from './validation';

export const maxProfileUpdates = 8;

/** Slot zero is the owner, followed by the exact signed roster order. A null
 * slot declines delivery (e.g. still awaiting a private introduction). */
export interface ProfileCursor {
    readonly roster: string;
    readonly revisions: readonly (number | null)[];
}

export interface RelayedProfile {
    readonly profile: ClientProfile;
    readonly proof: string;
}

export interface ProfileDelta extends ProfileCursor {
    readonly updates: readonly RelayedProfile[];
}

// A transfer can eventually return to the same owner key. A previous
// profile signature alone cannot authorize its publication on the new list.
function transcript(roster: DeviceRoster, profile: ClientProfile) {
    return encode('kwx/profile-forward/1', roster.signature, profile.clientKey, profile.signature);
}

const issued = new WeakMap<Identity, { roster: string; row: RelayedProfile }>();
export async function authorizeProfileRelay(me: Identity, roster: DeviceRoster, input: ClientProfile) {
    const profile = await verifyClientProfile(input, rosterClient(roster, me.publicKey));
    const saved = issued.get(me);
    if (saved?.roster === roster.signature && profile.signature === saved.row.profile.signature) return saved.row;
    const proof = await me.sign(transcript(roster, profile));
    const row = Object.freeze({ profile, proof });
    issued.set(me, { roster: roster.signature, row });
    return row;
}

export async function verifyRelayedProfile(roster: DeviceRoster, value: unknown) {
    fields(value, ['profile', 'proof']);
    const { profile: raw, proof } = value as RelayedProfile;
    check(validSignature(proof), 'invalid relay proof');
    const key = Object.getOwnPropertyDescriptor(raw, 'clientKey')?.value;
    const profile = await verifyClientProfile(raw, rosterClient(roster, key));
    await verify(profile.clientKey, transcript(roster, profile), proof);
    return Object.freeze({ profile, proof });
}

function keys(roster: DeviceRoster) {
    return [roster.ownerKey, ...roster.members.map(member => member.key)];
}

/** Both endpoints are authenticated independently by the transport and host.
 * A cursor is only a request for updates, never a source of revision floors. */
export async function readProfileDelta(roster: DeviceRoster, local: string, peer: string, input: unknown) {
    rosterClient(roster, local);
    rosterClient(roster, peer);
    fields(input, ['roster', 'revisions', 'updates']);
    const value = input as ProfileDelta;
    check(local !== peer && value.roster === roster.signature, 'stale profile cursor');
    const revisions = items(value.revisions, maxMembers + 1);
    check(revisions.length === roster.members.length + 1 &&
        revisions.every(r => r === null || (Number.isSafeInteger(r) && r >= 0)), 'invalid profile revisions');
    const seen = new Set<string>();
    const updates = await Promise.all(items(value.updates, maxProfileUpdates).map(async row => {
        const verified = await verifyRelayedProfile(roster, row);
        const key = verified.profile.clientKey;
        check(key !== local && !seen.has(key), 'unexpected client update');
        seen.add(key);
        return verified;
    }));
    const cursor: ProfileCursor = Object.freeze({ roster: roster.signature, revisions: Object.freeze(revisions) });
    return { cursor, updates: Object.freeze(updates) };
}

export function sameProfileCursor(a?: ProfileCursor, b?: ProfileCursor) {
    return a === b || !!(a && b && a.roster === b.roster && a.revisions.length === b.revisions.length &&
        a.revisions.every((r, i) => r === b.revisions[i]));
}

/** Reverify even persisted snapshots before relaying them. Do not export
 * anything for another admission, including a previous owner or a withdrawn
 * member. The map contains only locally permitted, introduced identities. */
export async function profileDelta(roster: DeviceRoster, local: string, peer: string,
    profiles: ReadonlyMap<string, RelayedProfile | undefined>, remote?: ProfileCursor): Promise<ProfileDelta> {
    rosterClient(roster, local);
    rosterClient(roster, peer);
    check(local !== peer && profiles.has(local) && profiles.has(peer), 'unknown profile link');
    const members = keys(roster);
    const rows = await Promise.all(members.map(async key => {
        const row = profiles.get(key);
        const binding = rosterClient(roster, key);
        if (row && sameClientBinding(binding, row.profile)) return verifyRelayedProfile(roster, row).catch(() => undefined);
    }));
    const revisions = rows.map((row, i) => profiles.has(members[i]) ? row?.profile.revision ?? 0 : null);
    const updates: RelayedProfile[] = [];
    if (remote?.roster === roster.signature && remote.revisions.length === rows.length) {
        for (const [i, row] of rows.entries()) {
            const revision = remote.revisions[i];
            if (row && row.profile.clientKey !== peer && revision !== null && row.profile.revision > revision) updates.push(row);
            if (updates.length === maxProfileUpdates) break;
        }
    }
    return { roster: roster.signature, revisions, updates };
}

/** Optional updates yield to the roster and grants. If needed, the next
 * cursor requests the remainder without repeating acknowledged revisions. */
export function withProfileDelta(frame: object, delta: ProfileDelta) {
    for (let count = delta.updates.length; count >= 0; count--) {
        const text = JSON.stringify({ ...frame, profileDelta: { ...delta, updates: delta.updates.slice(0, count) } });
        if (new TextEncoder().encode(text).byteLength <= 64 * 1024) return text;
    }
}
