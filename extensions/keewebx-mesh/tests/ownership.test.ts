import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import { generateIdentity, identity, nonce, type Identity } from '@keewebx/crypto';
import { publishRoster, verifyTransfer, type OwnerTransfer } from '@keewebx/mesh';
import { OwnershipExchange } from '../ownership';
import type { Device, DeviceDirectory } from '../store';

type Control = Parameters<OwnershipExchange['receive']>[4];
type Commit = Parameters<OwnershipExchange['receive']>[5];

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

function packet<K extends Control['ownership']>(value: Control | undefined, kind: K):
    asserts value is Extract<Control, { ownership: K }> {
    expect(value?.ownership).toBe(kind);
}

async function group() {
    const signer = () => generateIdentity().then(identity);
    const [owner, successor, other] = await Promise.all([signer(), signer(), signer()]);
    const pin = { ownerKey: owner.publicKey, networkId: nonce() };
    const host: Device = { ...pin, key: owner.publicKey, roster: true, secret: nonce(), name: 'Desktop' };
    const phone: Device = { ...pin, key: successor.publicKey, kind: 'mobile', roster: true,
        secret: host.secret, admission: nonce(), name: 'Phone' };
    const laptop: Device = { ...pin, key: other.publicKey, kind: 'desktop', roster: true,
        secret: nonce(), admission: nonce(), name: 'Laptop' };
    const { roster } = await publishRoster(owner, pin.networkId, 3, [phone, laptop]);
    const network = { ...pin, phase: 'joined', revision: roster.version } as const;
    const online = new Set([host.key, phone.key, laptop.key]);
    let time = 1_000;
    function advance(ms: number, runTimers = true) {
        time += ms;
        if (runTimers) jest.advanceTimersByTime(ms);
    }

    function endpoint(me: Identity, peer: Device, directory: DeviceDirectory) {
        const refresh = mock((_key: string) => {});
        const exchange = new OwnershipExchange(device => online.has(device.key), refresh, () => {}, () => time);
        const commit = mock(async (transfer: OwnerTransfer, current: () => boolean) => {
            expect(current()).toBe(true);
            exchange.committed(transfer, me.publicKey);
        });
        const send = (to = peer) => exchange.outgoing(me, to, directory, roster);
        const receive = (message: Control, from = peer, save: Commit = commit) =>
            exchange.receive(me, from, directory, roster, message, save);
        return { exchange, refresh, commit, directory, send, receive };
    }

    const sender = endpoint(owner, phone, { network: { ...network, role: 'owner' }, devices: [phone, laptop] });
    const recipient = endpoint(successor, host, {
        network: { ...network, role: 'member' }, devices: [host, { ...laptop, secret: nonce() }]
    });
    async function offer() {
        sender.exchange.offer(phone);
        const message = await sender.send();
        packet(message, 'offer');
        return message;
    }
    async function accept() {
        await recipient.receive(await offer());
        recipient.exchange.accept();
        const message = await recipient.send();
        packet(message, 'accept');
        return message;
    }
    return { sender, recipient, host, phone, laptop, pin, roster, online, advance, offer, accept, successor };
}

test('offline, Headless, legacy, owner and unadmitted peers cannot receive an offer', async () => {
    const { sender, host, phone, laptop, online } = await group();
    online.delete(laptop.key);
    for (const device of [laptop, { ...phone, kind: 'headless' as const }, { ...host, admission: nonce() },
        { ...phone, roster: undefined }, { ...phone, admission: undefined }, { ...phone, ownerKey: undefined }]) {
        expect(sender.exchange.canOffer(device)).toBe(false);
        sender.exchange.offer(device);
    }
    expect(sender.exchange.state).toBeUndefined();
    expect(sender.refresh).not.toHaveBeenCalled();
    expect(sender.exchange.canOffer(phone)).toBe(true);
});

test('repeated clicks and responses commit once and the former owner waits for a matching receipt', async () => {
    const { sender, recipient, offer, phone, host, laptop, pin, roster } = await group();
    recipient.exchange.accept();
    const message = await offer();
    sender.exchange.offer(laptop);
    expect(sender.exchange.state).toEqual({ kind: 'offering', peerKey: phone.key });
    expect(await sender.send(laptop)).toBeUndefined();
    await recipient.receive(message);
    recipient.exchange.dismiss();
    expect(recipient.exchange.state).toEqual({ kind: 'incoming', peerKey: host.key });
    expect(await recipient.send()).toBeUndefined();
    expect(sender.commit).not.toHaveBeenCalled();
    recipient.exchange.accept();
    recipient.exchange.accept();
    recipient.exchange.cancel();
    expect(recipient.exchange.state?.kind).toBe('accepted');
    expect(recipient.refresh).toHaveBeenCalledTimes(1);
    const reply = await recipient.send();
    packet(reply, 'accept');
    expect(reply.id).toBe(message.offer.id);
    expect(await recipient.send()).toEqual(reply);
    await sender.receive(reply);
    await sender.receive(reply);
    expect(sender.commit).toHaveBeenCalledTimes(1);
    expect(sender.exchange.state).toEqual({ kind: 'accepted', peerKey: phone.key });
    recipient.exchange.acknowledged(host.key, reply.id);
    expect(recipient.exchange.state?.kind).toBe('accepted');
    const transfer = await verifyTransfer(sender.commit.mock.calls[0][0], pin, roster);
    sender.exchange.acknowledged(laptop.key, reply.id);
    sender.exchange.acknowledged(phone.key, nonce());
    expect(sender.exchange.state?.kind).toBe('accepted');
    recipient.exchange.committed(transfer, phone.key);
    expect(recipient.exchange.state).toEqual({ kind: 'complete', peerKey: host.key });
    expect(recipient.commit).not.toHaveBeenCalled();
    sender.exchange.acknowledged(phone.key, reply.id);
    expect(sender.exchange.state).toEqual({ kind: 'complete', peerKey: phone.key });
    recipient.exchange.dismiss();
    expect(recipient.exchange.state).toBeUndefined();
});

test('a committed demotion survives disconnection and the offer deadline until the successor confirms', async () => {
    const { sender, phone, accept, advance } = await group();
    const reply = await accept();
    sender.exchange.acknowledged(phone.key, reply.id);
    expect(sender.exchange.state?.kind).toBe('offering');
    await sender.receive(reply);
    sender.exchange.disconnected(phone.key);
    advance(120_001);
    expect(sender.exchange.state).toEqual({ kind: 'accepted', peerKey: phone.key });
    sender.exchange.acknowledged(phone.key, reply.id);
    expect(sender.exchange.state).toEqual({ kind: 'complete', peerKey: phone.key });
    expect(sender.commit).toHaveBeenCalledTimes(1);
});

test('restoring a pending receipt after reload cannot restart an offer or consume another device’s receipt', () => {
    const target = { key: 'successor', name: 'Phone', secret: nonce(), admission: nonce(),
        roster: true as const, ownerKey: 'former', networkId: nonce() };
    const id = nonce();
    const changes = mock(() => {});
    const exchange = new OwnershipExchange(() => true, () => {}, changes);
    exchange.waitForReceipt(target.key, id);
    exchange.waitForReceipt(target.key, id);
    exchange.cancel();
    exchange.dismiss();
    exchange.acknowledged('other', id);
    expect(exchange.state).toEqual({ kind: 'accepted', peerKey: target.key });
    expect(exchange.canOffer(target)).toBe(false);
    expect(changes).toHaveBeenCalledTimes(1);
    exchange.acknowledged(target.key, id);
    exchange.acknowledged(target.key, id);
    expect(exchange.state?.kind).toBe('complete');
    expect(changes).toHaveBeenCalledTimes(2);
});

test('retransmitting the same offer cannot manufacture a decline before or after acceptance', async () => {
    const { recipient, offer } = await group();
    const message = await offer();
    await recipient.receive(message);
    await recipient.receive(structuredClone(message));
    expect(await recipient.send()).toBeUndefined();
    expect(recipient.exchange.state?.kind).toBe('incoming');
    recipient.exchange.accept();
    const accepted = await recipient.send();
    packet(accepted, 'accept');
    await recipient.receive(structuredClone(message));
    expect(await recipient.send()).toEqual(accepted);
    expect(recipient.exchange.state?.kind).toBe('accepted');
});

test('a wrong target, another member or a Headless sender cannot prompt for ownership', async () => {
    const { recipient, offer, laptop, host } = await group();
    const message = await offer();
    const wrongTarget = { ...message, offer: { ...message.offer, to: laptop.key } };
    await expect(recipient.receive(wrongTarget)).rejects.toThrow('owner required');
    await expect(recipient.receive(message, laptop)).rejects.toThrow('owner required');
    await expect(recipient.receive(message, { ...host, kind: 'headless' })).rejects.toThrow('owner required');
    expect(recipient.exchange.state).toBeUndefined();
    expect(recipient.refresh).not.toHaveBeenCalled();
});

test('the issuer rechecks its local role when sending and the recipient declines a stale roster', async () => {
    const { sender, recipient, offer } = await group();
    const message = await offer();
    const stale = { ...message.offer, previousSignature: nonce() + nonce() };
    await recipient.receive({ ...message, offer: stale });
    expect(recipient.exchange.state).toBeUndefined();
    expect(await recipient.send()).toEqual({ ownership: 'decline', id: stale.id });
    sender.directory.network = recipient.directory.network;
    expect(await sender.send()).toBeUndefined();
    expect(sender.exchange.state?.kind).toBe('failed');
});

test('only the two interactive devices need to be online, their private backups stay outside the roster', async () => {
    const { sender, recipient, laptop, online, accept } = await group();
    online.delete(laptop.key);
    const localBackup = (): Device => ({ key: nonce(), secret: nonce(), kind: 'headless', name: 'Archive' });
    const first = localBackup(), second = localBackup();
    sender.directory.devices.push(first);
    recipient.directory.devices.push(second);
    const approval = await accept();
    await sender.receive(approval);
    expect(sender.commit).toHaveBeenCalledTimes(1);
    const { next } = sender.commit.mock.calls[0][0];
    expect(next.members.some(member => member.key === laptop.key)).toBe(true);
    expect(next.members.some(member => member.key === first.key || member.key === second.key)).toBe(false);
});

test('a partial Headless record or a member in a different network cannot satisfy the roster check', async () => {
    for (const bad of [{ networkId: nonce() }, { ownerKey: nonce() }, { admission: nonce() }, { roster: true as const }]) {
        const { sender, phone } = await group();
        sender.directory.devices.push({ key: nonce(), secret: nonce(), kind: 'headless', name: 'Old', ...bad });
        sender.exchange.offer(phone);
        expect(await sender.send()).toBeUndefined();
        expect(sender.exchange.state?.kind).toBe('failed');
    }
    const { sender, laptop, phone } = await group();
    sender.directory.devices[1] = { ...laptop, networkId: nonce() };
    sender.exchange.offer(phone);
    expect(await sender.send()).toBeUndefined();
    expect(sender.exchange.state?.kind).toBe('failed');
});

test('an incomplete local directory prevents sending and declines an incoming proposal', async () => {
    const { sender, recipient, offer } = await group();
    const message = await offer();
    recipient.directory.devices.pop();
    await recipient.receive(message);
    expect(recipient.exchange.state).toBeUndefined();
    expect(await recipient.send()).toEqual({ ownership: 'decline', id: message.offer.id });
    sender.directory.devices.pop();
    expect(await sender.send()).toBeUndefined();
    expect(sender.exchange.state?.kind).toBe('failed');
});

test('decline is delivered once to the original peer and cannot be reversed by a late click', async () => {
    const { sender, recipient, offer, laptop, host } = await group();
    const message = await offer();
    await recipient.receive(message);
    recipient.exchange.cancel();
    recipient.exchange.accept();
    expect(await recipient.send(laptop)).toBeUndefined();
    expect(await recipient.send({ ...host, secret: nonce() })).toBeUndefined();
    const decline = await recipient.send();
    packet(decline, 'decline');
    expect(decline.id).toBe(message.offer.id);
    expect(await recipient.send()).toBeUndefined();
    await sender.receive(decline);
    expect(sender.exchange.state?.kind).toBe('declined');
    expect(recipient.exchange.state?.kind).toBe('declined');
    expect(sender.commit).not.toHaveBeenCalled();
});

test('cancelling and retrying does not let an old acceptance or decline answer the new offer', async () => {
    const { sender, accept, phone } = await group();
    const old = await accept();
    sender.exchange.cancel();
    sender.exchange.offer(phone);
    expect(await sender.send()).toEqual({ ownership: 'decline', id: old.id });
    const retry = await sender.send();
    packet(retry, 'offer');
    expect(retry.offer.id).not.toBe(old.id);
    await sender.receive(old);
    await sender.receive({ ownership: 'decline', id: old.id });
    expect(sender.exchange.state?.kind).toBe('offering');
    expect(sender.commit).not.toHaveBeenCalled();
});

test('replies on a different pairing or for a different admission cannot authorize a transfer', async () => {
    const { sender, accept, phone, laptop } = await group();
    const reply = await accept();
    for (const from of [laptop, { ...phone, secret: nonce() }, { ...phone, networkId: nonce() },
        { ...phone, ownerKey: laptop.key }]) {
        await sender.receive(reply, from);
        await sender.receive({ ownership: 'decline', id: reply.id }, from);
    }
    await expect(sender.receive(reply, { ...phone, admission: nonce() })).rejects.toThrow('unexpected acceptance');
    expect(sender.exchange.state?.kind).toBe('offering');
    expect(sender.commit).not.toHaveBeenCalled();
});

test('a delayed delivery inherits the original deadline and neither end can accept after it expires', async () => {
    const { sender, recipient, offer, advance } = await group();
    const message = await offer();
    advance(119_999);
    await recipient.receive(message);
    expect(recipient.exchange.state?.kind).toBe('incoming');
    advance(1);
    recipient.exchange.accept();
    expect(sender.exchange.state?.kind).toBe('expired');
    expect(recipient.exchange.state?.kind).toBe('expired');
    expect(await recipient.send()).toBeUndefined();
    expect(await sender.send()).toBeUndefined();
});

test('a suspended browser checks the deadline again before accepting even if timers have not run', async () => {
    const { recipient, offer, advance } = await group();
    const message = await offer();
    await recipient.receive(message);
    advance(120_000, false);
    recipient.exchange.accept();
    expect(recipient.exchange.state?.kind).toBe('expired');
    expect(await recipient.send()).toBeUndefined();
});

test('an offer arriving after expiry does not prompt or start a new window', async () => {
    const { recipient, offer, advance } = await group();
    const message = await offer();
    advance(120_001);
    await recipient.receive(message);
    expect(recipient.exchange.state).toBeUndefined();
    expect(await recipient.send()).toEqual({ ownership: 'decline', id: message.offer.id });
});

test('losing the owner before confirmation fails without signing or committing', async () => {
    const { recipient, offer, online, host } = await group();
    await recipient.receive(await offer());
    online.delete(host.key);
    recipient.exchange.accept();
    expect(recipient.exchange.state?.kind).toBe('failed');
    expect(await recipient.send()).toBeUndefined();
    expect(recipient.commit).not.toHaveBeenCalled();
});

test('a response finishing after disconnection is never sent on a replacement link', async () => {
    const { recipient, offer, host } = await group();
    await recipient.receive(await offer());
    recipient.exchange.accept();
    const signing = recipient.send();
    recipient.exchange.disconnected(host.key);
    expect(await signing).toBeUndefined();
    expect(await recipient.send()).toBeUndefined();
    expect(recipient.exchange.state?.kind).toBe('failed');
});

test('disconnection invalidates an in-flight approval but losing an unrelated peer does not', async () => {
    const { sender, accept, phone, laptop } = await group();
    const reply = await accept();
    sender.exchange.disconnected(laptop.key);
    expect(sender.exchange.state?.kind).toBe('offering');
    const verifying = sender.receive(reply);
    sender.exchange.disconnected(phone.key);
    await verifying;
    await sender.receive(reply);
    expect(sender.commit).not.toHaveBeenCalled();
    expect(sender.exchange.state?.kind).toBe('failed');
});

test('a mismatched signed roster fails before commit', async () => {
    const { sender, accept, roster } = await group();
    const reply = await accept();
    await expect(sender.receive({ ...reply, next: { ...reply.next, signature: roster.signature } }))
        .rejects.toThrow('signature');
    expect(sender.commit).not.toHaveBeenCalled();
    expect(sender.exchange.state?.kind).toBe('failed');
});

test('a failed write is reported and a repeated acceptance cannot retry the write implicitly', async () => {
    const { sender, accept, phone } = await group();
    const reply = await accept();
    const fail = mock(async () => { throw Error('write failed'); });
    await expect(sender.receive(reply, phone, fail)).rejects.toThrow('write failed');
    await sender.receive(reply, phone, fail);
    expect(fail).toHaveBeenCalledTimes(1);
    expect(sender.exchange.state?.kind).toBe('failed');
    expect(sender.exchange.canOffer(phone)).toBe(true);
});

test('a consecutive handoff resolves a receipt that the former owner missed', async () => {
    const { sender, accept, phone, laptop, host } = await group();
    await sender.receive(await accept());
    expect(sender.exchange.state?.kind).toBe('accepted');
    const first = sender.commit.mock.calls[0][0];
    sender.exchange.committed({ ...first, offer: { ...first.offer, id: nonce(), from: phone.key, to: laptop.key } }, host.key);
    expect(sender.exchange.state).toEqual({ kind: 'complete', peerKey: phone.key });
    sender.exchange.dismiss();
    expect(sender.exchange.state).toBeUndefined();
});

test('a decision recorded in another tab resolves a persistent wait', async () => {
    const { sender, recipient, accept, host, phone, advance } = await group();
    const reply = await accept();
    await sender.receive(reply);
    const transfer = sender.commit.mock.calls[0][0];
    recipient.exchange.waitForCommit(host.key, reply.id);
    recipient.exchange.disconnected(host.key);
    recipient.exchange.dismiss();
    advance(120_001);
    expect(recipient.exchange.state?.kind).toBe('accepted');
    recipient.exchange.reconcile({ roster: transfer.next, tickets: [], transfers: [{ transfer }] });
    sender.exchange.reconcile({ roster: transfer.next, tickets: [], transfers: [{ transfer }] });
    expect(recipient.exchange.state).toEqual({ kind: 'complete', peerKey: host.key });
    expect(sender.exchange.state).toEqual({ kind: 'complete', peerKey: phone.key });
    recipient.exchange.reset();
    expect(recipient.exchange.state).toBeUndefined();
    recipient.exchange.waitForCommit(host.key, reply.id);
    recipient.exchange.reconcile(undefined);
    expect(recipient.exchange.state?.kind).toBe('declined');
});

test('acceptance cannot reach the network if recording local consent fails', async () => {
    const { recipient, offer, successor, host, roster } = await group();
    await recipient.receive(await offer());
    recipient.exchange.accept();
    const record = mock(async () => { throw Error('write failed'); });
    const response = await recipient.exchange.outgoing(successor, host, recipient.directory, roster, record);
    expect(record).toHaveBeenCalledTimes(1);
    expect(response).toBeUndefined();
    expect(recipient.exchange.state?.kind).toBe('failed');
});
