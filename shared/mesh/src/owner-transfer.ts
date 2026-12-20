import { check, isDigest, verify, type Identity } from '@keewebx/crypto';
import { copyDevice, issueDeviceRoster, verifyDeviceRoster, type DeviceRoster, type RosterDevice } from './device-roster';
import { fields, validEpoch, validKey, validSignature } from './validation';

const offerLifetime = 120_000;
type Pin = Pick<DeviceRoster, 'networkId' | 'ownerKey'>;
type Floor = Pick<DeviceRoster, 'version' | 'signature'> | DeviceRoster;

export interface TransferOffer {
    readonly id: string;
    readonly networkId: string;
    readonly from: string;
    readonly to: string;
    readonly toAdmission: string;
    readonly previousVersion: number;
    readonly previousSignature: string;
    readonly version: number;
    readonly former: RosterDevice;
    readonly expiresAt: number;
}

export interface OwnerTransfer {
    readonly offer: TransferOffer;
    readonly next: DeviceRoster;
    readonly signature: string;
}

function readOffer(value: unknown): TransferOffer {
    fields(value, ['id', 'networkId', 'from', 'to', 'toAdmission', 'previousVersion', 'previousSignature', 'version', 'former', 'expiresAt']);
    const { id, networkId, from, to, toAdmission, previousVersion, previousSignature, version, former, expiresAt } = value as TransferOffer;
    const member = copyDevice(former);
    check(isDigest(networkId) && isDigest(id) && id !== networkId && member.admission === id, 'transfer admission');
    check(member.key === from && member.kind !== 'headless' && validKey(to) && to !== from, 'transfer roles');
    check(validEpoch(previousVersion) && validSignature(previousSignature) &&
        validEpoch(version) && version === previousVersion + 1, 'transfer version');
    check(Number.isSafeInteger(expiresAt) && expiresAt >= offerLifetime, 'transfer expiry');
    check(isDigest(toAdmission) && toAdmission !== id, 'transfer target admission');
    return Object.freeze({ id, networkId, from, to, toAdmission, previousVersion, previousSignature, version, former: member, expiresAt });
}

function checkPrevious(previous: DeviceRoster, offer: TransferOffer) {
    check(previous.networkId === offer.networkId && previous.ownerKey === offer.from &&
        previous.version === offer.previousVersion && previous.signature === offer.previousSignature, 'stale transfer');
    const target = previous.members.find(member => member.key === offer.to);
    check(target && target.kind !== 'headless' && target.admission === offer.toAdmission, 'ineligible successor');
    check(!previous.members.some(member => member.admission === offer.id), 'reused transfer admission');
}

function checkTime(offer: TransferOffer, now: number) {
    check(Number.isSafeInteger(now) && now >= 0 && offer.expiresAt > now &&
        offer.expiresAt - now <= offerLifetime, 'transfer expired or not yet valid');
}

/** The caller supplies a fresh nonce as former.admission for each attempt.
 * It binds the successor's signed roster to this particular invitation. */
export function makeTransferOffer(previous: DeviceRoster, target: string, former: RosterDevice, now: number): TransferOffer {
    const member = copyDevice(former);
    const offer = readOffer({
        id: member.admission, networkId: previous.networkId, from: previous.ownerKey, to: target,
        toAdmission: previous.members.find(member => member.key === target)?.admission,
        previousVersion: previous.version, previousSignature: previous.signature, version: previous.version + 1,
        former: member, expiresAt: now + offerLifetime
    });
    checkTime(offer, now);
    checkPrevious(previous, offer);
    return offer;
}

/** Synchronous UI preflight against the current, already verified roster. */
export function validateTransferOffer(previous: DeviceRoster, offer: TransferOffer, now: number): void {
    const proposal = readOffer(offer);
    checkTime(proposal, now);
    checkPrevious(previous, proposal);
}

function original(offer: TransferOffer): Pin {
    return { networkId: offer.networkId, ownerKey: offer.from };
}

function successor(offer: TransferOffer): Pin {
    return { networkId: offer.networkId, ownerKey: offer.to };
}

export async function acceptTransfer(me: Identity, previous: DeviceRoster, offer: TransferOffer,
    now: number): Promise<DeviceRoster> {
    const proposal = readOffer(offer);
    checkTime(proposal, now);
    check(me.publicKey === proposal.to, 'successor required');
    const current = await verifyDeviceRoster(previous, original(proposal));
    checkPrevious(current, proposal);
    const members = current.members.filter(member => member.key !== proposal.to);
    members.push(proposal.former);
    return issueDeviceRoster(me, proposal.networkId, proposal.version, members);
}

function checkSwap(offer: TransferOffer, next: DeviceRoster, previous?: DeviceRoster) {
    check(next.version === offer.version, 'transfer version');
    const members = new Map(next.members.map(member => [member.key, member]));
    function retained({ key, admission, name, kind }: RosterDevice) {
        const actual = members.get(key);
        return actual && actual.admission === admission && actual.name === name && actual.kind === kind;
    }
    check(retained(offer.former), 'missing former owner');
    if (previous) {
        checkPrevious(previous, offer);
        check(previous.members.length === next.members.length &&
            previous.members.every(member => member.key === offer.to || retained(member)), 'transfer changed members');
    }
}

function message(offer: TransferOffer, next: DeviceRoster) {
    const { id, networkId, from, to, previousVersion, previousSignature, version, former, expiresAt } = offer;
    return new TextEncoder().encode(JSON.stringify([
        'kwx/owner-transfer/1', id, networkId, from, to, offer.toAdmission, previousVersion, previousSignature, version,
        [former.key, former.admission, former.name, former.kind ?? null], expiresAt, next.signature
    ]));
}

async function verified(offer: TransferOffer, next: DeviceRoster, signature: string): Promise<OwnerTransfer> {
    check(validSignature(signature), 'transfer signature');
    await verify(offer.from, message(offer, next), signature);
    return Object.freeze({ offer, next, signature });
}

export async function authorizeTransfer(me: Identity, previous: DeviceRoster, offer: TransferOffer,
    next: DeviceRoster, now: number): Promise<OwnerTransfer> {
    const proposal = readOffer(offer);
    checkTime(proposal, now);
    check(me.publicKey === proposal.from, 'owner required');
    const [current, accepted] = await Promise.all([
        verifyDeviceRoster(previous, original(proposal)), verifyDeviceRoster(next, successor(proposal))
    ]);
    checkSwap(proposal, accepted, current);
    return verified(proposal, accepted, await me.sign(message(proposal, accepted)));
}

/** Expiry only bounds consent. Committed transfers must reach offline peers
 * even after the invitation has expired. A peer at the exact predecessor
 * can also compare the full list, while an older peer can skip revisions. */
export async function verifyTransfer(value: unknown, pin: Pin, floor?: Floor): Promise<OwnerTransfer> {
    fields(value, ['offer', 'next', 'signature']);
    const { offer, next, signature } = value as OwnerTransfer;
    const proposal = readOffer(offer);
    check(proposal.networkId === pin.networkId && proposal.from === pin.ownerKey, 'transfer identity');
    if (floor !== undefined) {
        check(validEpoch(floor.version) && validSignature(floor.signature) &&
            (floor.version < proposal.previousVersion || (floor.version === proposal.previousVersion &&
                floor.signature === proposal.previousSignature)), 'stale transfer');
    }
    const [accepted, previous] = await Promise.all([
        verifyDeviceRoster(next, successor(proposal)),
        floor && 'members' in floor ? verifyDeviceRoster(floor, pin) : undefined
    ]);
    checkSwap(proposal, accepted, previous?.version === proposal.previousVersion ? previous : undefined);
    return verified(proposal, accepted, signature);
}
