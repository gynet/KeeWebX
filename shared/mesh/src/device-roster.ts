import { check, isDigest, verify, type Identity } from '@keewebx/crypto';
import { fields, items, maxMembers, validEpoch, validKey, validSignature } from './validation';

/** Only public device metadata travels with the roster. A fresh admission
 * identifies a single stay on the network, even if the same key rejoins. */
export interface RosterDevice {
    key: string;
    admission: string;
    name: string;
    kind?: 'desktop' | 'mobile' | 'headless';
}

export interface DeviceRoster {
    networkId: string;
    ownerKey: string;
    version: number;
    members: RosterDevice[];
    signature: string;
}

// A structured clone (including an IndexedDB read) requires fresh verification.
const verifiedRosters = new WeakSet<DeviceRoster>();
export const isVerifiedRoster = (value: DeviceRoster) => verifiedRosters.has(value);

type Body = Omit<DeviceRoster, 'signature'>;

export function copyDevice(member: RosterDevice): RosterDevice {
    const hasKind = member != null && Object.prototype.hasOwnProperty.call(member, 'kind');
    fields(member, hasKind ? ['key', 'admission', 'name', 'kind'] : ['key', 'admission', 'name']);
    const { key, admission, name } = member;
    check(validKey(key) && isDigest(admission), 'device admission');
    // Older pairings can have an empty display name.
    check(typeof name === 'string' && name.length <= 50 && name === name.trim() &&
        !/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(name), 'device name');
    if (!hasKind) return Object.freeze({ key, admission, name });
    const { kind } = member;
    check(kind === 'desktop' || kind === 'mobile' || kind === 'headless', 'device kind');
    return Object.freeze({ key, admission, name, kind });
}

function body(networkId: string, ownerKey: string, version: number, input: RosterDevice[], issuing: boolean): Body {
    check(isDigest(networkId) && validKey(ownerKey) && validEpoch(version), 'device roster header');
    const members = items(input, maxMembers).map(copyDevice);
    if (issuing) members.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    const admissions = new Set<string>();
    for (const [index, member] of members.entries()) {
        check(member.key !== ownerKey && (!index || members[index - 1].key < member.key), 'device roster members');
        check(!admissions.has(member.admission), 'duplicate device admission');
        admissions.add(member.admission);
    }
    Object.freeze(members);
    return { networkId, ownerKey, version, members };
}

function message({ networkId, ownerKey, version, members }: Body) {
    return new TextEncoder().encode(JSON.stringify([
        'kwx/device-roster/1', networkId, ownerKey, version,
        members.map(({ key, admission, name, kind }) => [key, admission, name, kind ?? null])
    ]));
}

async function verified(list: Body, data: Uint8Array<ArrayBuffer>, signature: string): Promise<DeviceRoster> {
    check(validSignature(signature), 'device roster signature');
    await verify(list.ownerKey, data, signature);
    const roster = Object.freeze({ ...list, signature });
    verifiedRosters.add(roster);
    return roster;
}

export async function issueDeviceRoster(identity: Identity, networkId: string, version: number,
    members: RosterDevice[]): Promise<DeviceRoster> {
    const list = body(networkId, identity.publicKey, version, members, true);
    const data = message(list);
    return verified(list, data, await identity.sign(data.slice()));
}

/** Both pins come from local membership, independently of the forwarding peer. */
export async function verifyDeviceRoster(value: unknown, pin: Pick<DeviceRoster, 'networkId' | 'ownerKey'>): Promise<DeviceRoster> {
    fields(value, ['networkId', 'ownerKey', 'version', 'members', 'signature']);
    const { networkId, ownerKey, version, members, signature } = value as DeviceRoster;
    check(networkId === pin.networkId && ownerKey === pin.ownerKey, 'device roster identity');
    const list = body(networkId, ownerKey, version, members, false);
    return verified(list, message(list), signature);
}

/** Compare verified snapshots. A full list can skip versions, but neither a
 * replay nor a different list with the same version can replace it. */
export function newerRoster(previous: DeviceRoster | undefined, incoming: DeviceRoster): boolean {
    return !previous || (previous.networkId === incoming.networkId && previous.ownerKey === incoming.ownerKey &&
        incoming.version > previous.version);
}
