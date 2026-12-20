import { expect, mock, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { offerId } from '@keewebx/sync/catalog';
import type { FileModel } from 'models/file-model';
import type { Device, Peer, VaultState } from '../store';
import { describeAudience, readAudience, vaultAudience, type Recipient } from '../vault-audience';
import { VaultReports } from '../vault-reports';

const catalog = { missing: () => false, recheck: () => {} };
const key = () => '04' + nonce() + nonce();
const mesh = { ownerKey: key(), networkId: nonce(), roster: true } as const;
const member = (name: string): Device => ({ ...mesh, key: key(), admission: nonce(), name, secret: nonce() });
const phone: Device = { ...mesh, key: mesh.ownerKey, name: 'Phone', secret: nonce() };
const tablet = member('Tablet');
const laptop = member('Laptop');
const node: Device = { ...member('Mac mini'), kind: 'headless' };
const root = nonce();
const head = nonce();
const confirmed = 123;
const file = { id: 'primary' } as FileModel;
const bytes = (text: string) => new TextEncoder().encode(text).buffer;
const send = (target: Device, audience: Recipient[]) => bytes(describeAudience(target, audience));
const recipient = async (device: Device): Promise<Recipient> => ({ device, id: await offerId(device, root) });
const [tabletGrant, laptopGrant, backup, phoneGrant] = await Promise.all([tablet, laptop, node, phone].map(recipient));
const current = { ...laptopGrant, head, confirmed };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('only this vault’s explicit active grants enter a report, never the entire Mesh or a manual link', async () => {
    const peer: Peer = { ...laptop, head, confirmed };
    const grant = { key: peer.key, id: laptopGrant.id, sync: true } as const;
    const members = (record: VaultState, directory = [tablet, laptop, node]) =>
        vaultAudience(root, record, directory, () => true);
    expect(await members({ peers: [peer], copyGrants: [grant] })).toEqual([current]);
    for (const edit of [{ paused: true }, { removed: true }, { awaitingConsent: true }, { source: { id: nonce(), owner: nonce() } }]) {
        expect(await members({ peers: [{ ...peer, ...edit }], copyGrants: [grant] })).toEqual([]);
    }
    for (const copyGrants of [[], [{ ...grant, sync: undefined }], [{ ...grant, id: nonce() }]]) {
        expect(await members({ peers: [peer], copyGrants })).toEqual([]);
    }
    for (const edit of [{ roster: undefined }, { secret: nonce() }, { admission: undefined }]) {
        expect(await members({ peers: [peer], copyGrants: [grant] }, [{ ...laptop, ...edit }])).toEqual([]);
    }
});

test('a seed, disconnected grant, pending conflict or node is not a live browser confirmation', async () => {
    const check = (device: Device, id: string, live: boolean, changes: Partial<Peer> = {}) =>
        vaultAudience(root, {
            peers: [{ ...device, head, confirmed, ...changes }], copyGrants: [{ key: device.key, id, sync: true }]
        }, [device], () => live);
    expect(await check(laptop, laptopGrant.id, false)).toEqual([laptopGrant]);
    expect(await check(laptop, laptopGrant.id, true, { confirmed: undefined })).toEqual([laptopGrant]);
    expect(await check(laptop, laptopGrant.id, true, { pending: new ArrayBuffer(2) })).toEqual([laptopGrant]);
    expect(await check(node, backup.id, true)).toEqual([backup]);
    expect(await check(phone, phoneGrant.id, true)).toEqual([{ ...phoneGrant, head, confirmed }]);
});

test('one grant-specific snapshot excludes the recipient, other networks, local names and identifiers', () => {
    const text = describeAudience(tablet, [tabletGrant, current, backup,
        { device: { ...member('Elsewhere'), networkId: nonce() }, id: nonce() }]);
    expect([...readAudience(bytes(text)).members.keys()]).toEqual([laptop.key, node.key]);
    for (const value of [tablet.key, tabletGrant.id, laptopGrant.id, backup.id, root, laptop.secret, laptop.name, node.name]) {
        expect(text).not.toContain(value);
    }
});

test('reject duplicate, oversized, ambiguous and incomplete member receipts without echoing the data', () => {
    const row = [laptop.key, laptop.admission];
    for (const rows of [[row, row], [[...row, head]], [[...row, head, -1]], [[...row, 'x', confirmed]],
        [[node.key, null]], [[phone.key, nonce()]], Array(65).fill(row)]) {
        expect(() => readAudience(bytes(JSON.stringify([phone.key, rows])))).toThrow();
    }
    expect(() => readAudience(bytes('local content'))).toThrow('invalid vault report');
});

function receiver() {
    let online = true;
    const notify = mock(() => {});
    const directory = [phone, laptop, node];
    const reports = new VaultReports(async () => [], notify, () => online);
    const report = reports.session(phone, () => true, catalog)!;
    report.ready(async () => {});
    const id = tabletGrant.id;
    const read = (owner = phone, devices = directory) => reports.members(id, owner, devices);
    return { report, reports, read, notify, id, offline() { online = false; } };
}

test('a later introduction resolves against local aliases without reopening the vault', () => {
    const { report, reports, read, id, offline } = receiver();
    report.message(id, send(tablet, [current, backup]));
    expect(read(phone, [phone])).toEqual([]);
    expect(reports.members(nonce(), phone, [phone, laptop])).toEqual([]);
    const local = { ...laptop, name: 'My local alias' };
    expect(read(phone, [phone, local])).toEqual([{ device: local, head, confirmed }]);
    expect(read()).toEqual([{ device: laptop, head, confirmed }, { device: node }]);
    offline();
    expect(read()).toEqual([{ device: laptop }, { device: node }]);
    report.message(id, send(tablet, []));
    expect(read()).toEqual([]);
});

test('rejoining, changing owners, and late callbacks cannot reuse earlier confirmations', () => {
    const { report, reports, read, id } = receiver();
    report.message(id, send(tablet, [current]));
    expect(read({ ...phone, secret: nonce() })).toEqual([]);
    expect(read({ ...phone, ownerKey: laptop.key })).toEqual([]);
    expect(read(phone, [{ ...laptop, admission: nonce() }])).toEqual([]);
    const replacement = reports.session(phone, () => true, catalog)!;
    replacement.ready(async () => {});
    expect(read()).toEqual([]);
    replacement.message(id, send(tablet, [backup]));
    report.message(id, send(tablet, [current]));
    report.closed();
    expect(read()).toEqual([{ device: node }]);
    replacement.closed();
    expect(read()).toEqual([]);
});

test('a regular member can own a vault that includes the Mesh owner without a member admission', () => {
    const { reports, id } = receiver();
    const channel = reports.session(laptop, () => true, catalog)!;
    channel.ready(async () => {});
    channel.message(id, send(tablet, [{ ...phoneGrant, head, confirmed }]));
    expect(reports.members(id, laptop, [laptop, phone])).toEqual([{ device: phone, head, confirmed }]);
    expect(reports.session(node, () => true, catalog)).toBeUndefined();
    expect(reports.session({ ...phone, roster: undefined }, () => true, catalog)).toBeUndefined();
});

test('the owner pushes late additions, receipts and withdrawal without sending to an unselected device', async () => {
    let rows = [tabletGrant, backup];
    const reports = new VaultReports(async () => rows, mock(), () => true);
    const received: ArrayBuffer[] = [];
    const other = mock(async () => {});
    const reader = reports.session(tablet, () => true, catalog)!;
    reader.ready(async (id, payload) => { expect(id).toBe(tabletGrant.id); received.push(payload); });
    reports.session(laptop, () => true, catalog)!.ready(other);
    reports.track(file, true);
    await tick();
    expect(other).not.toHaveBeenCalled();
    expect([...readAudience(received[0]).members.keys()]).toEqual([node.key]);
    reports.suspend(file);
    rows = [...rows, laptopGrant];
    reports.refresh(file);
    await tick();
    expect(received).toHaveLength(1);
    reports.resume(file);
    await tick();
    expect(readAudience(received[1]).members.get(laptop.key)?.head).toBeUndefined();
    expect(other).toHaveBeenCalledTimes(1);
    rows = [tabletGrant, backup, current];
    reports.refresh(file);
    await tick();
    expect(readAudience(received[2]).members.get(laptop.key)?.head).toBe(head);
    expect(other).toHaveBeenCalledTimes(1);
    reports.refresh();
    await tick();
    expect(received).toHaveLength(3);
    reports.track(file, false);
    await tick();
    expect(readAudience(received[3]).members.size).toBe(0);
    expect(other).toHaveBeenCalledTimes(2);
});

test('a superseded read cannot restore an old snapshot or cancel a sibling vault', async () => {
    const slow = Promise.withResolvers<Recipient[]>();
    const other = { id: 'second' } as FileModel;
    const id = nonce();
    const reports = new VaultReports(f => f === file ? slow.promise : Promise.resolve([{ ...tabletGrant, id }, current]),
        mock(), () => true);
    const frames: string[] = [];
    reports.session(tablet, () => true, catalog)!.ready(async key => { frames.push(key); });
    reports.track(file, true);
    reports.track(other, true);
    await tick();
    reports.track(file, false);
    slow.resolve([tabletGrant, current]);
    await tick();
    expect(frames).toEqual([id]);
    reports.reset();
    reports.session(tablet, () => true, catalog)!.ready(async key => { frames.push(key); });
    await tick();
    expect(frames).toEqual([id]);
});

test('a cancelled frame resolving successfully does not suppress a later identical publication', async () => {
    const busy = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    const reports = new VaultReports(async () => [tabletGrant, current], mock(), () => true);
    reports.session(tablet, () => true, catalog)!.ready(async (_id, _data, signal) => {
        signals.push(signal!);
        if (signals.length === 1) await busy.promise;
    });
    reports.track(file, true);
    await tick();
    reports.suspend(file);
    expect(signals[0].aborted).toBe(true);
    reports.resume(file);
    await tick();
    busy.resolve();
    await tick();
    reports.refresh(file);
    await tick();
    expect(signals).toHaveLength(2);
    expect(signals[1].aborted).toBe(false);
});

test('a missing node grant triggers one recheck from its owner, whether the report or list arrives first', async () => {
    for (const listedFirst of [true, false]) {
        let listed = listedFirst;
        const missing = mock(() => listed);
        const recheck = mock(() => {});
        const sender = new VaultReports(async () => [tabletGrant, backup], mock(), () => true);
        const receiver = new VaultReports(async () => [], mock(), () => true);
        const onOwner = sender.session(tablet, () => true, { missing, recheck })!;
        const onTablet = receiver.session(phone, () => true, { missing, recheck })!;
        const requests = mock(async (id: string, payload: ArrayBuffer) => onOwner.message(id, payload));
        onTablet.ready(requests);
        onOwner.ready(async (id, payload) => onTablet.message(id, payload));
        sender.track(file, true);
        await tick();
        expect(recheck).toHaveBeenCalledTimes(listedFirst ? 1 : 0);
        listed = true;
        receiver.nodeListed({ missing, recheck });
        receiver.nodeListed({ missing, recheck });
        expect(requests).toHaveBeenCalledTimes(1);
        const [id, request] = requests.mock.calls[0];
        expect(id).toBe(tabletGrant.id);
        onOwner.message(nonce(), request);
        onOwner.message(id, request);
        sender.track(file, false);
        await tick();
        onOwner.message(id, request);
        expect(recheck.mock.calls).toEqual([[file.id]]);
    }
});
