import { check, isDigest, nonce, type Identity } from '@keewebx/crypto';
import { issueDeviceRoster, newerRoster, verifyDeviceRoster, type DeviceRoster, type RosterDevice } from './device-roster';
import type { OwnerTransfer } from './owner-transfer';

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
    /** Admissions already linked to one another before the current owner took over. */
    inherited?: string[];
}

type Pin = Pick<DeviceRoster, 'ownerKey' | 'networkId'>;

function belongs(device: RosterPeer, pin: Pin) {
    return device.roster === true && device.ownerKey === pin.ownerKey && device.networkId === pin.networkId;
}

const ticketKey = (first: string, second: string) => first < second ? first + second : second + first;

function inheritedAdmissions({ roster, inherited = [] }: PublishedRoster) {
    check(Array.isArray(inherited) && inherited.length <= roster.members.length, 'invalid inherited admissions');
    const members = new Set(roster.members.map(member => member.admission));
    const result = new Set<string>();
    for (const admission of inherited) {
        check(members.has(admission) && !result.has(admission), 'invalid inherited admissions');
        result.add(admission);
    }
    return result;
}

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
    const active = new Set<string>();
    const inherited = new Set<string>();
    if (previous) {
        const old = await verifyDeviceRoster(previous.roster, pin);
        const oldAdmissions = new Map(old.members.map(member => [member.key, member.admission]));
        const prior = inheritedAdmissions(previous);
        for (const { key, admission } of roster.members) {
            if (oldAdmissions.get(key) !== admission) continue;
            active.add(admission);
            if (prior.has(admission)) inherited.add(admission);
        }
        for (const { first, second, secret } of previous.tickets) {
            if (!active.has(first) || !active.has(second)) continue;
            const pair = ticketKey(first, second);
            check(first !== second && !reusable.has(pair) && isDigest(secret) &&
                !(inherited.has(first) && inherited.has(second)), 'invalid introduction');
            reusable.set(pair, secret);
        }
    }
    const tickets: PublishedRoster['tickets'] = [];
    for (const [index, member] of roster.members.entries()) {
        const first = member.admission;
        for (let j = index + 1; j < roster.members.length; j++) {
            const second = roster.members[j].admission;
            if (inherited.has(first) && inherited.has(second)) continue;
            // Never silently replace a missing ticket for two continuing members.
            const secret = active.has(first) && active.has(second) ? reusable.get(ticketKey(first, second)) : nonce();
            check(secret !== undefined, 'missing introduction');
            check(isDigest(secret) && !reserved.has(secret), 'invalid introduction');
            reserved.add(secret);
            tickets.push({ first, second, secret });
        }
    }
    return { roster, tickets, ...(inherited.size && { inherited: [...inherited] }) };
}

export function rosterMessage(snapshot: PublishedRoster, recipient: RosterPeer): string {
    const { roster, tickets } = snapshot;
    const target = roster.members.find(member => member.key === recipient.key);
    check(belongs(recipient, roster) && target && target.admission === recipient.admission, 'stale recipient');
    const inherited = inheritedAdmissions(snapshot);
    const linked = (admission: string) => inherited.has(target.admission) && inherited.has(admission);
    const secrets = new Map<string, string>();
    const used = new Set<string>();
    for (const { first, second, secret } of tickets) {
        if (first !== target.admission && second !== target.admission) continue;
        const other = first === target.admission ? second : first;
        check(first !== second && !linked(other) && !secrets.has(other) && !used.has(secret), 'invalid introduction');
        secrets.set(other, secret);
        used.add(secret);
    }
    const introductions = [];
    for (const { key, admission } of roster.members) {
        if (admission === target.admission || linked(admission)) continue;
        const secret = secrets.get(admission);
        check(isDigest(secret) && secret !== recipient.secret, 'missing introduction');
        introductions.push({ key, secret });
    }
    return JSON.stringify({ roster, introductions });
}

function readIntroductions(input: unknown, members: readonly Pick<RosterDevice, 'key'>[], localKey: string, owner: RosterPeer) {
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

function memberPeer(pin: Pin, member: RosterDevice, secret: string): RosterPeer {
    return { key: member.key, secret, ownerKey: pin.ownerKey, networkId: pin.networkId,
        roster: true, admission: member.admission, ...(member.name && { proposedName: member.name }),
        ...(member.kind && { kind: member.kind }) };
}

function resolveLink(peers: readonly RosterPeer[], retained: RosterPeer | undefined, ticket: string | undefined) {
    if (ticket === undefined) return retained?.secret;
    if (retained) check(ticket === retained.secret, 'changed introduction');
    else check(!peers.some(peer => peer.secret === ticket), 'reused introduction');
    return ticket;
}

/** Project an already verified transfer onto this device's own pairings.
 * Only the former owner's direct delivery can supplement an offline member's
 * directory. Neither participant in the handoff may rely on a supplement. */
export function applyOwnerTransfer(localKey: string, peers: readonly RosterPeer[], previous: DeviceRoster | undefined,
    { offer, next }: OwnerTransfer, introductions?: { key: string; secret: string }[]):
    { devices: RosterPeer[]; removed: boolean } | undefined {
    const { from, to, toAdmission, networkId } = offer;
    const original = { networkId, ownerKey: from };
    if (previous && (previous.networkId !== networkId || previous.ownerKey !== from ||
        previous.version >= next.version)) return;
    // Reconstruct the membership at handoff. A device may have left and
    // rejoined under the same key while this editor was offline.
    const recipients = [{ key: to, admission: toAdmission }, ...next.members.filter(member => member.key !== from)];
    const admissions = new Map(recipients.map(member => [member.key, member.admission]));
    const admission = admissions.get(localKey);
    const previousLocal = previous?.members.find(member => member.key === localKey);
    if (localKey !== from && (!admission || (previous && previousLocal?.admission !== admission))) {
        return { devices: [], removed: true };
    }
    const participant = localKey === from || localKey === to;
    if (participant && previous?.signature !== offer.previousSignature) return;
    const links = new Map<string, RosterPeer>();
    for (const peer of peers) {
        if (!belongs(peer, original) || peer.admission !== admissions.get(peer.key)) continue;
        check(!links.has(peer.key), 'duplicate member');
        links.set(peer.key, peer);
    }
    const owner = links.get(from);
    if (localKey !== from && !owner) return;
    let tickets = new Map<string, string>();
    if (introductions !== undefined && !participant && owner) {
        check(Array.isArray(introductions), 'invalid introductions');
        const current = introductions.filter(item => {
            check(item && typeof item.key === 'string' && item.key !== from, 'invalid introduction');
            return admissions.has(item.key);
        });
        tickets = readIntroductions(current, recipients, localKey, owner);
    }

    const devices: RosterPeer[] = [];
    if (localKey !== to) {
        const retained = links.get(to);
        const secret = resolveLink(peers, retained, tickets.get(to));
        if (!secret) return;
        devices.push({ key: to, secret, networkId, ownerKey: to, roster: true,
            ...(retained?.kind && { kind: retained.kind }),
            ...(retained?.proposedName && { proposedName: retained.proposedName }) });
    }
    for (const member of next.members) {
        if (member.key === localKey) continue;
        const secret = resolveLink(peers, links.get(member.key), tickets.get(member.key));
        if (!secret) {
            if (participant) return;
            continue;
        }
        devices.push(memberPeer(next, member, secret));
    }
    return { devices, removed: false };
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
        const secret = resolveLink(list, retained, tickets.get(member.key));
        if (!secret) continue;
        if (!retained) added = true;
        devices.push(memberPeer(roster, member, secret));
    }
    if (!newer && !added) return;
    return { roster, devices, removed: false };
}
