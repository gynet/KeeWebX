import { beforeEach, expect, mock, test } from 'bun:test';
import { generateIdentity, identity, nonce, type Identity } from '@keewebx/crypto';
import { publishRoster } from '@keewebx/mesh';
import { maxRequestsPerMember, type JoinEntry, type JoinRequest } from '../join-request';
import { OwnershipExchange } from '../ownership';
import type { Device, DeviceDirectory, StoredRoster } from '../store';

let directory: DeviceDirectory;
let roster: StoredRoster;
let entries: JoinEntry[];
const save = mock(async (_request: JoinRequest, _peer: Device, _current: () => boolean): Promise<JoinEntry['status']> => 'pending');
const acknowledge = mock(async (_secret: string, _status: string, _peer: Device, _current: () => boolean) => {});
const read = mock(async (_options?: { includeDelivered?: boolean }) => entries);
mock.module('../join-store', () => ({
    receiveJoinRequest: save, acknowledgeJoinRequest: acknowledge, readJoinEntries: read
}));
mock.module('../store', () => ({
    deviceDirectory: async () => directory, storedRoster: async () => roster,
    recordDeviceActivity: async () => {}, readLocalProfile: async () => undefined, commitLocalProfile: async () => false,
    commitPeerProfiles: async () => false,
    acknowledgeOwnership: mock(), commitOwnership: mock(), storeRoster: mock(), updatePendingOffer: mock()
}));
const { rosterSync } = await import('../roster-sync');
const { joinForwarding } = await import('../join-forwarding');

const signer = () => generateIdentity().then(identity);
const [owner, member, other, applicant] = await Promise.all([signer(), signer(), signer(), signer()]);
const pin = { ownerKey: owner.publicKey, networkId: nonce() };
const host: Device = { ...pin, key: owner.publicKey, secret: nonce(), roster: true, name: 'Owner' };
const phone: Device = { ...pin, key: member.publicKey, secret: host.secret, admission: nonce(), roster: true, name: 'Phone' };
const sibling: Device = { ...pin, key: other.publicKey, secret: nonce(), admission: nonce(), roster: true, name: 'Tablet' };
const network = { ...pin, phase: 'joined', revision: 2 } as const;
const toOwner = { network: { ...network, role: 'member' }, peer: host } as const;
const toMember = { network: { ...network, role: 'owner' }, peer: phone } as const;
const current = () => true;
function invite(): JoinRequest {
    return { ...pin, inviterKey: phone.key, applicantKey: applicant.publicKey, applicantName: 'New device',
        secret: nonce(), expiresAt: Date.now() + 60_000 };
}
beforeEach(() => {
    entries = [];
    save.mockClear();
    acknowledge.mockClear();
    read.mockClear();
});

function session(local: Identity, peer: Device) {
    const refresh = mock(() => {});
    const ownership = new OwnershipExchange(current, () => {}, () => {});
    const link = rosterSync(local, peer, current, () => {}, ownership, refresh)!;
    const select = () => {
        directory = local === owner ? { network: toMember.network, devices: [phone] } :
            { network: toOwner.network, devices: [host] };
    };
    return {
        refresh,
        async send(supported = true) {
            select();
            const message = await link.send(supported);
            return message && JSON.parse(message);
        },
        async receive(packet: unknown) {
            select();
            await link.receive(JSON.stringify(packet), true);
        }
    };
}

test('an offline owner receives the pending request on reconnect and reports its later decision', async () => {
    roster = await publishRoster(owner, pin.networkId, network.revision, [phone]);
    const request = invite();
    entries = [{ request, role: 'inviter', status: 'pending' }];
    const inviter = session(member, host);
    const recipient = session(owner, phone);
    expect(await inviter.send()).not.toHaveProperty('joinRequests');
    const welcome = await recipient.send();
    expect(welcome.joinProtocol).toBe(1);
    await inviter.receive(welcome);
    expect(inviter.refresh).toHaveBeenCalledTimes(1);
    const offer = await inviter.send();
    expect(offer.joinRequests).toEqual([request]);
    expect(JSON.stringify(roster)).not.toContain(request.secret);
    entries = [];
    await recipient.receive(offer);
    expect(save).toHaveBeenCalledWith(request, phone, current);
    expect(recipient.refresh).toHaveBeenCalledTimes(1);
    const receipt = await recipient.send();
    expect(receipt.joinReceipts).toEqual([{ secret: request.secret, status: 'delivered' }]);
    expect(receipt.message).toEqual(welcome.message);
    await inviter.receive(receipt);
    await inviter.receive(receipt);
    expect(acknowledge.mock.calls).toEqual([[request.secret, 'delivered', host, current]]);
    expect(inviter.refresh).toHaveBeenCalledTimes(1);
    entries = [{ request, role: 'owner', status: 'admitted' }];
    const decision = await recipient.send();
    expect(decision.joinReceipts).toEqual([{ secret: request.secret, status: 'approved' }]);
    await inviter.receive(decision);
    expect(acknowledge).toHaveBeenLastCalledWith(request.secret, 'approved', host, current);
    await inviter.receive(receipt);
    expect(acknowledge).toHaveBeenCalledTimes(2);
});

test('older clients exchange the original roster without requests or invitation storage reads', async () => {
    roster = await publishRoster(owner, pin.networkId, network.revision, [phone]);
    entries = [{ role: 'inviter', request: invite(), status: 'pending' }];
    const inviter = session(member, host);
    expect(await inviter.send(false)).toBeUndefined();
    await inviter.receive({ ownership: 'sync', ...pin, version: network.revision });
    expect(await inviter.send()).not.toHaveProperty('joinRequests');
    const old = await session(owner, phone).send(false);
    expect(old.roster).toEqual(roster.roster);
    expect(old).not.toHaveProperty('joinProtocol');
    expect(read).not.toHaveBeenCalled();
});

test('detached catalog callbacks share the roster queue and a stale link cannot block the next reply', async () => {
    roster = await publishRoster(owner, pin.networkId, network.revision, [phone]);
    directory = { network: toMember.network, devices: [phone] };
    const ownership = new OwnershipExchange(current, () => {}, () => {});
    let active = true;
    const stale = rosterSync(owner, phone, () => active, () => {}, ownership)!;
    const dispatched = mock((_signature: string) => {});
    const { send, receive, sent } = rosterSync(owner, phone, current, () => {}, ownership,
        () => { active = false; }, dispatched)!;
    const request = invite();
    const packet = { ownership: 'sync', ...pin, version: network.revision, joinRequests: [request] };

    // Finishing the first delivery retires the old link before its queued send can run.
    const [, , reply] = await Promise.all([
        receive(JSON.stringify(packet), true),
        expect(stale.send(true)).rejects.toThrow('stale membership'),
        send(true)
    ]);
    expect(JSON.parse(reply!).joinReceipts).toEqual([{ secret: request.secret, status: 'delivered' }]);
    expect(dispatched).not.toHaveBeenCalled();
    sent();
    sent();
    expect(dispatched.mock.calls).toEqual([[roster.roster.signature]]);
});

test('the inviter still learns a decline delivered to the applicant before the next roster refresh', async () => {
    const request = invite();
    const ownerLink = joinForwarding(host.key, current);
    const inviter = joinForwarding(phone.key, current);
    await inviter.receive(toOwner, { joinProtocol: 1 });
    entries = [{ request, role: 'inviter', status: 'pending' }];
    const frame = await inviter.send(toOwner);
    await ownerLink.receive(toMember, frame!);
    read.mockImplementationOnce(async options => options?.includeDelivered ?
        [{ request, role: 'owner', status: 'declined' }] : []);
    await inviter.receive(toOwner, (await ownerLink.send(toMember))!);
    expect(acknowledge.mock.calls).toEqual([[request.secret, 'declined', host, current]]);
});

test('another member, a Headless contact and stale ownership cannot carry requests or receipts', async () => {
    const request = invite();
    entries = [{ role: 'inviter', request, status: 'pending' }];
    const inviter = joinForwarding(phone.key, current);
    await inviter.receive(toOwner, { joinProtocol: 1 });
    expect(await inviter.send(toOwner)).toEqual({ joinRequests: [request] });
    for (const peer of [sibling, { ...host, kind: 'headless' as const }, { ...host, networkId: nonce() },
        { ...host, roster: undefined }, { ...host, ownerKey: sibling.key }]) {
        const link = { ...toOwner, peer };
        expect(await inviter.send(link)).toBeUndefined();
        await inviter.receive(link, { joinProtocol: 1, joinReceipts: [{ secret: request.secret, status: 'approved' }] });
    }
    const recipient = joinForwarding(host.key, current);
    for (const peer of [sibling, { ...phone, kind: 'headless' as const }, { ...phone, admission: undefined }]) {
        await recipient.receive({ ...toMember, peer }, { joinRequests: [request] });
    }
    expect(save).not.toHaveBeenCalled();
    expect(acknowledge).not.toHaveBeenCalled();
});

test('bad entries and a failed save do not prevent another request from being acknowledged', async () => {
    const inbox = joinForwarding(host.key, current);
    const request = invite();
    save.mockRejectedValueOnce(Error('write failed')).mockResolvedValueOnce('declined');
    const bad = { ...invite(), expiresAt: Date.now() - 1 };
    await inbox.receive(toMember, { joinRequests: [null, bad, invite(), request] });
    expect(save).toHaveBeenCalledTimes(2);
    expect(await inbox.send(toMember)).toEqual({
        joinProtocol: 1, joinReceipts: [{ secret: request.secret, status: 'declined' }]
    });
    for (const peer of [sibling, { ...phone, admission: nonce() }]) {
        expect((await inbox.send({ ...toMember, peer }))?.joinReceipts).toBeUndefined();
    }
});

test('a fresh connection resends only outstanding requests for the current inviter and owner, within the limit', async () => {
    const requests = Array.from({ length: maxRequestsPerMember + 1 }, invite);
    entries = [
        { role: 'applicant', request: invite(), status: 'pending' },
        { role: 'inviter', request: invite(), status: 'declined' },
        { role: 'inviter', request: { ...invite(), inviterKey: sibling.key }, status: 'pending' },
        { role: 'inviter', request: { ...invite(), ownerKey: sibling.key }, status: 'pending' },
        { role: 'inviter', request: { ...invite(), networkId: nonce() }, status: 'pending' },
        ...requests.map((request): JoinEntry => ({ request, role: 'inviter', status: 'delivered' }))
    ];
    const inviter = joinForwarding(phone.key, current);
    await inviter.receive(toOwner, { joinProtocol: 1 });
    expect(await inviter.send(toOwner)).toEqual({ joinRequests: requests.slice(0, maxRequestsPerMember) });
    const secret = requests[0].secret;
    await inviter.receive(toOwner, { joinProtocol: 1, joinReceipts: [
        null, { secret: nonce(), status: 'approved' }, { secret, status: 'invalid' }, { secret, status: 'declined' }
    ] });
    expect(acknowledge.mock.calls).toEqual([[secret, 'declined', host, current]]);
});
