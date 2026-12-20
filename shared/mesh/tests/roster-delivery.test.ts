import { expect, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import {
    acceptTransfer, applyOwnerTransfer, authorizeTransfer, makeTransferOffer, publishRoster, receiveRoster,
    rosterMessage, type PublishedRoster, type RosterPeer
} from '../src';
import { signer } from './network-fixture';

function introductions(snapshot: PublishedRoster, recipient: RosterPeer): { key: string; secret: string }[] {
    return JSON.parse(rosterMessage(snapshot, recipient)).introductions;
}

async function group() {
    const [owner, successor, laptop, archive] = await Promise.all([signer(), signer(), signer(), signer()]);
    const pin = { networkId: nonce(), ownerKey: owner.publicKey };
    const member = (key: string, kind: RosterPeer['kind']): RosterPeer =>
        ({ ...pin, key, kind, roster: true, admission: nonce(), secret: nonce(), proposedName: kind });
    const phone = member(successor.publicKey, 'mobile');
    const editor = member(laptop.publicKey, 'desktop');
    const node = member(archive.publicKey, 'headless');
    const peers = [phone, editor, node];
    const original = { ...phone, admission: nonce(), secret: nonce() };
    const old = await publishRoster(owner, pin.networkId, 1, [original, editor, node]);
    const withdrawn = await publishRoster(owner, pin.networkId, 2, [editor, node], old);
    const snapshot = await publishRoster(owner, pin.networkId, 3, peers, withdrawn);
    const previous = snapshot.roster;
    const former = { key: owner.publicKey, name: 'Original', admission: nonce() };
    const offer = makeTransferOffer(previous, phone.key, former, 1000);
    const next = await acceptTransfer(successor, previous, offer, 1001);
    const transfer = await authorizeTransfer(owner, previous, offer, next, 1002);
    async function directory(recipient: RosterPeer, source = snapshot) {
        const direct: RosterPeer = { ...pin, key: pin.ownerKey, roster: true, secret: recipient.secret };
        const result = await receiveRoster(pin, recipient.key, direct, [direct], undefined, rosterMessage(source, recipient));
        return result!.devices;
    }
    const inherited: PublishedRoster = {
        roster: next, tickets: [], inherited: next.members.map(member => member.admission)
    };
    return { pin, owner, successor, peers, phone, editor, node, original, old, snapshot, previous, transfer, directory, inherited };
}

test('each role keeps its own links and only the former owner receives a new admission', async () => {
    const { pin, phone, editor, node, peers, previous, transfer, directory } = await group();
    for (const key of [pin.ownerKey, phone.key, editor.key, node.key]) {
        const list = key === pin.ownerKey ? peers : await directory(peers.find(peer => peer.key === key)!);
        const original = structuredClone(list);
        const result = applyOwnerTransfer(key, list, previous, transfer)!;
        expect(result.removed).toBe(false);
        expect(list).toEqual(original);
        expect(result.devices).toHaveLength(list.length);
        for (const peer of result.devices) {
            expect(peer.ownerKey).toBe(phone.key);
            expect(peer.networkId).toBe(pin.networkId);
            expect(peer.secret).toBe(list.find(item => item.key === peer.key)!.secret);
            if (peer.key === phone.key) expect(peer).not.toHaveProperty('admission');
            else if (peer.key === pin.ownerKey) expect(peer.admission).toBe(transfer.offer.id);
            else expect(peer.admission).toBe(list.find(item => item.key === peer.key)!.admission);
        }
        expect(applyOwnerTransfer(key, result.devices, transfer.next, transfer)).toBeUndefined();
    }
});

test('both participants need all their links before committing the transfer', async () => {
    const { pin, phone, node, peers, previous, transfer, directory, snapshot } = await group();
    const incomplete = (list: RosterPeer[]) => list.filter(peer => peer.key !== node.key);
    expect(applyOwnerTransfer(pin.ownerKey, incomplete(peers), previous, transfer)).toBeUndefined();
    expect(applyOwnerTransfer(phone.key, incomplete(await directory(phone)), previous, transfer,
        introductions(snapshot, phone))).toBeUndefined();
});

test('an offline member waits for its link to the successor and ignores departed members', async () => {
    const { pin, phone, editor, node, previous, transfer, directory, snapshot } = await group();
    const list = await directory(editor);
    const owner = list.find(peer => peer.key === pin.ownerKey)!;
    const received = introductions(snapshot, editor);
    const departed = { key: (await signer()).publicKey, secret: nonce() };
    for (const before of [previous, undefined]) {
        expect(applyOwnerTransfer(editor.key, [owner], before, transfer)).toBeUndefined();
        expect(applyOwnerTransfer(editor.key, [owner], before, transfer,
            received.filter(item => item.key !== phone.key))).toBeUndefined();
        const result = applyOwnerTransfer(editor.key, [owner], before, transfer, [...received, departed])!;
        expect(result.removed).toBe(false);
        expect(result.devices).toHaveLength(3);
        for (const key of [pin.ownerKey, phone.key, node.key]) {
            const peer = result.devices.find(peer => peer.key === key)!;
            expect(peer.ownerKey).toBe(phone.key);
            expect(peer.secret).toBe(list.find(peer => peer.key === key)!.secret);
        }
    }
});

test('a successor who left and rejoined cannot inherit the stale link of the same key', async () => {
    const { phone, editor, original, old, transfer, directory, snapshot } = await group();
    const oldLinks = await directory(editor, old);
    const oldTarget = oldLinks.find(peer => peer.key === phone.key)!;
    const supplement = introductions(snapshot, editor);
    const replacement = supplement.find(item => item.key === phone.key)!;
    expect(transfer.offer.toAdmission).toBe(phone.admission!);
    expect(oldTarget.admission).not.toBe(transfer.offer.toAdmission);
    for (const before of [old.roster, undefined]) {
        expect(applyOwnerTransfer(editor.key, oldLinks, before, transfer)).toBeUndefined();
        expect(() => applyOwnerTransfer(editor.key, oldLinks, before, transfer,
            [{ key: phone.key, secret: oldTarget.secret }])).toThrow('reused introduction');
        const current = applyOwnerTransfer(editor.key, oldLinks, before, transfer, supplement)!;
        const target = current.devices.find(peer => peer.key === phone.key)!;
        expect(target.secret).toBe(replacement.secret);
        expect(target.secret).not.toBe(oldTarget.secret);
        expect(target).not.toHaveProperty('admission');
    }
    expect(applyOwnerTransfer(phone.key, await directory(original, old), old.roster, transfer))
        .toEqual({ devices: [], removed: true });
});

test('the successor can deliver an ordinary roster to inherited members and a new editor', async () => {
    const { successor, phone, editor, previous, transfer, directory, inherited } = await group();
    const { devices } = applyOwnerTransfer(phone.key, await directory(phone), previous, transfer)!;
    const existing = applyOwnerTransfer(editor.key, await directory(editor), previous, transfer)!;
    const owner = existing.devices.find(device => device.key === phone.key)!;
    const fresh = { ...devices[0], key: (await signer()).publicKey, admission: nonce(), secret: nonce() };
    const next = await publishRoster(successor, previous.networkId, 5, [...devices, fresh], inherited);
    const recipient = devices.find(peer => peer.key === editor.key)!;
    const updated = await receiveRoster(transfer.next, editor.key, owner, existing.devices, transfer.next,
        rosterMessage(next, recipient));
    expect(updated!.devices).toHaveLength(existing.devices.length + 1);
    for (const peer of existing.devices) expect(updated!.devices).toContainEqual(peer);
    const direct = { ...owner, secret: fresh.secret };
    const joined = await receiveRoster(transfer.next, fresh.key, direct, [direct], undefined, rosterMessage(next, fresh));
    const fromNew = joined!.devices.find(peer => peer.key === editor.key)!;
    const fromEditor = updated!.devices.find(peer => peer.key === fresh.key)!;
    expect(fromNew.secret).toBe(fromEditor.secret);
});

test('a supplement cannot duplicate a ticket, change a known link or reuse one for a missing peer', async () => {
    const { editor, node, previous, transfer, directory, snapshot } = await group();
    const list = await directory(editor);
    const [ticket] = introductions(snapshot, editor);
    expect(() => applyOwnerTransfer(editor.key, list, previous, transfer, [ticket, ticket])).toThrow('invalid introduction');
    expect(() => applyOwnerTransfer(editor.key, list, previous, transfer,
        [{ ...ticket, secret: nonce() }])).toThrow('changed introduction');
    const remaining = list.filter(peer => peer.key !== node.key);
    const other = remaining.find(peer => peer.key !== transfer.offer.from)!;
    expect(() => applyOwnerTransfer(editor.key, remaining, previous, transfer,
        [{ key: node.key, secret: other.secret }])).toThrow('reused introduction');
});

test('a skipped revision cannot revive a removed device or a replaced admission', async () => {
    const { pin, owner, editor, phone, node, transfer, directory } = await group();
    const list = await directory(editor);
    const old = { ...node, admission: nonce(), secret: nonce() };
    const departed = { ...node, key: (await signer()).publicKey, admission: nonce(), secret: nonce() };
    const before = await publishRoster(owner, pin.networkId, 1, [phone, editor, old, departed]);
    for (const removed of [departed, old]) {
        expect(applyOwnerTransfer(removed.key, [], before.roster, transfer)).toEqual({ devices: [], removed: true });
    }
    const stale = list.map(peer => peer.key === node.key ? old : peer);
    const result = applyOwnerTransfer(editor.key, [...stale, departed], before.roster, transfer)!;
    expect(result.devices.map(peer => peer.key)).toEqual([phone.key, pin.ownerKey]);
});

test('the successor publishes no introductions for inherited pairs, even after a rename', async () => {
    const { successor, phone, previous, transfer, directory, inherited } = await group();
    const { devices } = applyOwnerTransfer(phone.key, await directory(phone), previous, transfer)!;
    const updated = await publishRoster(successor, previous.networkId, 5,
        devices.map(peer => ({ ...peer, proposedName: 'Updated' })), inherited);
    for (const snapshot of [inherited, updated]) {
        expect(snapshot.tickets).toEqual([]);
        expect(snapshot.inherited).toEqual(inherited.inherited);
        for (const peer of devices) expect(JSON.parse(rosterMessage(snapshot, peer))).toEqual({
            roster: snapshot.roster, introductions: []
        });
    }
});

test('only a new or readmitted member needs tickets with the continuing members', async () => {
    const { successor, phone, previous, transfer, directory, inherited } = await group();
    const { devices } = applyOwnerTransfer(phone.key, await directory(phone), previous, transfer)!;
    const fresh = { ...devices[0], key: (await signer()).publicKey, admission: nonce(), secret: nonce() };
    const added = await publishRoster(successor, previous.networkId, 5, [...devices, fresh], inherited);
    expect(added.tickets).toHaveLength(devices.length);
    expect(introductions(added, fresh)).toHaveLength(devices.length);
    for (const peer of devices) {
        const [ticket] = introductions(added, peer);
        expect(introductions(added, fresh)).toContainEqual({ key: peer.key, secret: ticket.secret });
        expect(introductions(added, peer)).toEqual([{ key: fresh.key, secret: ticket.secret }]);
    }
    const [removed, ...continuing] = devices;
    const reduced = await publishRoster(successor, previous.networkId, 6, [...continuing, fresh], added);
    expect(reduced.inherited).not.toContain(removed.admission);
    expect(reduced.tickets).toEqual(added.tickets.filter(t => ![t.first, t.second].includes(removed.admission!)));
    const rejoined = { ...removed, admission: nonce(), secret: nonce() };
    const final = await publishRoster(successor, previous.networkId, 7, [...continuing, fresh, rejoined], reduced);
    expect(final.inherited).toEqual(reduced.inherited);
    expect(introductions(final, rejoined)).toHaveLength(continuing.length + 1);
});

test('incomplete or duplicate tickets and invalid inheritance are rejected', async () => {
    const { successor, phone, previous, transfer, directory, inherited } = await group();
    const { devices } = applyOwnerTransfer(phone.key, await directory(phone), previous, transfer)!;
    const fresh = { ...devices[0], key: (await signer()).publicKey, admission: nonce(), secret: nonce() };
    const list = [...devices, fresh];
    const added = await publishRoster(successor, previous.networkId, 5, list, inherited);
    const [first, ...rest] = added.tickets;
    const extra = { first: devices[0].admission!, second: devices[1].admission!, secret: nonce() };
    const invalid = [
        { ...added, tickets: rest },
        { ...added, tickets: [...added.tickets, { ...first, first: first.second, second: first.first }] },
        { ...added, tickets: added.tickets.map(ticket => ({ ...ticket, secret: first.secret })) },
        { ...added, inherited: [...added.inherited!, nonce()] },
        { ...added, inherited: [...added.inherited!, devices[0].admission!] }
    ];
    for (const candidate of invalid) {
        expect(() => rosterMessage(candidate, fresh)).toThrow();
        await expect(publishRoster(successor, previous.networkId, 6, list, candidate)).rejects.toThrow();
    }
    const unexpected = { ...added, tickets: [...added.tickets, extra] };
    expect(() => rosterMessage(unexpected, devices[0])).toThrow('invalid introduction');
    await expect(publishRoster(successor, previous.networkId, 6, list, unexpected)).rejects.toThrow('invalid introduction');
});
