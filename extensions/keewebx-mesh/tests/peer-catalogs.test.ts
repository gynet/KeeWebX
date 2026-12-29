import { expect, mock, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import { joinDeviceNetwork, publishRoster, readDeviceNetwork, receiveRoster, rosterMessage } from '@keewebx/mesh';
import { catalog, type OfflineSend } from '@keewebx/sync/catalog';
import { encodeOffline, signOfflineGrant } from '@keewebx/sync/offline';
import { link, me, network } from '../../../shared/p2p/tests/link';
import { serveNetwork } from '../../../companions/headless/src/serve-network';
import { initStore, openStore } from '../../../companions/headless/src/store';
import { transactionFixture } from './transaction-fixture';
import { modelFixture } from './vault-fixture';

const profile = transactionFixture();
const browser = { isSecureContext: true, RTCPeerConnection: class {}, top: {} };
browser.top = browser;
Object.assign(globalThis, { window: browser, IDBKeyRange: { bound: (lower: string[]) => ({ lower }) } });
mock.module('comp/app/session-access', () => ({ getSessionAccess: () => ({ state: 'open' }) }));
const { deviceIdentity } = await import('../store');
const { PeerCatalogs } = await import('../peer-catalogs');
const { VaultReports } = await import('../vault-reports');

async function membership() {
    profile.reset();
    const [admin, author, node, member] = await Promise.all([me(), me(), me(), deviceIdentity()]);
    const pin = { networkId: nonce(), ownerKey: admin.publicKey, roster: true } as const;
    const paired = (key: string) => ({ ...pin, key, secret: nonce(), admission: nonce() });
    const tablet = paired(member.publicKey), phone = paired(author.publicKey);
    const mini = { ...paired(node.publicKey), kind: 'headless' as const };
    const snapshot = await publishRoster(admin, pin.networkId, 1, [tablet, phone, mini]);
    const directory = async (peer: typeof tablet) => {
        const owner = { ...pin, key: admin.publicKey, secret: peer.secret };
        return (await receiveRoster(pin, peer.key, owner, [owner], undefined, rosterMessage(snapshot, peer)))!.devices;
    };
    const peers = await directory(tablet), bindings = await directory(mini);
    profile.seed(['device-sync-devices', 1], peers.map(peer => ({ ...peer, name: 'Peer' })));
    profile.seed(['device-sync-membership', 1], joinDeviceNetwork(readDeviceNetwork(undefined), pin.networkId, pin.ownerKey, 'member'));
    profile.seed(['device-sync-roster', 1], { roster: snapshot.roster, tickets: [] });
    return { admin, author, node, pin, tablet, phone, mini, snapshot, bindings };
}

test('a member reestablishes the signed roster and receives a Headless listing while both owners stay silent', async () => {
    const { admin, author, node, pin, tablet, phone, mini, snapshot, bindings } = await membership();
    const grant = await signOfflineGrant(author, {
        networkId: pin.networkId, roster: snapshot.roster.signature, node: mini.key,
        recipient: tablet.key, sourceId: nonce(), id: nonce(), name: 'Work', head: nonce()
    });
    const wire = link();
    const { files, model } = modelFixture();
    files.length = 0;
    const connected = mock((_key: string) => {});
    const reports = new VaultReports(async () => [], () => {}, () => false);
    const sessions = new PeerCatalogs(() => {}, connected, async () => {}, reports, () => {});
    const peer = bindings.find(item => item.key === tablet.key)!;
    let send: OfflineSend | undefined;
    const backup = await catalog(wire.transport, node, network, peer, {
        current: () => true, role: 'headless', async list() { return []; },
        async read() { throw Error('unexpected read'); }, received() {}, changed() {}, closed() {},
        offline: { ready(dispatch) { send = dispatch; }, async message() {}, closed() {} },
        roster: {
            ownerTransfer: true,
            async send() { return JSON.stringify({ ownership: 'sync', ownerKey: pin.ownerKey, version: 1 }); },
            async receive(text) {
                const { message } = JSON.parse(text);
                expect(JSON.parse(message)).toEqual({ roster: snapshot.roster });
                const verified = await receiveRoster(pin, mini.key, peer, bindings, undefined, message);
                expect(verified?.roster.signature).toBe(grant.roster);
                await send!(['list'], encodeOffline([grant]));
            }
        }
    });
    try {
        sessions.tick(model, wire.transport, network, () => true);
        const deadline = performance.now() + 2000;
        while (wire.endpoints.length < 4 && performance.now() < deadline) await Bun.sleep(1);
        expect(wire.endpoints).toHaveLength(4);
        expect(sessions.offlineVaults.backups()).toEqual([]);
        await wire.handshake(wire.endpoints[0]);
        expect(connected.mock.calls).toEqual([[mini.key]]);
        expect(sessions.status(admin.publicKey)).toBe('disconnected');
        expect(sessions.status(phone.key)).toBe('disconnected');
        expect(sessions.status(mini.key)).toBe('online');
        expect(sessions.offlineVaults.backups().map(offer => offer.grant)).toEqual([grant]);
        await send!(['list'], encodeOffline([]));
        await wire.drain();
        expect(sessions.offlineVaults.backups()).toEqual([]);
        expect(sessions.status(mini.key)).toBe('online');
    } finally {
        sessions.reset();
        backup.stop();
    }
});

test('a Headless connection is online before its private introductions are acknowledged', async () => {
    profile.reset();
    const [owner, node, member] = await Promise.all([deviceIdentity(), me(), me()]);
    const pin = { networkId: nonce(), ownerKey: owner.publicKey, roster: true } as const;
    const mini = { ...pin, key: node.publicKey, secret: nonce(), admission: nonce(), name: 'Mini', kind: 'headless' as const };
    const phone = { ...pin, key: member.publicKey, secret: nonce(), admission: nonce(), name: 'Phone' };
    const snapshot = await publishRoster(owner, pin.networkId, 1, [mini, phone]);
    profile.seed(['device-sync-devices', 1], [mini, phone]);
    profile.seed(['device-sync-membership', 1], joinDeviceNetwork(readDeviceNetwork(undefined), pin.networkId, pin.ownerKey, 'owner'));
    profile.seed(['device-sync-roster', 1], snapshot);
    const wire = link();
    const { files, model } = modelFixture();
    files.length = 0;
    const reports = new VaultReports(async () => [], () => {}, () => false);
    const sessions = new PeerCatalogs(() => {}, () => {}, async () => {}, reports, () => {});
    let installedRoster = '';
    const peer = { ...pin, key: pin.ownerKey, secret: mini.secret };
    const backup = await catalog(wire.transport, node, network, peer, {
        current: () => true, role: 'headless', async list() { return []; },
        async read() { throw Error('unexpected read'); }, received() {}, changed() {}, closed() {},
        roster: {
            ownerTransfer: true,
            async send() { return JSON.stringify({ ownership: 'sync', ownerKey: pin.ownerKey, version: 1, installedRoster }); },
            async receive(text) {
                const { message } = JSON.parse(text);
                expect(message).toEqual(rosterMessage(snapshot, mini));
            }
        }
    });
    try {
        sessions.tick(model, wire.transport, network, () => true);
        const deadline = performance.now() + 2000;
        while (wire.endpoints.length < 3 && performance.now() < deadline) await Bun.sleep(1);
        await wire.handshake(wire.endpoints[0]);
        expect(sessions.status(mini.key)).toBe('online');
        expect(sessions.pendingConnections(mini)).toBe(true);
        expect(sessions.pendingConnections({ ...mini, admission: nonce() })).toBe(false);
        expect(sessions.pendingConnections({ ...mini, secret: nonce() })).toBe(false);
        installedRoster = snapshot.roster.signature;
        await backup.refreshRoster();
        await wire.drain();
        expect(sessions.pendingConnections(mini)).toBe(false);
        expect(sessions.status(mini.key)).toBe('online');
        expect(sessions.offlineVaults.backups()).toEqual([]);
    } finally {
        sessions.reset();
        backup.stop();
    }
});

test('losing both owner links preserves Member to Headless presence, including across cold starts', async () => {
    const { admin, node, pin, phone, tablet, mini, snapshot } = await membership();
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mesh-introductions-'));
    const owner = { ...pin, key: pin.ownerKey, secret: mini.secret };
    const data = join(directory, 'store');
    initStore(data);
    try {
        for (let round = 0; round < 4; round++) {
            const store = openStore(data);
            const wire = link();
            const stop = new AbortController();
            const { files, model } = modelFixture();
            files.length = 0;
            const connected: string[] = [];
            const reports = new VaultReports(async () => [], () => {}, () => false);
            const sessions = new PeerCatalogs(() => {}, key => connected.push(key), async () => {}, reports, () => {});
            const running = serveNetwork({ directory, local: node, peer: owner, signal: stop.signal, store,
                network, transport: wire.transport, current() {}, log() {} });
            const joined = new Set<string>();
            const matching = () => wire.endpoints.find(entry => !entry.closed && !joined.has(entry.address.room) &&
                wire.endpoints.some(other => other !== entry && !other.closed && entry.address.room === other.address.room));
            async function handshake() {
                const limit = performance.now() + 2_000;
                while (!matching() && performance.now() < limit) await Bun.sleep(1);
                const pair = matching();
                if (!pair) throw Error('No mutually introduced pair');
                await wire.handshake(pair);
                joined.add(pair.address.room);
                return pair.address.room;
            }
            async function introduce(device: typeof tablet) {
                const ownerSession = await catalog(wire.transport, admin, network, device, {
                    role: 'browser', interactive: device === tablet, current: () => true, roster: {
                        ownerTransfer: true,
                        async send() {
                            return JSON.stringify({ ownership: 'sync', ownerKey: pin.ownerKey,
                                version: 1, message: rosterMessage(snapshot, device) });
                        },
                        async receive() {}
                    },
                    async list() { return []; }, async read() { throw Error('unexpected read'); },
                    received() {}, changed() {}, closed() {}
                });
                const room = await handshake();
                return () => {
                    ownerSession.stop();
                    for (const endpoint of wire.endpoints) {
                        if (!endpoint.closed && endpoint.address.room === room) endpoint.events.closed();
                    }
                };
            }
            try {
                if (!round) {
                    const disconnectNode = await introduce(mini);
                    sessions.tick(model, wire.transport, network, () => true);
                    await handshake();
                    const disconnectBrowser = await introduce(tablet);
                    expect(sessions.status(pin.ownerKey)).toBe('online');
                    expect(sessions.status(mini.key)).toBe('online');
                    disconnectBrowser();
                    disconnectNode();
                    await wire.drain();
                } else {
                    sessions.tick(model, wire.transport, network, () => true);
                    await handshake();
                }
                expect(connected).toEqual(round ? [mini.key] : [mini.key, pin.ownerKey]);
                expect(sessions.status(mini.key)).toBe('online');
                expect(sessions.status(pin.ownerKey)).toBe('disconnected');
                expect(sessions.status(phone.key)).toBe('disconnected');
            } finally {
                sessions.reset();
                stop.abort();
                await running;
                store.close();
            }
        }
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
