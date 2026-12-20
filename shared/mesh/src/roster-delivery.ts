import { check, isDigest, nonce, type Identity } from '@keewebx/crypto';
import { issueDeviceRoster, newerRoster, verifyDeviceRoster, type DeviceRoster, type RosterDevice } from './device-roster';

export interface RosterPeer {
    key: string;
    secret: string;
    readonly networkId?: string;
    readonly ownerKey?: string;
    readonly roster?: true;
    admission?: string;
    kind?: RosterDevice['kind'];
    proposedName?: string;
}

export interface PublishedRoster {
    roster: DeviceRoster;
    tickets: { first: string; second: string; secret: string }[];
}

type Pin = Pick<DeviceRoster, 'ownerKey' | 'networkId'>;

function belongs(device: RosterPeer, pin: Pin) {
    return device.roster === true && device.ownerKey === pin.ownerKey && device.networkId === pin.networkId;
}

const ticketKey = (first: string, second: string) => first < second ? first + second : second + first;

// A ticket introduces exactly two admissions. Direct pairing secrets never
// leave the owner's directory, even when the same device joins again.
export async function publishRoster(me: Identity, networkId: string, version: number, devices: readonly RosterPeer[],
    previous?: PublishedRoster): Promise<PublishedRoster> {
    const pin = { ownerKey: me.publicKey, networkId };
    const members: RosterDevice[] = [];
    const reserved = new Set([networkId, ...devices.map(device => device.secret)]);
    for (const device of devices) {
        if (!belongs(device, pin) || !isDigest(device.admission)) continue;
        check(!reserved.has(device.admission), 'invalid admission');
        members.push({ key: device.key, admission: device.admission, name: device.proposedName ?? '',
            ...(device.kind && { kind: device.kind }) });
    }
    for (const member of members) reserved.add(member.admission);
    const roster = await issueDeviceRoster(me, networkId, version, members);
    const reusable = new Map<string, string>();
    if (previous) {
        const old = await verifyDeviceRoster(previous.roster, pin);
        const oldAdmissions = new Map(old.members.map(member => [member.key, member.admission]));
        const active = new Set(roster.members.filter(member => oldAdmissions.get(member.key) === member.admission)
            .map(member => member.admission));
        for (const { first, second, secret } of previous.tickets) {
            if (!active.has(first) || !active.has(second)) continue;
            const pair = ticketKey(first, second);
            check(first !== second && !reusable.has(pair) && isDigest(secret), 'invalid introduction');
            reusable.set(pair, secret);
        }
        // Silently rotating a missing ticket would strand two existing peers.
        check(reusable.size === active.size * (active.size - 1) / 2, 'missing introduction');
    }
    const tickets: PublishedRoster['tickets'] = [];
    for (const [index, member] of roster.members.entries()) {
        const first = member.admission;
        for (let j = index + 1; j < roster.members.length; j++) {
            const second = roster.members[j].admission;
            const secret = reusable.get(ticketKey(first, second)) ?? nonce();
            check(isDigest(secret) && !reserved.has(secret), 'invalid introduction');
            reserved.add(secret);
            tickets.push({ first, second, secret });
        }
    }
    return { roster, tickets };
}

export function rosterMessage({ roster, tickets }: PublishedRoster, recipient: RosterPeer): string {
    const target = roster.members.find(member => member.key === recipient.key);
    check(belongs(recipient, roster) && target && target.admission === recipient.admission, 'stale recipient');
    const secrets = new Map<string, string>();
    for (const { first, second, secret } of tickets) {
        if (first === target.admission) secrets.set(second, secret);
        if (second === target.admission) secrets.set(first, secret);
    }
    const introductions = roster.members.filter(member => member !== target).map(({ key, admission }) => {
        const secret = secrets.get(admission);
        check(isDigest(secret) && secret !== recipient.secret, 'missing introduction');
        return { key, secret };
    });
    return JSON.stringify({ roster, introductions });
}

function readIntroductions(input: unknown, members: RosterDevice[], localKey: string, owner: RosterPeer) {
    const tickets = new Map<string, string>();
    if (input === undefined) return tickets;
    check(Array.isArray(input) && input.length < members.length, 'invalid introductions');
    const secrets = new Set([owner.secret]);
    for (const item of input) {
        check(item && typeof item === 'object' && Object.keys(item).length === 2, 'invalid introduction');
        const { key, secret } = item;
        check(key !== localKey && members.some(member => member.key === key) && !tickets.has(key) &&
            isDigest(secret) && !secrets.has(secret), 'invalid introduction');
        secrets.add(secret);
        tickets.set(key, secret);
    }
    return tickets;
}

/** Apply a signed snapshot without mutating the live directory. Only the
 * owner's direct channel may provide private introductions. Forwarded lists
 * can revoke former admissions but cannot establish new connections. */
export async function receiveRoster(pin: Pin, localKey: string, from: RosterPeer, list: readonly RosterPeer[],
    previous: DeviceRoster | undefined, message: string): Promise<{
        roster: DeviceRoster; devices: RosterPeer[]; removed: boolean;
    } | undefined> {
    const envelope = JSON.parse(message);
    const roster = await verifyDeviceRoster(envelope?.roster, pin);
    const { introductions } = envelope;
    check(Object.keys(envelope).length === (introductions === undefined ? 1 : 2), 'invalid roster envelope');
    if (localKey === pin.ownerKey) return;
    const direct = from.key === pin.ownerKey;
    check(direct || introductions === undefined, 'owner introductions only');
    const owner = list.find(device => device.key === pin.ownerKey);
    const sender = list.find(device => device.key === from.key);
    if (!owner || !belongs(owner, pin) || !sender || !belongs(sender, pin) || !belongs(from, pin) ||
        sender.secret !== from.secret || from.key === localKey) return;
    if (!direct) {
        const matches = (peer: RosterDevice) => peer.key === sender.key && peer.admission === sender.admission;
        if (sender.admission !== from.admission || (previous && !previous.members.some(matches)) ||
            !roster.members.some(matches)) return;
    }

    const newer = newerRoster(previous, roster);
    // The owner can deliver a private ticket after the same public snapshot
    // has already arrived from another member. Never accept a same-version fork.
    if (!newer && (!direct || previous?.signature !== roster.signature || introductions === undefined)) return;
    const local = roster.members.find(member => member.key === localKey);
    if (!local || (previous && previous.members.find(member => member.key === localKey)?.admission !== local.admission)) {
        return newer ? { roster, devices: [], removed: true } : undefined;
    }

    const tickets = readIntroductions(introductions, roster.members, localKey, owner);
    const devices: RosterPeer[] = [owner];
    let added = false;
    for (const member of roster.members) {
        if (member.key === localKey) continue;
        const old = list.find(device => device.key === member.key);
        const retained = old && belongs(old, pin) && old.admission === member.admission ? old : undefined;
        const ticket = tickets.get(member.key);
        if (retained && ticket) check(ticket === retained.secret, 'changed introduction');
        const secret = retained?.secret ?? ticket;
        if (!secret) continue;
        if (!retained) {
            check(!list.some(device => device.secret === secret), 'reused introduction');
            added = true;
        }
        devices.push({ key: member.key, secret, ownerKey: roster.ownerKey, networkId: roster.networkId,
            roster: true, admission: member.admission, ...(member.name && { proposedName: member.name }),
            ...(member.kind && { kind: member.kind }) });
    }
    if (!newer && !added) return;
    return { roster, devices, removed: false };
}
