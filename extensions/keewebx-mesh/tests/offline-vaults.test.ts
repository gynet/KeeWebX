import { expect, mock, test } from 'bun:test';
import { generateIdentity, hash, identity, nonce, type Identity } from '@keewebx/crypto';
import { issueDeviceRoster } from '@keewebx/mesh';
import { offerId } from '@keewebx/sync/catalog';
import { decodeOffline, encodeOffline, signOfflineGrant, verifyOfflineGrant } from '@keewebx/sync/offline';
import type { Device, offlinePermissions } from '../store';

// Keep IndexedDB and the browser model out of the transport tests.
mock.module('../store', () => ({ offlinePermissions: mock() }));
const { OfflineVaults } = await import('../offline-vaults');
type Access = Awaited<ReturnType<typeof offlinePermissions>>;

const signer = () => generateIdentity().then(identity);
const [admin, author, phone, server] = await Promise.all([signer(), signer(), signer(), signer()]);
const networkId = nonce();
const membership = { networkId, ownerKey: admin.publicKey, roster: true } as const;
const owner: Device = { ...membership, key: author.publicKey, secret: nonce(), name: 'Desktop' };
const recipient: Device = { ...membership, key: phone.publicKey, secret: nonce(), name: 'Phone' };
const node: Device = { ...membership, key: server.publicKey, secret: nonce(), name: 'NAS', kind: 'headless', admission: nonce() };
const roster = await issueDeviceRoster(admin, networkId, 3, [
    { key: owner.key, admission: nonce(), name: owner.name },
    { key: recipient.key, admission: nonce(), name: recipient.name },
    { key: node.key, admission: node.admission!, name: node.name, kind: 'headless' }
]);
const updated = await issueDeviceRoster(admin, networkId, 4, roster.members);
const root = nonce(), fileId = nonce();
const sourceId = await offerId(node, root), id = await offerId(recipient, root);
const bytes = Uint8Array.of(3, 1, 4, 1, 5).buffer;
const head = await hash(bytes);
const snapshot = { fileId, head, name: 'Travel' };
const input = { networkId, roster: roster.signature, node: node.key, recipient: recipient.key,
    sourceId, id, name: snapshot.name, head };
const grant = await signOfflineGrant(author, input);
const data = ['data', id, head];
const unavailable = 'offline offer unavailable';

// Observe the rejection immediately, before driving the response or abort.
function denied(result: Promise<ArrayBuffer>) {
    return result.then(() => { throw Error('Unexpected download'); }, error => {
        expect(error).toEqual(Error(unavailable));
    });
}

function fixture(me: Identity = phone, shares: Access['shares'] = []) {
    const access: Access = { node, members: [node, me === phone ? owner : recipient], roster, shares };
    const permissions = mock(async (_node: Device, includeGrants: boolean) =>
        ({ ...access, shares: includeGrants ? access.shares : [] }));
    const notify = mock(() => {});
    const vaults = new OfflineVaults(notify, permissions);
    function connect() {
        const session = vaults.session(node, me, () => true)!;
        const frames: Array<{ fields: string[]; body?: unknown; signal?: AbortSignal }> = [];
        const greetings: string[][] = [];
        let sent = Promise.withResolvers<void>();
        session.events.ready(async (fields, payload, signal) => {
            if (fields[0] === 'member-hello') {
                greetings.push(fields);
                return;
            }
            frames.push({ fields, body: payload && decodeOffline(payload), signal });
            sent.resolve();
            sent = Promise.withResolvers<void>();
        });
        async function receive(...expected: string[]) {
            if (!frames.length) await sent.promise;
            const frame = frames.shift()!;
            expect(frame.fields).toEqual(expected);
            return frame;
        }
        const list = (...items: unknown[]) => session.events.message(['list'], encodeOffline(items));
        return { ...session, list, receive, frames, greetings };
    }
    return { vaults, notify, access, permissions, connect };
}

async function reader() {
    const state = fixture();
    const link = state.connect();
    expect((await link.receive('retain')).body).toEqual([]);
    await link.list(grant);
    const [offer] = state.vaults.offers();
    expect(offer).toEqual({ owner, node, grant });
    const download = (signal = new AbortController().signal) => state.vaults.download(offer, signal);
    return { ...state, ...link, offer, download };
}

test('only a roster Headless link accepts offers addressed to this browser and membership snapshot', async () => {
    const { vaults, connect } = fixture();
    expect(vaults.session(owner, phone, () => true)).toBeUndefined();
    expect(vaults.session({ ...node, roster: undefined }, phone, () => true)).toBeUndefined();
    const link = connect();
    const others = await Promise.all([
        { networkId: nonce() }, { roster: updated.signature }, { node: admin.publicKey }, { recipient: admin.publicKey }
    ].map(change => signOfflineGrant(author, { ...input, ...change, id: nonce() })));
    const missingOwner = await signOfflineGrant(admin, { ...input, id: nonce() });
    await link.list(...others, missingOwner, grant);
    expect(vaults.offers()).toEqual([{ owner, node, grant }]);
    await expect(link.list(grant, grant)).rejects.toThrow('duplicate offline offer');
    await expect(link.list({ ...grant, name: 'Other' })).rejects.toThrow('signature');
    await expect(link.list(...Array(129).fill(grant))).rejects.toThrow('offline offers');
});

test('get identifies the recipient copy and exact head, and only one live request consumes matching data', async () => {
    const { events, download, receive, frames } = await reader();
    const signal = new AbortController().signal;
    const pending = download(signal);
    expect((await receive('get', id, head)).signal).toBe(signal);
    await events.message(['data', sourceId, head], bytes);
    await expect(download()).rejects.toThrow(unavailable);
    expect(frames).toHaveLength(0);
    await events.message(data, bytes);
    expect(await pending).toEqual(bytes);
});

test('a missing, mismatched or cancelled copy releases the request slot for a retry', async () => {
    const { events, download, receive, frames } = await reader();
    for (const [fields, payload] of [
        [['gone', id], undefined], [['data', id, nonce()], bytes], [data, new ArrayBuffer(1)]
    ] as const) {
        const failed = denied(download());
        await receive('get', id, head);
        await events.message([...fields], payload);
        await failed;
    }
    const abort = new AbortController();
    const cancelled = denied(download(abort.signal));
    await receive('get', id, head);
    abort.abort();
    await cancelled;
    await expect(download(abort.signal)).rejects.toThrow(unavailable);
    expect(frames).toHaveLength(0);
    const retry = download();
    await events.message(data, bytes);
    expect(await retry).toEqual(bytes);
});

test('a negative reply removes only that backup from the evidence until a verified retry succeeds', async () => {
    const { vaults, events, list, download, notify, offer } = await reader();
    const other = await signOfflineGrant(author, { ...input, id: nonce(), sourceId: nonce(), name: 'Personal' });
    await list(grant, other);
    const entries = [offer, { node, owner, grant: other }];
    for (const [fields, payload] of [
        [['gone', id], undefined], [['data', id, nonce()], bytes], [data, new ArrayBuffer(1)], [data, undefined]
    ] as const) {
        notify.mockClear();
        expect(vaults.backups()).toEqual(entries);
        const failed = denied(download());
        await events.message([...fields], payload);
        await failed;
        expect(vaults.offers()).toEqual(entries);
        expect(vaults.backups()).toEqual(entries.slice(1));
        expect(notify).toHaveBeenCalledTimes(1);
        const retry = download();
        await events.message(data, bytes);
        expect(await retry).toEqual(bytes);
        expect(vaults.backups()).toEqual(entries);
        expect(notify).toHaveBeenCalledTimes(2);
    }
});

test('only a new valid node list restores evidence after gone, not a local refresh or an unsolicited reply', async () => {
    const { vaults, events, list, download, notify, offer } = await reader();
    const failed = denied(download());
    await events.message(['gone', id]);
    await failed;
    const refreshed = Promise.withResolvers<void>();
    notify.mockImplementationOnce(() => refreshed.resolve());
    vaults.changed();
    await refreshed.promise;
    await events.message(data, bytes);
    await expect(list({ ...grant, head: nonce() })).rejects.toThrow('signature');
    expect(vaults.backups()).toEqual([]);
    expect(vaults.offers()).toEqual([offer]);
    await list(grant);
    expect(vaults.backups()).toEqual([offer]);
    await list();
    expect(vaults.backups()).toEqual([]);
});

test('a local cancellation and a late gone response do not disprove a listed backup', async () => {
    const { vaults, events, download, notify, offer } = await reader();
    const controller = new AbortController();
    notify.mockClear();
    const cancelled = denied(download(controller.signal));
    controller.abort();
    await cancelled;
    await events.message(['gone', id]);
    expect(vaults.backups()).toEqual([offer]);
    expect(notify).not.toHaveBeenCalled();
});

test('withdrawal and replacement invalidate the old picker entry and its in-flight download', async () => {
    const { vaults, list, events, download } = await reader();
    const revoked = denied(download());
    const replacement = await signOfflineGrant(author, { ...input, name: 'Renamed' });
    await list(replacement);
    await revoked;
    await events.message(data, bytes);
    await expect(download()).rejects.toThrow(unavailable);
    expect(vaults.offers()[0].grant).toEqual(replacement);
    const removed = denied(vaults.download(vaults.offers()[0], new AbortController().signal));
    await list();
    await removed;
    expect(vaults.offers()).toEqual([]);
});

test('data rechecks the owner pairing and current roster independently of a previously visible offer', async () => {
    const { events, access, download, permissions } = await reader();
    for (const state of [
        { ...access, members: [node, { ...owner, secret: nonce() }] },
        { ...access, roster: updated }, { ...access, members: [node] }, { ...access, roster: undefined }
    ]) {
        permissions.mockResolvedValueOnce(state);
        const failed = denied(download());
        await events.message(data, bytes);
        await failed;
    }
});

test('a late directory read cannot restore a withdrawn list', async () => {
    const { vaults, list, notify, permissions, access } = await reader();
    const checking = Promise.withResolvers<void>(), read = Promise.withResolvers<Access>();
    permissions.mockImplementationOnce(() => { checking.resolve(); return read.promise; });
    const stale = list(grant);
    await checking.promise;
    await list();
    const notifications = notify.mock.calls.length;
    read.resolve(access);
    await stale;
    expect(vaults.offers()).toEqual([]);
    expect(notify).toHaveBeenCalledTimes(notifications);
});

test('a local membership change cancels downloads without waiting for another node message', async () => {
    const { vaults, download, access, list, permissions } = await reader();
    const revoked = denied(download());
    access.roster = updated;
    vaults.changed();
    await revoked;
    expect(vaults.offers()).toEqual([]);
    expect(vaults.backups()).toEqual([]);
    const replacement = await signOfflineGrant(author, { ...input, roster: updated.signature });
    permissions.mockRejectedValueOnce(Error('Directory unavailable'));
    await list(replacement);
    expect(vaults.offers()).toEqual([]);
    await list(replacement);
    expect(vaults.offers()[0].grant).toEqual(replacement);
    expect(vaults.backups()[0].grant).toEqual(replacement);
});

test('reconnecting while validating data isolates the new session from late replies and old close events', async () => {
    const { events, vaults, connect, permissions, access, download, offer } = await reader();
    const checking = Promise.withResolvers<void>(), read = Promise.withResolvers<Access>();
    permissions.mockImplementationOnce(() => { checking.resolve(); return read.promise; });
    const stale = denied(download());
    const incoming = events.message(data, bytes);
    await checking.promise;
    const next = connect();
    expect(vaults.offers()).toEqual([]);
    expect(vaults.backups()).toEqual([]);
    await next.list(grant);
    const fresh = download();
    read.resolve(access);
    await incoming;
    await stale;
    events.closed();
    expect(vaults.offers()).toEqual([offer]);
    expect(vaults.backups()).toEqual([offer]);
    await next.events.message(data, bytes);
    expect(await fresh).toEqual(bytes);
    const closing = denied(download());
    next.events.closed();
    await closing;
    expect(vaults.offers()).toEqual([]);
    expect(vaults.backups()).toEqual([]);
});

test('backup-only keeps a confirmed snapshot for later sharing, but full withdrawal discards it', async () => {
    const backup = { fileId, sourceId, recipients: [] };
    const all = { ...backup, recipients: [{ key: recipient.key, id }] };
    const { vaults, access, connect } = fixture(author, [backup]);
    const link = connect();
    expect((await link.receive('retain')).body).toEqual([{ sourceId, ids: [] }]);
    link.backedUp(sourceId, snapshot);
    expect((await link.receive('access', sourceId)).body).toEqual([]);
    for (const current of [roster, updated]) {
        access.shares = [all];
        access.roster = current;
        vaults.changed();
        expect((await link.receive('retain')).body).toEqual([{ sourceId, ids: [id] }]);
        const grants = (await link.receive('access', sourceId)).body;
        expect(grants).toHaveLength(1);
        expect(await verifyOfflineGrant((grants as unknown[])[0])).toMatchObject({
            ...input, owner: owner.key, roster: current.signature
        });
        access.shares = [backup];
        vaults.changed();
        expect((await link.receive('retain')).body).toEqual([{ sourceId, ids: [] }]);
        expect((await link.receive('access', sourceId)).body).toEqual([]);
    }
    access.shares = [];
    vaults.changed();
    expect((await link.receive('retain')).body).toEqual([]);
    access.shares = [all];
    vaults.changed();
    // The next reconciliation is a barrier for the previous asynchronous signing pass.
    vaults.changed();
    await link.receive('retain');
    await link.receive('retain');
    expect(link.frames).toHaveLength(0);
});

test('a new roster renews the existing recipient without sharing the backup with the new member', async () => {
    const newcomer = { ...recipient, key: (await signer()).publicKey, secret: nonce(), name: 'Laptop', admission: nonce() };
    const next = await issueDeviceRoster(admin, networkId, 4, [...roster.members,
        { key: newcomer.key, admission: newcomer.admission, name: newcomer.name }]);
    const sender = fixture(author, [{ fileId, sourceId, recipients: [{ key: recipient.key, id }] }]);
    const link = sender.connect();
    await link.receive('retain');
    link.rosterSent(roster.signature);
    link.backedUp(sourceId, snapshot);
    await link.receive('access', sourceId);
    sender.access.members.push(newcomer);
    sender.access.roster = next;
    // Member browsers can learn the roster before forwarding it to Headless.
    // No grant for the new membership may overtake that roster frame.
    sender.vaults.changed();
    expect((await link.receive('retain')).body).toEqual([{ sourceId, ids: [id] }]);
    link.rosterSent(next.signature);
    const grants = (await link.receive('access', sourceId)).body as unknown[];
    expect(grants).toHaveLength(1);
    const replacement = await verifyOfflineGrant(grants[0]);
    expect(replacement).toMatchObject({ ...input, owner: owner.key, roster: next.signature });
    // A verified listing can also reach a recipient before its own directory.
    const viewer = await reader();
    await viewer.list(replacement);
    expect(viewer.vaults.backups()).toEqual([]);
    viewer.access.roster = next;
    const refreshed = Promise.withResolvers<void>();
    viewer.notify.mockImplementationOnce(() => refreshed.resolve());
    viewer.rosterSent(next.signature);
    await refreshed.promise;
    expect(viewer.vaults.backups()).toEqual([{ owner, node, grant: replacement }]);
    const reads = sender.permissions.mock.calls.length;
    link.rosterSent(next.signature);
    // An explicit withdrawal also serves as a barrier for queued reconciliations.
    sender.access.shares = [];
    sender.vaults.changed();
    expect((await link.receive('retain')).body).toEqual([]);
    expect(sender.permissions.mock.calls.length).toBe(reads + 1);
    expect(link.frames).toHaveLength(0);
});

test('the owner reissues only after sending a roster, even without a local grant change', async () => {
    const { connect, access, permissions } = fixture(author, [{ fileId, sourceId, recipients: [{ key: recipient.key, id }] }]);
    const link = connect();
    await link.receive('retain');
    link.rosterSent(roster.signature);
    link.backedUp(sourceId, snapshot);
    await link.receive('access', sourceId);
    access.roster = updated;
    link.rosterSent(updated.signature);
    const grants = (await link.receive('access', sourceId)).body as unknown[];
    expect(await verifyOfflineGrant(grants[0])).toMatchObject({ ...input, owner: owner.key, roster: updated.signature });
    const next = connect();
    await next.receive('retain');
    const reads = permissions.mock.calls.length;
    link.rosterSent(roster.signature);
    next.rosterSent(updated.signature);
    expect(permissions.mock.calls.length).toBe(reads);
    expect(next.frames).toHaveLength(0);
});

function delayedAuthor() {
    const signing = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const delayed: Identity = {
        publicKey: author.publicKey,
        async sign(message) {
            signing.resolve();
            await resume.promise;
            return author.sign(message);
        }
    };
    return { delayed, signing, resume };
}

test('a roster dispatched during signing supersedes the previous grant without reviving a withdrawn share', async () => {
    const { delayed, signing, resume } = delayedAuthor();
    const share = { fileId, sourceId, recipients: [{ key: recipient.key, id }] };
    const { connect, access, vaults } = fixture(delayed, [share]);
    const link = connect();
    link.rosterSent(roster.signature);
    await link.receive('retain');
    link.backedUp(sourceId, snapshot);
    await signing.promise;
    access.roster = updated;
    link.rosterSent(updated.signature);
    resume.resolve();
    const grants = (await link.receive('access', sourceId)).body as unknown[];
    expect(await verifyOfflineGrant(grants[0])).toMatchObject({ ...input, roster: updated.signature });

    // A withdrawal between committing and dispatching another roster must
    // remove even the snapshot whose grants cannot currently be signed.
    access.roster = await issueDeviceRoster(admin, networkId, 5, roster.members);
    access.shares = [];
    vaults.changed();
    expect((await link.receive('retain')).body).toEqual([]);
    access.shares = [share];
    link.rosterSent(access.roster.signature);
    vaults.changed();
    vaults.changed();
    await link.receive('retain');
    await link.receive('retain');
    expect(link.frames).toHaveLength(0);
});

test('a newer backup supersedes a snapshot still being signed, and a failed permission read withdraws access', async () => {
    const { delayed, signing, resume } = delayedAuthor();
    const { connect, permissions, vaults } = fixture(delayed, [{ fileId, sourceId, recipients: [{ key: recipient.key, id }] }]);
    const link = connect();
    await link.receive('retain');
    link.backedUp(sourceId, snapshot);
    await signing.promise;
    const latest = await hash(Uint8Array.of(2, 7).buffer);
    link.backedUp(sourceId, { ...snapshot, head: latest });
    resume.resolve();
    const grants = (await link.receive('access', sourceId)).body;
    expect(grants).toHaveLength(1);
    expect((await verifyOfflineGrant((grants as unknown[])[0])).head).toBe(latest);
    permissions.mockRejectedValueOnce(Error('Directory unavailable'));
    vaults.changed();
    expect((await link.receive('retain')).body).toEqual([]);
});

test('missing backup detection waits for a catalog from the admitted node and clears on delivery', async () => {
    const { vaults, connect } = fixture();
    const link = connect();
    const members = new Map([[node.key, { admission: node.admission }]]);
    expect(vaults.missing(owner, id, members)).toBe(false);
    await link.list();
    expect(vaults.missing(owner, id, members)).toBe(true);
    expect(vaults.missing(owner, id, new Map())).toBe(false);
    expect(vaults.missing(owner, id, new Map([[node.key, { admission: nonce() }]]))).toBe(false);
    await link.list(grant);
    expect(vaults.missing(owner, id, members)).toBe(false);
    link.events.closed();
    expect(vaults.missing(owner, nonce(), members)).toBe(false);
});

test('a backup recheck can only reissue current local grants for that stored vault', async () => {
    const share = { fileId, sourceId, recipients: [{ key: recipient.key, id }] };
    const { connect, vaults, access, permissions } = fixture(author, [share]);
    const link = connect();
    await link.receive('retain');
    link.backedUp(sourceId, snapshot);
    await link.receive('access', sourceId);
    vaults.recheck(nonce());
    vaults.recheck(fileId);
    const list = (await link.receive('access', sourceId)).body as unknown[];
    expect(list).toHaveLength(1);
    expect(await verifyOfflineGrant(list[0])).toMatchObject(input);
    access.shares = [];
    vaults.recheck(fileId);
    vaults.changed();
    expect((await link.receive('retain')).body).toEqual([]);
    permissions.mockClear();
    vaults.recheck(fileId);
    await Promise.resolve();
    expect(permissions).not.toHaveBeenCalled();
    expect(link.frames).toHaveLength(0);
});

test('only a node that negotiated edits receives the extra grant, never a private or backup-only vault', async () => {
    const sender = fixture(author, [{ fileId, sourceId, recipients: [{ id, key: recipient.key }] }]);
    const channel = sender.connect();
    await channel.receive('retain');
    channel.backedUp(sourceId, snapshot);
    const legacy = await channel.receive('access', sourceId);
    expect((legacy.body as typeof grant[])[0].edits).toBeUndefined();
    expect([...sender.vaults.memberLinks(fileId)]).toHaveLength(0);
    expect(channel.greetings).toEqual([['member-hello']]);
    await channel.events.message(['member-ready']);
    const access = await channel.receive('member-access', sourceId);
    const signed = await verifyOfflineGrant((access.body as unknown[])[0]);
    expect(signed.edits).toBeTruthy();
    expect(signed.owner).toBe(author.publicKey);
    expect(signed.recipient).toBe(recipient.key);
    expect([...sender.vaults.memberLinks(fileId)]).toHaveLength(1);
    sender.access.shares[0].recipients = [];
    sender.vaults.changed();
    await channel.receive('retain');
    expect((await channel.receive('member-access', sourceId)).body).toEqual([]);
    await Promise.resolve();
    expect([...sender.vaults.memberLinks(fileId)]).toHaveLength(0);
    expect([...sender.vaults.memberLinks('other-vault')]).toHaveLength(0);
    channel.events.closed();
});

test('a stored member receipt cannot survive grant withdrawal or a replacement session', async () => {
    const { vaults, connect, ...link } = await reader();
    expect([...vaults.memberLinks(fileId, id)]).toHaveLength(0);
    expect(link.greetings).toEqual([['member-hello']]);
    await link.events.message(['member-ready']);
    const [{ link: live }] = [...vaults.memberLinks(fileId, id)];
    live.receipts.set(id, { head, status: 'stored' });
    expect(vaults.memberStatus(node.key, id, head)).toBe('stored');
    expect(vaults.memberStatus(node.key, id, nonce())).toBeUndefined();
    await link.list();
    expect(vaults.memberStatus(node.key, id, head)).toBeUndefined();
    await link.list(grant);
    live.receipts.set(id, { head, status: 'stored' });
    connect();
    expect(vaults.memberStatus(node.key, id, head)).toBeUndefined();
    expect(live.channel.ready).toBe(false);
});

test('a newly connected owner issues edit access with its first backup before any runtime tick', async () => {
    const sender = fixture(author, [{ fileId, sourceId, recipients: [{ id, key: recipient.key }] }]);
    const channel = sender.connect();
    await channel.receive('retain');
    expect(channel.greetings).toEqual([['member-hello']]);
    await channel.events.message(['member-ready']);
    channel.backedUp(sourceId, snapshot);
    const first = await channel.receive('member-access', sourceId);
    const authorized = await verifyOfflineGrant((first.body as unknown[])[0]);
    expect(authorized.edits).toBeTruthy();
    expect(authorized.recipient).toBe(recipient.key);
    channel.events.closed();
});

test('an owner disconnect retains only a display hint on the same authenticated node link', async () => {
    const { VaultReports } = await import('../vault-reports');
    const { vaults, connect } = fixture();
    const link = connect();
    await link.list();
    const reports = new VaultReports(async () => [], () => {}, () => true);
    function report() {
        const channel = reports.session(owner, () => true, vaults)!;
        channel.ready(async () => {});
        channel.message(id, encodeOffline([owner.ownerKey, [[node.key, node.admission]]]));
        channel.closed();
    }
    report();
    expect(vaults.reportedNode(owner, id, node)).toBe(true);
    expect(vaults.reportedNode(owner, nonce(), node)).toBe(false);
    expect(vaults.reportedNode({ ...owner, secret: nonce() }, id, node)).toBe(false);
    expect(vaults.reportedNode(owner, id, { ...node, admission: nonce() })).toBe(false);
    expect(vaults.backups()).toEqual([]);
    expect([...vaults.memberLinks(fileId, id)]).toEqual([]);
    await link.list();
    expect(vaults.reportedNode(owner, id, node)).toBe(false);
    report();
    connect();
    expect(vaults.reportedNode(owner, id, node)).toBe(false);
});

test('editor hints only follow the listed node session and exact recipient grant', async () => {
    const { vaults, events, list, receive, connect } = await reader();
    const row = ['member-peers', id, grant.signature];
    const keys = encodeOffline([admin.publicKey]);
    await events.message(row, keys);
    expect(vaults.backups()[0].editors).toBeUndefined();
    await events.message(['member-ready']);
    await receive('member-watch');
    await events.message(['member-peers', id, nonce() + nonce()], keys);
    expect(vaults.backups()[0].editors).toBeUndefined();
    await events.message(row, keys);
    expect(vaults.backups()[0].editors).toEqual([admin.publicKey]);
    await list(grant);
    expect(vaults.backups()[0].editors).toBeUndefined();
    for (const value of [[owner.key], [recipient.key], [node.key], ['bad'], [admin.publicKey, admin.publicKey]]) {
        await expect(events.message(row, encodeOffline(value))).rejects.toThrow('invalid shared editors');
    }
    await events.message(row, encodeOffline([]));
    expect(vaults.backups()[0].editors).toEqual([]);
    await list();
    await events.message(row, keys);
    expect(vaults.backups()).toHaveLength(0);
    await list(grant);
    expect(vaults.backups()[0].editors).toBeUndefined();
    const replacement = connect();
    await replacement.list(grant);
    await events.message(row, keys);
    expect(vaults.backups()[0].editors).toBeUndefined();
});

test('a directory hint that arrived early stays hidden until local authorization catches up', async () => {
    const { vaults, events, access, notify, receive, list } = await reader();
    await events.message(['member-ready']);
    await receive('member-watch');
    access.roster = updated;
    await list(grant);
    await events.message(['member-peers', id, grant.signature], encodeOffline([admin.publicKey]));
    expect(vaults.backups()).toHaveLength(0);
    access.roster = roster;
    const refreshed = Promise.withResolvers<void>();
    notify.mockImplementationOnce(() => refreshed.resolve());
    vaults.changed();
    await refreshed.promise;
    expect(vaults.backups()[0].editors).toEqual([admin.publicKey]);
});
