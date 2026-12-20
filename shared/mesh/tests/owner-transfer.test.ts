import { expect, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { acceptTransfer, authorizeTransfer, issueDeviceRoster, makeTransferOffer, validateTransferOffer,
    verifyDeviceRoster, verifyTransfer, type RosterDevice, type TransferOffer } from '../src';
import { signer } from './network-fixture';

const now = 1_000_000;

async function group() {
    const [owner, phone, laptop, nas] = await Promise.all([signer(), signer(), signer(), signer()]);
    const pin = { networkId: nonce(), ownerKey: owner.publicKey };
    const former: RosterDevice = { key: owner.publicKey, name: 'Original', kind: 'desktop', admission: nonce() };
    const target: RosterDevice = { key: phone.publicKey, name: '手机', kind: 'mobile', admission: nonce() };
    const peer: RosterDevice = { key: laptop.publicKey, name: 'Laptop', kind: 'desktop', admission: nonce() };
    const node: RosterDevice = { key: nas.publicKey, name: 'Mini', kind: 'headless', admission: nonce() };
    const previous = await issueDeviceRoster(owner, pin.networkId, 5, [target, peer, node]);
    const offer = makeTransferOffer(previous, target.key, former, now);
    return { owner, phone, laptop, pin, former, target, peer, node, previous, offer };
}

async function committed() {
    const state = await group();
    const { owner, phone, previous, offer } = state;
    const next = await acceptTransfer(phone, previous, offer, now + 1);
    const transfer = await authorizeTransfer(owner, previous, offer, next, now + 2);
    return { ...state, next, transfer };
}

test('only the two roles change, including when the original owner later takes over again', async () => {
    const { pin, owner, phone, previous, offer, former, target, peer, node, next, transfer } = await committed();
    expect(offer).toEqual({ id: former.admission, networkId: pin.networkId, from: owner.publicKey, to: phone.publicKey,
        toAdmission: target.admission, previousVersion: 5, previousSignature: previous.signature, version: 6, former, expiresAt: now + 120_000 });
    validateTransferOffer(previous, offer, now + 119_999);
    const newPin = { networkId: pin.networkId, ownerKey: target.key };
    expect(await verifyDeviceRoster(next, newPin)).toEqual(next);
    expect(next.version).toBe(6);
    expect(next.members).toHaveLength(3);
    for (const retained of [former, peer, node]) expect(next.members).toContainEqual(retained);
    expect(await verifyTransfer(JSON.parse(JSON.stringify(transfer)), pin, previous)).toEqual(transfer);

    const back = makeTransferOffer(next, former.key, { ...target, admission: nonce() }, now + 3);
    const accepted = await acceptTransfer(owner, next, back, now + 4);
    const returned = await authorizeTransfer(phone, next, back, accepted, now + 5);
    expect((await verifyTransfer(returned, newPin, next)).next.ownerKey).toBe(owner.publicKey);
    await expect(verifyTransfer(transfer, pin, returned.next)).rejects.toThrow('stale');
});

test('offline members can catch up from an older roster or a stored checkpoint but cannot replay a transfer', async () => {
    const { pin, owner, peer, previous, next, transfer } = await committed();
    const older = await issueDeviceRoster(owner, pin.networkId, 2, [peer]);
    for (const floor of [undefined, older, { version: previous.version, signature: previous.signature }]) {
        expect(await verifyTransfer(transfer, pin, floor)).toEqual(transfer);
    }
    const fork = await issueDeviceRoster(owner, pin.networkId, previous.version, [peer]);
    for (const floor of [fork, next, { version: 7, signature: previous.signature },
        { version: 0, signature: older.signature }, { version: 1, signature: '' }]) {
        await expect(verifyTransfer(transfer, pin, floor)).rejects.toThrow('stale');
    }
    await expect(verifyTransfer(transfer, next, next)).rejects.toThrow('identity');
    await expect(verifyTransfer(transfer, { ...pin, networkId: nonce() })).rejects.toThrow('identity');
    await expect(verifyTransfer(transfer, pin, { ...older, networkId: nonce() })).rejects.toThrow('identity');
    await expect(verifyTransfer(transfer, pin, { ...previous, members: [] })).rejects.toThrow('signature');
});

test('both confirmations must occur in the two-minute window, even for an already signed acceptance', async () => {
    const { owner, phone, previous, offer, next, pin, transfer } = await committed();
    for (const time of [-1, now - 1, offer.expiresAt, Infinity, NaN, now + 0.1]) {
        expect(() => validateTransferOffer(previous, offer, time)).toThrow();
        await expect(acceptTransfer(phone, previous, offer, time)).rejects.toThrow();
        await expect(authorizeTransfer(owner, previous, offer, next, time)).rejects.toThrow();
    }
    // Durable delivery does not depend on the recipient's wall clock.
    expect(await verifyTransfer(transfer, pin, previous)).toEqual(transfer);
});

test('a member cannot appoint itself, impersonate either role or reuse its acceptance for another offer', async () => {
    const { pin, owner, phone, laptop, peer, former, previous, offer, next, transfer } = await committed();
    await expect(acceptTransfer(laptop, previous, offer, now)).rejects.toThrow('successor');
    await expect(authorizeTransfer(phone, previous, offer, next, now)).rejects.toThrow('owner');
    await expect(acceptTransfer({ publicKey: phone.publicKey, sign: laptop.sign }, previous, offer, now))
        .rejects.toThrow('signature');
    await expect(authorizeTransfer({ publicKey: owner.publicKey, sign: phone.sign }, previous, offer, next, now))
        .rejects.toThrow('signature');
    const fake = { ...offer, from: peer.key, former: { ...former, key: peer.key } };
    await expect(authorizeTransfer(laptop, previous, fake, next, now)).rejects.toThrow('identity');
    await expect(verifyTransfer({ ...transfer, offer: fake }, pin)).rejects.toThrow('identity');
    const retry = makeTransferOffer(previous, offer.to, { ...former, admission: nonce() }, now + 1);
    await expect(authorizeTransfer(owner, previous, retry, next, now + 2)).rejects.toThrow('former');
});

test('unknown, self and Headless successors, invalid former owners and reused admissions are ineligible', async () => {
    const { pin, owner, previous, target, node, peer, former, offer } = await group();
    for (const key of [pin.ownerKey, node.key, (await signer()).publicKey]) {
        expect(() => makeTransferOffer(previous, key, former, now)).toThrow();
        expect(() => validateTransferOffer(previous, { ...offer, to: key }, now)).toThrow();
    }
    for (const invalid of [{ ...former, kind: 'headless' as const }, { ...former, key: peer.key },
        { ...former, admission: target.admission }, { ...former, admission: peer.admission },
        { ...former, admission: pin.networkId }, { ...former, name: ' Not trimmed' }]) {
        expect(() => makeTransferOffer(previous, target.key, invalid, now)).toThrow();
    }
    const last = await issueDeviceRoster(owner, pin.networkId, Number.MAX_SAFE_INTEGER, [target]);
    expect(() => makeTransferOffer(last, target.key, former, now)).toThrow('version');
});

test('a signed replacement cannot change any other member, the former owner or the version', async () => {
    const { pin, owner, phone, node, peer, former, previous, offer, target } = await group();
    for (const members of [[former, peer], [former, node], [former, peer, node, { ...target, key: (await signer()).publicKey }],
        [former, node, { ...peer, admission: nonce() }], [former, peer, { ...node, kind: 'desktop' as const }],
        [former, node, { ...peer, name: 'Changed' }], [node, peer, { ...former, name: 'Changed' }]]) {
        const changed = await issueDeviceRoster(phone, pin.networkId, offer.version, members);
        await expect(authorizeTransfer(owner, previous, offer, changed, now)).rejects.toThrow();
    }
    const later = await issueDeviceRoster(phone, pin.networkId, offer.version + 1, [former, node, peer]);
    await expect(authorizeTransfer(owner, previous, offer, later, now)).rejects.toThrow('version');
});

test('malformed, stale and augmented fields are rejected before signing or forwarding', async () => {
    const { pin, owner, phone, previous, offer, next, transfer } = await committed();
    const extra = Object.defineProperty({ ...offer.former }, 'extra', { value: true });
    let read = false;
    const accessor = { ...offer, get from() { read = true; return offer.from; } };
    for (const change of [{ id: nonce() }, { toAdmission: nonce() }, { networkId: nonce() }, { previousVersion: 3, version: 4 },
        { previousSignature: nonce() + nonce() }, { version: 8 }, { expiresAt: now + 120_001 },
        { former: extra }, { role: 'owner' }]) {
        const altered = { ...offer, ...change };
        expect(() => validateTransferOffer(previous, altered, now)).toThrow();
        await expect(acceptTransfer(phone, previous, altered, now)).rejects.toThrow();
        await expect(authorizeTransfer(owner, previous, altered, next, now)).rejects.toThrow();
    }
    expect(() => validateTransferOffer(previous, accessor, now)).toThrow();
    for (const invalid of [null, {}, { ...transfer, role: 'owner' }, { ...transfer, offer: accessor },
        { ...transfer, offer: { ...offer, former: extra } }, { ...transfer, signature: next.signature },
        { ...transfer, offer: { ...offer, expiresAt: offer.expiresAt + 1 } },
        { ...transfer, next: { ...next, signature: previous.signature } }]) {
        await expect(verifyTransfer(invalid, pin)).rejects.toThrow();
    }
    expect(read).toBe(false);
});

test('asynchronous approval and verification detach mutable inputs before yielding', async () => {
    const { pin, owner, phone, previous, offer } = await group();
    const copy: TransferOffer = structuredClone(offer);
    const accepting = acceptTransfer(phone, previous, copy, now);
    copy.former.name = 'Changed';
    const next = await accepting;
    const cloned = structuredClone(next);
    const authorizing = authorizeTransfer(owner, previous, offer, cloned, now);
    cloned.members.length = 0;
    const transfer = await authorizing;
    const received = structuredClone(transfer);
    const verifying = verifyTransfer(received, pin, previous);
    received.offer.former.name = 'Later';
    received.next.members.pop();
    const result = await verifying;
    expect(result).toEqual(transfer);
    for (const value of [result, result.offer, result.offer.former, result.next, result.next.members]) {
        expect(Object.isFrozen(value)).toBe(true);
    }
});
