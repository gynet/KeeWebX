import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce, type Identity } from '@keewebx/crypto';
import { publishRoster, rosterMessage, type RosterPeer } from '@keewebx/mesh';
import type { PairTransport } from '@keewebx/p2p/transport';
import { catalog } from '@keewebx/sync/catalog';
import { link, me, network } from '../../../shared/p2p/tests/link';
import { initStore, openStore, storeStatus } from '../src';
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

    function start(pairing = peer) {
        const wire = link();
        const transport: PairTransport = {
            open: (...args) => ({ ...wire.transport.open(...args), liveCatalog: true })
        };
        const controller = new AbortController();
        const clients: Awaited<ReturnType<typeof catalog>>[] = [];
        const result = serveNetwork({
            directory, store, peer: pairing, local, signal: controller.signal, network, transport,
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
            const scanner = wire.endpoints.at(-1)!;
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
        return {
            result, pump, connect, endpoints: wire.endpoints,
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
    expect(service.endpoints).toHaveLength(4);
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
        await service.pump(() => service.endpoints.length === 3);
        const checkpoint = readFileSync(join(env.directory, 'roster-checkpoint.json'), 'utf8');
        for (const value of [node.secret, b.key, latest.tickets[0].secret]) expect(checkpoint).not.toContain(value);
    }
    {
        await using service = env.start();
        await service.pump(() => service.endpoints.length === 1);
        const stale = await service.connect(owner, node.secret, rosterMessage(old, node), await kdbx.save('Owner'));
        expect(stale.endpoint.closed).toBe(false);
        expect(stale.confirmed()).toBe(false);
        expect(service.endpoints).toHaveLength(2);
        await stale.send(rosterMessage(latest, node));
        await service.pump(stale.confirmed);
        expect(stale.endpoint.closed).toBe(false);
        expect(service.endpoints).toHaveLength(3);
    }
    {
        await using service = env.start();
        const source = await service.connect(owner, node.secret, JSON.stringify({ roster: latest.roster }));
        expect(service.endpoints).toHaveLength(2);
        await source.send(rosterMessage(latest, node));
        await service.pump(() => service.endpoints.length === 3);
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
