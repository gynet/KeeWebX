import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce, type Identity } from '@keewebx/crypto';
import { publishRoster, rosterMessage, type RosterPeer } from '@keewebx/mesh';
import { noticeInbox, route } from '@keewebx/p2p/pairing';
import { connect as openSession } from '@keewebx/p2p/session';
import type { PairTransport } from '@keewebx/p2p/transport';
import { catalog } from '@keewebx/sync/catalog';
import { link, me, network } from '../../../shared/p2p/tests/link';
import { initStore, openStore, StorageError, storeStatus } from '../src';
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
    const store = openStore(data);

    function start(pairing = peer, dropAck?: () => void) {
        const wire = link();
        const transport: PairTransport = {
            open(...args) {
                const channel = wire.transport.open(...args);
                return {
                    ...channel, liveCatalog: true,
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
            directory, store, peer: pairing, local, signal: controller.signal, network, transport, connectivity,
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
        async function connect(id: Identity, secret: string, message?: string, bytes?: ArrayBuffer) {
            let receipts = 0;
            const seen: string[] = [];
            const client = await catalog(transport, id, network, { ...pairing, key: local.publicKey, secret }, {
                current: () => true,
                roster: { async send() { return message; }, async receive(text) { seen.push(text); } },
                async list() { return bytes ? [{ name: 'Test vault', id: nonce() }] : []; },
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
            return {
                seen, endpoint, confirmed: () => receipts > 0,
                async send(value: string) {
                    message = value;
                    await client.refreshRoster();
                    await wire.drain();
                }
            };
        }
        async function notify(sender: Identity, scope = '') {
            const room = await route(await noticeInbox(pairing, local.publicKey), network, 'notice');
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
                if (error && !(error instanceof RemovedFromNetwork)) throw error;
                expect(wire.endpoints.every(endpoint => endpoint.closed)).toBe(true);
            }
        };
    }
    return {
        owner, phone, tablet, pin, peer, node, a, b, data, directory, start,
        [Symbol.dispose]() { store.close(); rmSync(directory, { recursive: true }); }
    };
}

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

test('restart remembers the latest admission, refuses old rosters and needs fresh delivery of introductions', async () => {
    using env = await fixture();
    const { owner, node, a, b, pin } = env;
    const old = await publishRoster(owner, pin.networkId, 1, [node, a]);
    const latest = await publishRoster(owner, pin.networkId, 2, [node, b], old);
    {
        await using service = env.start();
        await service.connect(owner, node.secret, rosterMessage(latest, node));
        await service.pump(() => service.catalogs().length === 3);
        const checkpoint = readFileSync(join(env.directory, 'roster-checkpoint.json'), 'utf8');
        for (const value of [node.secret, b.key, latest.tickets[0].secret]) expect(checkpoint).not.toContain(value);
    }
    {
        await using service = env.start();
        await service.pump(() => service.catalogs().length === 1);
        const stale = await service.connect(owner, node.secret, rosterMessage(old, node), await kdbx.save('Owner'));
        expect(stale.endpoint.closed).toBe(false);
        expect(stale.confirmed()).toBe(false);
        expect(service.catalogs()).toHaveLength(2);
        await stale.send(rosterMessage(latest, node));
        await service.pump(stale.confirmed);
        expect(stale.endpoint.closed).toBe(false);
        expect(service.catalogs()).toHaveLength(3);
    }
    {
        await using service = env.start();
        const source = await service.connect(owner, node.secret, JSON.stringify({ roster: latest.roster }));
        expect(service.catalogs()).toHaveLength(2);
        await source.send(rosterMessage(latest, node));
        await service.pump(() => service.catalogs().length === 3);
        const replacement = await publishRoster(owner, pin.networkId, 3, [{ ...node, admission: nonce() }, b], latest);
        await source.send(JSON.stringify({ roster: replacement.roster }));
        expect(await service.result).toBeInstanceOf(RemovedFromNetwork);
    }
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
