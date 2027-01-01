import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encode, hash, nonce, type Identity } from '@keewebx/crypto';
import {
    acceptTransfer, authorizeTransfer, makeTransferOffer, publishRoster, rosterMessage, type DeviceRoster, type RosterPeer
} from '@keewebx/mesh';
import { noticeInbox, route, type Pair } from '@keewebx/p2p/pairing';
import { connect as openSession } from '@keewebx/p2p/session';
import type { PairTransport } from '@keewebx/p2p/transport';
import { catalog, type OfflineEvents, type OfflineSend } from '@keewebx/sync/catalog';
import { decodeOffline, encodeOffline, signMemberEdit, signOfflineGrant, verifyMemberTip } from '@keewebx/sync/offline';
import { link, me, network } from '../../../shared/p2p/tests/link';
import { initStore, openStore, StorageError, storeStatus } from '../src';
import { HeadlessPush } from '../src/web-push';
import { RemovedFromNetwork, serveNetwork } from '../src/serve-network';
import { kdbx } from './volume-kdbx.mjs';

async function fixture() {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'node-network-'));
    const [owner, local, phone, tablet] = await Promise.all([me(), me(), me(), me()]);
    const pin = { ownerKey: owner.publicKey, networkId: nonce(), roster: true } as const;
    const device = (id: Identity, kind: RosterPeer['kind']): RosterPeer => ({
        key: id.publicKey, ...pin, kind, secret: nonce(), admission: nonce()
    });
    const node = device(local, 'headless'), a = device(phone, 'mobile'), b = device(tablet, 'mobile');
    const peer = { ...pin, key: owner.publicKey, secret: node.secret };
    const data = join(directory, 'store');
    initStore(data);

    function start(pairing: Pair = peer, dropAck?: () => void, push?: HeadlessPush) {
        const store = openStore(data);
        const wire = link();
        const transport: PairTransport = {
            open(...args) {
                const channel = wire.transport.open(...args);
                return {
                    ...channel, liveCatalog: true,
                    get ownerTransfer() { return channel.ownerTransfer; },
                    get offlineVaults() { return channel.offlineVaults; },
                    async send(frame, ...rest) {
                        if (dropAck && frame[3] === 'ack') return dropAck();
                        await channel.send(frame, ...rest);
                    }
                };
            }
        };
        const controller = new AbortController();
        const connectivity = new EventTarget();
        const catalogs = () => wire.endpoints.filter(endpoint => endpoint.events.liveCatalog);
        const clients: Awaited<ReturnType<typeof catalog>>[] = [];
        const result = serveNetwork({
            directory, store, peer: pairing, local, signal: controller.signal, network, transport, connectivity, push,
            current() {}, log() {}
        }).catch((error: unknown) => error);
        async function pump(until: () => boolean) {
            const deadline = performance.now() + 2000;
            while (!until()) {
                if (performance.now() >= deadline) throw Error('catalog did not settle');
                if (wire.queue.length) await wire.drain();
                else await Bun.sleep(1);
            }
        }
        async function connect(id: Identity, secret: string, message?: string, bytes?: ArrayBuffer, ownerTransfer = false,
            offline?: OfflineEvents, sourceId = nonce()) {
            let receipts = 0;
            const seen: string[] = [];
            const client = await catalog(transport, id, network, { ...pairing, key: local.publicKey, secret }, {
                current: () => true, role: offline ? 'browser' : undefined, offline,
                roster: { ownerTransfer, async send() { return message; }, async receive(text) { seen.push(text); } },
                async list() { return bytes ? [{ name: 'Test vault', id: sourceId }] : []; },
                async read() { return bytes!; },
                received() { throw Error('unexpected copy'); },
                stored() { receipts++; }, changed() {}, closed() {}
            });
            clients.push(client);
            const scanner = catalogs().at(-1)!;
            const remote = () => wire.endpoints.find(endpoint => endpoint !== scanner &&
                endpoint.address.room === scanner.address.room && !endpoint.closed);
            await pump(() => !!remote());
            const endpoint = remote()!;
            await wire.handshake(scanner);
            expect(client.canTransferOwnership).toBe(ownerTransfer);
            return {
                seen, endpoint, confirmed: () => receipts > 0,
                disconnect() {
                    client.stop();
                    endpoint.closed = true;
                    endpoint.events.closed();
                },
                async send(value: string) {
                    message = value;
                    await client.refreshRoster();
                    await wire.drain();
                }
            };
        }
        async function notify(sender: Identity, scope = '', via = pairing) {
            const room = await route(await noticeInbox(via, local.publicKey), network, 'notice');
            const receiver = () => wire.endpoints.find(e => e.address.room === room.room && !e.closed);
            await pump(() => !!receiver());
            const remote = receiver()!;
            const token = nonce();
            let acknowledged = false;
            const session = openSession(transport, room, sender, 'notice-v1', local.publicKey, {
                check() {},
                async ready(): Promise<void> { await session.send(['remove', token, scope]); },
                async message(fields) {
                    expect(fields).toEqual(['ack', token]);
                    const state = JSON.parse(readFileSync(join(directory, 'roster-checkpoint.json'), 'utf8'));
                    expect(state.removed).toBe(true);
                    acknowledged = true;
                },
                closed() {}
            });
            const client = wire.endpoints.at(-1)!;
            try {
                await wire.handshake(client);
                return acknowledged;
            } finally {
                await session.close();
                // As in the real transport, discard frames queued on a
                // rejected handshake without disturbing the other rooms.
                for (let i = wire.queue.length - 1; i >= 0; i--) {
                    const { receiver } = wire.queue[i];
                    if (receiver === remote.events || receiver === client.events) wire.queue.splice(i, 1);
                }
                remote.closed = true;
                remote.events.closed();
            }
        }
        return {
            result, pump, connect, notify, connectivity, endpoints: wire.endpoints, catalogs,
            async [Symbol.asyncDispose]() {
                controller.abort();
                for (const client of clients) client.stop();
                const error = await result;
                store.close();
                if (error && !(error instanceof RemovedFromNetwork)) throw error;
                expect(wire.endpoints.every(endpoint => endpoint.closed)).toBe(true);
            }
        };
    }
    return {
        owner, local, phone, tablet, pin, peer, node, a, b, data, directory, start, device,
        checkpoint: () => JSON.parse(readFileSync(join(directory, 'roster-checkpoint.json'), 'utf8')),
        [Symbol.dispose]() { rmSync(directory, { recursive: true }); }
    };
}

function sync(ownerKey: string, version: number, message?: string) {
    return JSON.stringify({ ownership: 'sync', ownerKey, version, message });
}

function installation(ownerKey: string, version: number, installedRoster = '') {
    return JSON.stringify({ ownership: 'sync', ownerKey, version, installedRoster });
}

function offlineClient() {
    let dispatch: OfflineSend | undefined;
    const lists: unknown[] = [], replies: { fields: string[]; bytes?: ArrayBuffer }[] = [];
    const events: OfflineEvents = {
        ready(send) { dispatch = send; },
        async message(fields, bytes) {
            if (fields[0] === 'list') lists.push(decodeOffline(bytes));
            else replies.push({ fields, bytes });
        },
        closed() { dispatch = undefined; }
    };
    return { events, lists, replies, send: (fields: string[], bytes?: ArrayBuffer) => dispatch!(fields, bytes) };
}

test('only the intended browser receives a stored snapshot when its vault owner goes offline', async () => {
    using env = await fixture();
    const { owner, phone, tablet, node, a, b, pin } = env;
    const initial = await publishRoster(owner, pin.networkId, 1, [node, a, b]);
    const update = rosterMessage(initial, node);
    const { introductions }: { introductions: RosterPeer[] } = JSON.parse(update);
    const secret = (peer: Identity) => introductions.find(item => item.key === peer.publicKey)!.secret;
    const bytes = await kdbx.save('Test vault');
    const grant = await signOfflineGrant(phone, {
        networkId: pin.networkId, roster: initial.roster.signature, sourceId: nonce(), id: nonce(),
        name: 'Test vault', node: node.key, recipient: b.key, head: await hash(bytes)
    });
    const request = ['get', grant.id, grant.head];
    const data = { fields: ['data', grant.id, grant.head], bytes };
    {
        await using service = env.start();
        const admin = offlineClient(), sender = offlineClient(), recipient = offlineClient();
        await service.connect(owner, node.secret, update, undefined, false, admin.events);
        const source = await service.connect(phone, secret(phone), undefined, bytes, false, sender.events, grant.sourceId);
        await service.pump(source.confirmed);
        await service.connect(tablet, secret(tablet), undefined, undefined, false, recipient.events);
        await service.pump(() => recipient.lists.length === 1);
        expect(recipient.lists).toEqual([[]]);
        await sender.send(['access', grant.sourceId], encodeOffline([grant]));
        await service.pump(() => recipient.lists.length === 2);
        expect(recipient.lists.at(-1)).toEqual([grant]);
        expect(admin.lists).toEqual([[]]);
        source.disconnect();
        await admin.send(request);
        await recipient.send(request);
        await service.pump(() => admin.replies.length === 1 && recipient.replies.length === 1);
        expect(admin.replies[0]).toEqual({ fields: ['gone', grant.id], bytes: undefined });
        expect(recipient.replies[0]).toEqual(data);
    }
    // Neither the vault creator nor the Mesh owner is online at restart.
    // The tablet has a binding, but no grants until it forwards the exact
    // signed list. A cursor alone must not activate the offline index.
    await using restart = env.start();
    const recipient = offlineClient();
    const ipad = await restart.connect(tablet, secret(tablet), sync(pin.ownerKey, 1), undefined, true, recipient.events);
    expect(recipient.lists).toHaveLength(0);
    expect(ipad.seen).toEqual([sync(pin.ownerKey, 1)]);
    await recipient.send(request);
    await ipad.send(sync(pin.ownerKey, 1, JSON.stringify({ roster: initial.roster })));
    await restart.pump(() => recipient.lists.length > 0);
    expect(recipient.lists).toEqual([[grant]]);
    expect(recipient.replies).toEqual([]);
    await recipient.send(request);
    await restart.pump(() => recipient.replies.length === 1);
    expect(recipient.replies[0]).toEqual(data);
    const networkOwner = await restart.connect(owner, node.secret);
    const removed = await publishRoster(owner, pin.networkId, 2, [node, b], initial);
    await networkOwner.send(rosterMessage(removed, node));
    await restart.pump(() => recipient.lists.length === 2);
    expect(recipient.lists.at(-1)).toEqual([]);
    await recipient.send(request);
    await restart.pump(() => recipient.replies.length === 2);
    expect(recipient.replies[1]).toEqual({ fields: ['gone', grant.id], bytes: undefined });
});

test('members exchange a durable edit across Headless restarts while both owners stay offline', async () => {
    using env = await fixture();
    const { owner, phone, tablet, node, pin, device } = env;
    const laptop = await me(), outsider = await me();
    const initial = await publishRoster(owner, pin.networkId, 1, [
        node, env.a, env.b, device(laptop, 'desktop'), device(outsider, 'desktop')
    ]);
    const update = rosterMessage(initial, node);
    const { introductions }: { introductions: RosterPeer[] } = JSON.parse(update);
    const secret = (peer: Identity) => introductions.find(item => item.key === peer.publicKey)!.secret;
    const signed = sync(pin.ownerKey, 1, JSON.stringify({ roster: initial.roster }));
    const original = await kdbx.save('Original');
    const sourceId = nonce(), head = await hash(original);
    const authorize = (peer: Identity) => signOfflineGrant(phone, {
        networkId: pin.networkId, roster: initial.roster.signature, sourceId, id: nonce(),
        name: 'Test vault', node: node.key, recipient: peer.publicKey, head
    }, true);
    const writer = await authorize(tablet), reader = await authorize(laptop);

    async function connect(service: ReturnType<typeof env.start>, peer: Identity, backup?: ArrayBuffer) {
        const client = offlineClient();
        const session = await service.connect(peer, secret(peer), signed, backup, true, client.events, sourceId);
        async function request(fields: string[], bytes?: ArrayBuffer) {
            await client.send(fields, bytes);
            await service.pump(() => client.replies.length > 0);
            return client.replies.shift()!;
        }
        expect((await request(['member-hello'])).fields).toEqual(['member-ready']);
        // Membership and the first vault list arrive independently. Even a
        // member without grants must receive an explicit empty list.
        await service.pump(() => client.lists.length > 0);
        if (backup) await service.pump(session.confirmed);
        return { ...client, request };
    }
    {
        await using nodeService = env.start();
        await nodeService.connect(owner, node.secret, update);
        const source = await connect(nodeService, phone, original);
        const recipient = await connect(nodeService, tablet);
        await source.send(['member-access', sourceId], encodeOffline([writer, reader]));
        await nodeService.pump(() => recipient.lists.length === 2);
    }
    // From here on, only ordinary members reconnect. Each service opens a
    // fresh SQLite handle and must validate a forwarded, signed roster.
    const bytes = await kdbx.save('Tablet edit', original.slice(0));
    const edit = await signMemberEdit(tablet, writer, head, bytes);
    {
        await using restart = env.start();
        const editor = await connect(restart, tablet);
        expect(editor.lists).toMatchObject([[{ id: writer.id, head }]]);
        const receipt = await editor.request(['member-put', writer.id, head, edit.head, edit.signature], bytes);
        expect(receipt.fields).toEqual(['member-stored', writer.id, edit.head]);
    }
    await using restart = env.start();
    const unrelated = await connect(restart, outsider);
    expect(unrelated.lists).toEqual([[]]);
    const query = ['member-tip', reader.id], download = ['member-read', reader.id, edit.head];
    expect(await unrelated.request(query)).toEqual({ fields: ['member-gone', reader.id], bytes: undefined });
    expect(await unrelated.request(download)).toEqual({ fields: ['member-gone', reader.id, edit.head], bytes: undefined });
    const editor = await connect(restart, laptop);
    expect(editor.lists).toMatchObject([[{ id: reader.id, head }]]);
    expect(await editor.request(['member-watch'])).toEqual({
        fields: ['member-peers', reader.id, reader.signature], bytes: encodeOffline([tablet.publicKey])
    });
    const tip = await editor.request(query);
    expect(await verifyMemberTip(decodeOffline(tip.bytes))).toEqual({ grant: reader, author: writer, edit });
    expect(await editor.request(download)).toEqual({ fields: ['member-copy', reader.id, edit.head], bytes });
});

async function handoff(owner: Identity, target: Identity, roster: DeviceRoster) {
    const now = Date.now();
    const former = { key: owner.publicKey, admission: nonce(), name: 'Former', kind: 'desktop' as const };
    const offer = makeTransferOffer(roster, target.publicKey, former, now);
    const next = await acceptTransfer(target, roster, offer, now);
    return authorizeTransfer(owner, roster, offer, next, now);
}

test('a committed handoff keeps backups online and rebinds the owner departure inbox', async () => {
    using env = await fixture();
    const { owner, phone, tablet, node, a, b, pin, peer, data } = env;
    const initial = await publishRoster(owner, pin.networkId, 1, [node, a, b]);
    const direct = rosterMessage(initial, node);
    const { introductions }: { introductions: RosterPeer[] } = JSON.parse(direct);
    const nextOwner = { ...peer, key: a.key, ownerKey: a.key, secret: introductions.find(t => t.key === a.key)!.secret };
    const transfer = await handoff(owner, phone, initial.roster);
    const commit = JSON.stringify({ ownership: 'commit', transfer, introductions });
    await using service = env.start();
    const source = await service.connect(owner, node.secret, sync(peer.key, 1, direct), undefined, true);
    const promoted = await service.connect(phone, nextOwner.secret, undefined, await kdbx.save('Phone'), true);
    const other = await service.connect(tablet, introductions.find(t => t.key === b.key)!.secret);
    await service.pump(promoted.confirmed);
    expect(source.seen[0]).toBe(installation(peer.key, 0));
    expect(source.seen.at(-1)).toBe(installation(peer.key, 1, initial.roster.signature));
    expect(promoted.seen).toEqual([sync(peer.key, 1, JSON.stringify({ roster: initial.roster }))]);
    const oldRoom = await route(await noticeInbox(peer, node.key), network, 'notice');
    const oldInbox = service.endpoints.find(e => e.address.room === oldRoom.room)!;
    expect(oldInbox.closed).toBe(false);

    // A member cannot supply introductions, even alongside a genuine commit.
    await promoted.send(commit);
    expect(env.checkpoint().version).toBe(1);
    await source.send(commit);
    const published = JSON.stringify({ roster: transfer.next });
    await service.pump(() => oldInbox.closed && other.seen.includes(published));
    expect(source.seen.at(-1)).toBe(sync(a.key, 2, published));
    expect(promoted.seen.at(-1)).toBe(installation(a.key, 2, transfer.next.signature));
    expect(env.checkpoint().handoff.owner.key).toBe(a.key);
    expect([source, promoted, other].every(client => !client.endpoint.closed)).toBe(true);

    await expect(service.notify(owner, '', nextOwner)).rejects.toThrow('peer');
    service.connectivity.dispatchEvent(new Event('change'));
    expect(await service.notify(phone, '', nextOwner)).toBe(true);
    expect(await service.result).toBeInstanceOf(RemovedFromNetwork);
    expect(storeStatus(data).revisions).toBe(1);
    await using restart = env.start();
    expect(await restart.result).toBeInstanceOf(RemovedFromNetwork);
});

test('an older owner-only checkpoint still requires introductions before a missed handoff', async () => {
    using env = await fixture();
    const { owner, phone, tablet, node, a, b, pin, data } = env;
    const initial = await publishRoster(owner, pin.networkId, 1, [node, a, b]);
    const { introductions }: { introductions: RosterPeer[] } = JSON.parse(rosterMessage(initial, node));
    const transfer = await handoff(owner, phone, initial.roster);
    {
        await using service = env.start();
        await service.connect(owner, node.secret, rosterMessage(initial, node));
        await service.pump(() => service.catalogs().length === 4);
    }
    const legacy = env.checkpoint();
    delete legacy.members;
    writeFileSync(join(env.directory, 'roster-checkpoint.json'), JSON.stringify(legacy));
    {
        await using service = env.start();
        const source = await service.connect(owner, node.secret, JSON.stringify({ ownership: 'commit', transfer }),
            undefined, true);
        expect(source.seen).toEqual([installation(owner.publicKey, 1)]);
        expect(env.checkpoint().version).toBe(1);
        expect(service.catalogs()).toHaveLength(2);
        await source.send(JSON.stringify({ ownership: 'commit', transfer, introductions }));
        await service.pump(() => service.catalogs().length === 4);
        expect(env.checkpoint().version).toBe(2);
    }
    {
        await using service = env.start();
        const promoted = await service.connect(phone, introductions.find(t => t.key === a.key)!.secret,
            sync(pin.ownerKey, 1, rosterMessage(initial, node)), await kdbx.save('New owner'), true);
        expect(promoted.seen).toEqual([installation(a.key, 2)]);
        await promoted.send(sync(a.key, 2));
        expect(service.catalogs()).toHaveLength(4);
        expect(promoted.confirmed()).toBe(false);
        const published = JSON.stringify({ roster: transfer.next });
        await promoted.send(sync(a.key, 2, published));
        await service.pump(promoted.confirmed);
        expect(promoted.seen.at(-1)).toBe(installation(a.key, 2, transfer.next.signature));
        // Legacy clients still receive a plain list and can deliver backups.
        const former = await service.connect(owner, node.secret, undefined, await kdbx.save('Old owner'));
        const other = await service.connect(tablet, introductions.find(t => t.key === b.key)!.secret,
            undefined, await kdbx.save('Tablet'));
        await service.pump(() => former.confirmed() && other.confirmed());
        expect(former.seen).toEqual([published]);
        expect(other.seen).toEqual([published]);
        expect(storeStatus(data).revisions).toBe(3);
    }
});

test('only the new owner sees installation after a late same-version introduction and restart', async () => {
    using env = await fixture();
    const { owner, phone, tablet, node, a, b, pin } = env;
    const initial = await publishRoster(owner, pin.networkId, 1, [node, a]);
    const promotedSecret = initial.tickets[0].secret;
    const transfer = await handoff(owner, phone, initial.roster);
    const local = { ...node, ownerKey: a.key, secret: promotedSecret };
    const former = { ...local, ...transfer.offer.former, secret: a.secret };
    const added = await publishRoster(phone, pin.networkId, 3, [local, former, { ...b, ownerKey: a.key }], {
        roster: transfer.next, tickets: [], inherited: transfer.next.members.map(member => member.admission)
    });
    const direct = rosterMessage(added, local);
    {
        await using service = env.start();
        const source = await service.connect(owner, node.secret, sync(pin.ownerKey, 1, rosterMessage(initial, node)),
            undefined, true);
        const promoted = await service.connect(phone, promotedSecret, undefined, undefined, true);
        await promoted.send(JSON.stringify({ ownership: 'commit', transfer }));
        await service.pump(() => promoted.seen.includes(installation(a.key, 2, transfer.next.signature)));
        await source.send(sync(a.key, 3, JSON.stringify({ roster: added.roster })));
        await service.pump(() => promoted.seen.includes(installation(a.key, 3)));
        expect(promoted.seen.at(-1)).toBe(installation(a.key, 3));
        expect(env.checkpoint().handoff.members).toHaveLength(1);
        await promoted.send(sync(a.key, 3, direct));
        await service.pump(() => service.catalogs().length === 5 &&
            promoted.seen.includes(installation(a.key, 3, added.roster.signature)));
        expect(env.checkpoint().handoff.members).toHaveLength(2);
        expect(source.seen.at(-1)).toBe(sync(a.key, 3, JSON.stringify({ roster: added.roster })));
    }
    await using service = env.start();
    const promoted = await service.connect(phone, promotedSecret, JSON.stringify({ roster: transfer.next }));
    expect(service.catalogs()).toHaveLength(4);
    expect(promoted.seen).toEqual([]);
    await promoted.send(JSON.stringify({ roster: added.roster }));
    const restored = await service.connect(tablet, JSON.parse(direct).introductions[0].secret);
    expect(restored.seen).toEqual([JSON.stringify({ roster: added.roster })]);
});

test('the node never consents or becomes owner even if a browser mislabels it as a desktop', async () => {
    using env = await fixture();
    const { owner, local, node, pin } = env;
    const initial = await publishRoster(owner, pin.networkId, 1, [{ ...node, kind: 'desktop' }]);
    const transfer = await handoff(owner, local, initial.roster);
    await using service = env.start();
    const source = await service.connect(owner, node.secret, sync(pin.ownerKey, 1, rosterMessage(initial, node)),
        undefined, true);
    await service.pump(() => source.seen.includes(installation(pin.ownerKey, 1)));
    await source.send(JSON.stringify({ ownership: 'offer', offer: transfer.offer }));
    await source.send(JSON.stringify({ ownership: 'commit', transfer }));
    expect(source.seen).toEqual([installation(pin.ownerKey, 0), installation(pin.ownerKey, 1)]);
    expect(env.checkpoint().version).toBe(1);
    expect(env.checkpoint().handoff).toBeUndefined();
    expect(source.endpoint.closed).toBe(false);
    expect(await service.notify(owner)).toBe(true);
    expect(await service.result).toBeInstanceOf(RemovedFromNetwork);
});

test('owner introductions enable backups, public lists only relay membership and revoke live sessions', async () => {
    using env = await fixture();
    const { owner, phone, tablet, node, a, b, pin, data } = env;
    await using service = env.start();
    const initial = await publishRoster(owner, pin.networkId, 1, [node, a]);
    const source = await service.connect(owner, node.secret, rosterMessage(initial, node));
    const first = await service.connect(phone, initial.tickets[0].secret, undefined, await kdbx.save('Phone'));
    await service.pump(first.confirmed);
    expect(storeStatus(data).revisions).toBe(1);
    expect(first.seen).toEqual([JSON.stringify({ roster: initial.roster })]);
    const added = await publishRoster(owner, pin.networkId, 2, [node, a, b], initial);
    await first.send(JSON.stringify({ roster: added.roster }));
    await service.pump(() => first.seen.length === 2);
    expect(service.catalogs()).toHaveLength(4);
    expect(first.seen[1]).toBe(JSON.stringify({ roster: added.roster }));
    const direct = rosterMessage(added, node);
    await source.send(direct);
    const ticket = JSON.parse(direct).introductions.find((entry: RosterPeer) => entry.key === b.key);
    const second = await service.connect(tablet, ticket.secret);
    expect(first.endpoint.closed).toBe(false);
    const removed = await publishRoster(owner, pin.networkId, 3, [node, b], added);
    await second.send(JSON.stringify({ roster: removed.roster }));
    await service.pump(() => first.endpoint.closed);
    expect(second.endpoint.closed).toBe(false);
    expect(source.endpoint.closed).toBe(false);
    const retired = await publishRoster(owner, pin.networkId, 4, [b], removed);
    await second.send(JSON.stringify({ roster: retired.roster }));
    expect(await service.result).toBeInstanceOf(RemovedFromNetwork);
    expect(storeStatus(data).revisions).toBe(1);
    await using next = env.start();
    expect(await next.result).toBeInstanceOf(RemovedFromNetwork);
    expect(next.endpoints).toHaveLength(0);
});

test('restart retains only installed browser bindings and refuses old rosters', async () => {
    using env = await fixture();
    const { owner, node, a, b, pin } = env;
    const old = await publishRoster(owner, pin.networkId, 1, [node, a]);
    const latest = await publishRoster(owner, pin.networkId, 2, [node, b], old);
    {
        await using service = env.start();
        await service.connect(owner, node.secret, rosterMessage(latest, node));
        await service.pump(() => service.catalogs().length === 3);
        const file = join(env.directory, 'roster-checkpoint.json');
        const checkpoint = readFileSync(file, 'utf8');
        expect(statSync(file).mode & 0o777).toBe(0o600);
        expect(env.checkpoint().members).toEqual([
            { key: b.key, admission: b.admission, secret: latest.tickets[0].secret, kind: b.kind }
        ]);
        for (const value of [node.secret, a.key, old.tickets[0].secret, b.secret]) expect(checkpoint).not.toContain(value);
    }
    {
        await using service = env.start();
        await service.pump(() => service.catalogs().length === 2);
        const stale = await service.connect(owner, node.secret, rosterMessage(old, node), await kdbx.save('Owner'));
        expect(stale.endpoint.closed).toBe(false);
        expect(stale.confirmed()).toBe(false);
        expect(service.catalogs()).toHaveLength(3);
        await stale.send(rosterMessage(latest, node));
        await service.pump(stale.confirmed);
        expect(stale.endpoint.closed).toBe(false);
        expect(service.catalogs()).toHaveLength(3);
    }
    {
        await using service = env.start();
        const source = await service.connect(owner, node.secret, JSON.stringify({ roster: latest.roster }));
        expect(service.catalogs()).toHaveLength(3);
        await source.send(rosterMessage(latest, node));
        await service.pump(() => service.catalogs().length === 3);
        const replacement = await publishRoster(owner, pin.networkId, 3, [{ ...node, admission: nonce() }, b], latest);
        await source.send(JSON.stringify({ roster: replacement.roster }));
        expect(await service.result).toBeInstanceOf(RemovedFromNetwork);
    }
});

test('a recovering browser needs its exact admission and a non-forked signed roster before backup', async () => {
    using env = await fixture();
    const { owner, tablet, node, pin, a, b, data } = env;
    const old = await publishRoster(owner, pin.networkId, 1, [node, b]);
    const installed = await publishRoster(owner, pin.networkId, 2, [node, b], old);
    const fork = await publishRoster(owner, pin.networkId, 2, [node, a, b], old);
    const removed = await publishRoster(owner, pin.networkId, 3, [node], installed);
    const readmitted = await publishRoster(owner, pin.networkId, 3, [node, { ...b, admission: nonce() }], installed);
    const storage = await publishRoster(owner, pin.networkId, 3, [node, { ...b, kind: 'headless' }], installed);
    {
        await using service = env.start();
        await service.connect(owner, node.secret, rosterMessage(installed, node));
    }
    await using restart = env.start();
    const client = offlineClient();
    const sender = await restart.connect(tablet, installed.tickets[0].secret, undefined, await kdbx.save('Tablet'),
        false, client.events);
    for (const snapshot of [old, fork, removed, readmitted, storage]) {
        await sender.send(JSON.stringify({ roster: snapshot.roster }));
        expect(sender.confirmed()).toBe(false);
        expect(client.lists).toEqual([]);
        expect(env.checkpoint().signature === installed.roster.signature).toBe(true);
        expect(storeStatus(data).revisions).toBe(0);
    }
    await sender.send(JSON.stringify({ roster: installed.roster }));
    await restart.pump(sender.confirmed);
    expect(client.lists).toEqual([[]]);
    expect(storeStatus(data).revisions).toBe(1);
    const retired = await publishRoster(owner, pin.networkId, 3, [b], installed);
    await sender.send(JSON.stringify({ roster: retired.roster }));
    expect(await restart.result).toBeInstanceOf(RemovedFromNetwork);
    await using afterRemoval = env.start();
    expect(await afterRemoval.result).toBeInstanceOf(RemovedFromNetwork);
    expect(afterRemoval.endpoints).toHaveLength(0);
});

test('a recovery binding cannot be used by a different browser or a second Headless node', async () => {
    using env = await fixture();
    const { owner, phone, node, pin, a, b, data } = env;
    const initial = await publishRoster(owner, pin.networkId, 1, [node, { ...a, kind: 'headless' }, b]);
    const update = rosterMessage(initial, node);
    const introductions: RosterPeer[] = JSON.parse(update).introductions;
    {
        await using service = env.start();
        await service.connect(owner, node.secret, update);
        expect(env.checkpoint().members.map((device: RosterPeer) => device.key)).toEqual([b.key]);
    }
    await using restart = env.start();
    await restart.pump(() => restart.catalogs().length === 2);
    const ticket = introductions.find(device => device.key === b.key)!;
    await expect(restart.connect(phone, ticket.secret, JSON.stringify({ roster: initial.roster }),
        await kdbx.save('Unrelated'))).rejects.toThrow('peer');
    expect(storeStatus(data).revisions).toBe(0);
});

test('a personal backup cannot restore network channels or delegated offers', async () => {
    using env = await fixture();
    const { owner, node, pin, b } = env;
    const initial = await publishRoster(owner, pin.networkId, 1, [node, b]);
    {
        await using service = env.start();
        await service.connect(owner, node.secret, rosterMessage(initial, node));
    }
    await using personal = env.start({ key: owner.publicKey, secret: node.secret });
    const client = offlineClient();
    const browser = await personal.connect(owner, node.secret, undefined, await kdbx.save('Local backup'),
        false, client.events);
    await personal.pump(browser.confirmed);
    expect(client.lists).toEqual([]);
    expect(browser.seen).toEqual([]);
    expect(personal.catalogs()).toHaveLength(2);
});

test('a fresh pairing with the same owner and network accepts a new admission and keeps previous backups', async () => {
    using env = await fixture();
    const { owner, node, peer, pin, data } = env;
    const initial = await publishRoster(owner, pin.networkId, 1, [node]);
    {
        await using service = env.start();
        const first = await service.connect(owner, node.secret, rosterMessage(initial, node), await kdbx.save('First'));
        await service.pump(first.confirmed);
    }
    const replacement = { ...node, secret: nonce(), admission: nonce() };
    const next = await publishRoster(owner, pin.networkId, 2, [replacement], initial);
    await using service = env.start({ ...peer, secret: replacement.secret });
    const second = await service.connect(owner, replacement.secret, rosterMessage(next, replacement),
        await kdbx.save('Reauthorized'));
    await service.pump(() => second.confirmed() || second.endpoint.closed);
    expect(second.confirmed()).toBe(true);
    expect(second.endpoint.closed).toBe(false);
    expect(storeStatus(data).revisions).toBe(2);
});

test('re-admitting a browser retires its previous live session before accepting the new ticket', async () => {
    using env = await fixture();
    const { owner, node, phone, a, pin } = env;
    await using service = env.start();
    const first = await publishRoster(owner, pin.networkId, 1, [node, a]);
    const source = await service.connect(owner, node.secret, rosterMessage(first, node));
    const old = await service.connect(phone, first.tickets[0].secret);
    const next = await publishRoster(owner, pin.networkId, 2, [node, { ...a, admission: nonce() }], first);
    await source.send(rosterMessage(next, node));
    await service.pump(() => old.endpoint.closed);
    const fresh = await service.connect(phone, next.tickets[0].secret);
    expect(fresh.seen).toEqual([JSON.stringify({ roster: next.roster })]);
    expect(source.endpoint.closed).toBe(false);
});

test('a first owner list excluding the local node stops service and never grants backup access', async () => {
    using env = await fixture();
    const { owner, node, a, pin } = env;
    await using service = env.start();
    const source = await service.connect(owner, node.secret, undefined, await kdbx.save('Excluded'));
    const denied = await publishRoster(owner, pin.networkId, 1, [a]);
    await source.send(JSON.stringify({ roster: denied.roster }));
    expect(await service.result).toBeInstanceOf(RemovedFromNetwork);
    expect(storeStatus(env.data).revisions).toBe(0);
});

test('an owner departure before the first roster survives restart and applies only to that pairing', async () => {
    using env = await fixture();
    const { owner, peer, node, pin } = env;
    {
        await using service = env.start();
        expect(await service.notify(owner)).toBe(true);
        expect(await service.result).toBeInstanceOf(RemovedFromNetwork);
        expect(service.endpoints.every(e => e.closed)).toBe(true);
    }
    {
        await using restart = env.start();
        expect(await restart.result).toBeInstanceOf(RemovedFromNetwork);
        expect(restart.endpoints).toHaveLength(0);
    }
    const replacement = { ...node, secret: nonce(), admission: nonce() };
    const roster = await publishRoster(owner, pin.networkId, 2, [replacement]);
    await using fresh = env.start({ ...peer, secret: replacement.secret });
    const client = await fresh.connect(owner, replacement.secret, rosterMessage(roster, replacement), await kdbx.save('Fresh'));
    await fresh.pump(client.confirmed);
});

test('only an owner network departure closes live sessions and keeps previously confirmed backups', async () => {
    using env = await fixture();
    const { owner, phone, node, pin, a } = env;
    await using service = env.start();
    const roster = await publishRoster(owner, pin.networkId, 1, [node, a]);
    const source = await service.connect(owner, node.secret, rosterMessage(roster, node));
    const member = await service.connect(phone, roster.tickets[0].secret, undefined, await kdbx.save('Existing'));
    await service.pump(member.confirmed);
    await expect(service.notify(phone)).rejects.toThrow('peer');
    service.connectivity.dispatchEvent(new Event('change'));
    await expect(service.notify(owner, nonce())).rejects.toThrow('invalid network departure');
    expect(member.endpoint.closed).toBe(false);
    expect(source.endpoint.closed).toBe(false);
    service.connectivity.dispatchEvent(new Event('change'));
    expect(await service.notify(owner)).toBe(true);
    expect(await service.result).toBeInstanceOf(RemovedFromNetwork);
    expect(member.endpoint.closed).toBe(true);
    expect(source.endpoint.closed).toBe(true);
    expect(storeStatus(env.data).revisions).toBe(1);
});

test('losing the removal acknowledgement cannot restore this pairing on restart', async () => {
    using env = await fixture();
    let dropped = 0;
    await using service = env.start(env.peer, () => { dropped++; });
    expect(await service.notify(env.owner)).toBe(false);
    expect(dropped).toBe(1);
    expect(await service.result).toBeInstanceOf(RemovedFromNetwork);
    await using restart = env.start();
    expect(await restart.result).toBeInstanceOf(RemovedFromNetwork);
    expect(restart.endpoints).toHaveLength(0);
});

test('a failed removal write stops the node without sending an acknowledgement', async () => {
    using env = await fixture();
    async function run() {
        await using service = env.start();
        await service.pump(() => service.endpoints.length === 2);
        // Prevent the atomic rename after startup without changing permissions.
        mkdirSync(join(env.directory, 'roster-checkpoint.json'));
        expect(await service.notify(env.owner)).toBe(false);
        expect(await service.result).toBeInstanceOf(StorageError);
        expect(service.endpoints.every(endpoint => endpoint.closed)).toBe(true);
    }
    // The fixture rethrows a storage failure at disposal.
    await expect(run()).rejects.toBeInstanceOf(StorageError);
});

test('profile relay restarts without owner, rechecks admissions and never caches or forwards subscriptions', async () => {
    const { authorizeProfileRelay, rosterClient, signClientProfile, verifyClientProfile } = await import('@keewebx/mesh');
    using env = await fixture();
    const { owner, phone, tablet, node, a, b, pin, directory } = env;
    const initial = await publishRoster(owner, pin.networkId, 1, [node, a, b]);
    const { roster } = initial;
    const update = rosterMessage(initial, node);
    const { introductions }: { introductions: RosterPeer[] } = JSON.parse(update);
    const secret = (id: Identity) => introductions.find(peer => peer.key === id.publicKey)!.secret;
    const profile = await signClientProfile(phone, rosterClient(roster, a.key), 3, {
        clientType: 'pwa', name: 'Mobile', version: null, capabilities: ['push.receive.v1'], vapidPublicKey: null
    });
    const cursor = { ownership: 'sync', ownerKey: pin.ownerKey, version: 1, profileGossip: 1 };
    const published = await authorizeProfileRelay(phone, roster, profile);
    const delta = { roster: roster.signature, revisions: [0, 0, 0, 0], updates: [published] };
    const cache = join(directory, 'client-profiles.json');
    const endpoint = 'https://web.push.apple.com/test_fixture_00000000';
    const push = await HeadlessPush.create({ localKey: node.key, receiverKey: a.key,
        signal: new AbortController().signal, current() {}, fetch: async () => { throw Error('unexpected network'); } });
    {
        await using service = env.start(undefined, undefined, push);
        const admin = await service.connect(owner, node.secret, sync(pin.ownerKey, 1, update), undefined, true);
        const source = await service.connect(phone, secret(phone), JSON.stringify({ ...cursor, profileDelta: delta }),
            undefined, true);
        await service.pump(() => source.seen.some(text => JSON.parse(text).pushKey));
        const vapidPublicKey = JSON.parse(source.seen.at(-1)!).pushKey;
        expect(vapidPublicKey).toBe(push.publicKeyFor(a.key));
        await source.send(JSON.stringify({ ...cursor, profileDelta: delta, pushSubscription: { vapidPublicKey, endpoint } }));
        await service.pump(() => source.seen.some(text => JSON.parse(text).pushReceipt));
        expect(JSON.parse(source.seen.at(-1)!).pushReceipt).toBe(
            await hash(encode('kwx/push-subscription/1', vapidPublicKey, endpoint).buffer));
        const persisted = readFileSync(cache, 'utf8');
        expect(persisted).toContain(profile.signature);
        expect(statSync(cache).mode & 0o777).toBe(0o600);
        for (const privateValue of [node.secret, secret(phone), endpoint, vapidPublicKey]) {
            expect(persisted).not.toContain(privateValue);
            expect(admin.seen.join('')).not.toContain(privateValue);
        }
    }
    await using service = env.start();
    const restored = await service.connect(tablet, secret(tablet), JSON.stringify({
        ...cursor, message: JSON.stringify({ roster }), profileDelta: { ...delta, updates: [] }
    }), undefined, true);
    await service.pump(() => restored.seen.some(text => text.includes(profile.signature)));
    const result = JSON.parse(restored.seen.at(-1)!);
    expect(result.profileDelta.updates).toContainEqual(published);
    expect(result.pushReceipt).toBeUndefined();
    expect(result.pushKey).toBeUndefined();
    const self = result.profileDelta.updates.find((row: { profile: { clientKey: string } }) =>
        row.profile.clientKey === node.key).profile;
    expect((await verifyClientProfile(self, rosterClient(roster, node.key))).clientType).toBe('headless');
    const next = await publishRoster(owner, pin.networkId, 2, [node, b], initial);
    await restored.send(JSON.stringify({ ...cursor, version: 2, message: JSON.stringify({ roster: next.roster }) }));
    await service.pump(() => !readFileSync(cache, 'utf8').includes(profile.signature));
    await restored.send(JSON.stringify({ ...cursor, profileDelta: delta, message: JSON.stringify({ roster }) }));
    expect(env.checkpoint().version).toBe(2);
    expect(readFileSync(cache, 'utf8')).not.toContain(profile.signature);
});
