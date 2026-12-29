import { afterEach, expect, mock, setSystemTime, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CryptoEngine, Credentials, Kdbx } from 'kdbxweb';
import { generateIdentity, hash, identity, nonce, type Identity } from '@keewebx/crypto';
import { joinDeviceNetwork, publishRoster, readDeviceNetwork } from '@keewebx/mesh';
import { offerId, ownerTag } from '@keewebx/sync/catalog';
import { encodeOffline, signOfflineGrant, type OfflineGrant } from '@keewebx/sync/offline';
import { fileRecords } from 'storage/file-records';
import { argon2 } from '../../../core/db/test/test-support/argon2';
import { saveCatalogCopy } from '../../../companions/headless/src/catalog-backup';
import { offlineIndex } from '../../../companions/headless/src/offline-index';
import { offlineVaults } from '../../../companions/headless/src/offline-vaults';
import { checkStore, initStore, openStore } from '../../../companions/headless/src/store';
import type { Device } from '../store';
import { vaultStateKey } from '../records';
import { modelFixture } from './vault-fixture';
import { transactionFixture } from './transaction-fixture';

// Two browser profiles in one process. Route storage and the normally
// process-wide identity cache with the profile that initiated each operation.
const phoneStorage = transactionFixture(), tabletStorage = transactionFixture();
type Storage = typeof phoneStorage;
const profiles = new AsyncLocalStorage<{ storage: Storage; me: Identity }>();
function profile() {
    const active = profiles.getStore();
    if (!active) throw Error('missing browser profile');
    return active;
}
const io = {
    get db() { return profile().storage.db; },
    initDb: (done: () => void) => done(),
    beginTransaction: (mode: IDBTransactionMode) => profile().storage.db.transaction('files', mode)
};
mock.module('storage', () => ({ Storage: { cache: { io, enabled: true } } }));
const browser = { top: {}, isSecureContext: true, RTCPeerConnection: class {} };
browser.top = browser;
Object.assign(globalThis, { window: browser });
CryptoEngine.setArgon2Impl(argon2);
const session = { state: 'open', epoch: 1, isCurrent: (epoch: number) => session.epoch === epoch };
mock.module('comp/app/session-access', () => ({ getSessionAccess: () => session }));
mock.module('app/pending-drafts', () => ({ blocksVaultReplacement: () => false }));
const store = await import('../store');
mock.module('../store', () => ({ ...store, deviceIdentity: async () => profile().me }));
const { rememberLocalSave } = await import('hooks/local-save');
const { MemberBackups } = await import('../member-backups');
const { OfflineVaults } = await import('../offline-vaults');
const { openMemberSync } = await import('../member-sync');
const { syncGrant } = await import('../enrollment');
const { reviewPlan, vaultHost } = await import('../host');

afterEach(() => setSystemTime());

const fields = (db: Kdbx) => db.getDefaultGroup().entries[0].fields;
const newDevice = async () => identity(await generateIdentity());

async function until(label: string, ready: () => boolean | Promise<boolean>) {
    const deadline = performance.now() + 3000;
    while (!await ready()) {
        if (performance.now() > deadline) throw Error('Timed out waiting for ' + label);
        await Bun.sleep(2);
    }
}

async function fixture() {
    const [admin, owner, mini, phone, tablet] = await Promise.all([
        newDevice(), newDevice(), newDevice(), newDevice(), newDevice()
    ]);
    const pin = { networkId: nonce(), ownerKey: admin.publicKey, roster: true } as const;
    const member = (me: Identity, name: string, kind: Device['kind']): Device =>
        ({ ...pin, key: me.publicKey, name, kind, secret: nonce(), admission: nonce() });
    const manager: Device = { ...pin, key: admin.publicKey, name: 'Admin', kind: 'mobile', secret: nonce() };
    const sender = member(owner, 'Owner', 'desktop');
    const node = member(mini, 'Mini', 'headless');
    const a = member(phone, 'Phone', 'mobile'), b = member(tablet, 'Tablet', 'mobile');
    const { roster } = await publishRoster(admin, pin.networkId, 1, [node, sender, a, b]);
    const network = joinDeviceNetwork(readDeviceNetwork(undefined), pin.networkId, manager.key, 'member');
    const original = Kdbx.create(new Credentials(null), 'Work');
    original.createEntry(original.getDefaultGroup()).fields.set('Title', 'Initial');
    const initial = await original.save(), head = await hash(initial);
    const root = original.getDefaultGroup().uuid.id;
    const sourceId = await offerId(node, root);
    const grantFor = async (recipient: Device, head: string) => signOfflineGrant(owner, {
        networkId: pin.networkId, roster: roster.signature, node: node.key, recipient: recipient.key,
        sourceId, id: await offerId(recipient, root), head, name: 'Work'
    }, true);
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'member-exchange-'));
    const volume = join(directory, 'store');
    initStore(volume);
    const sqlite = openStore(volume);
    const stop = new AbortController();
    const active = () => !stop.signal.aborted;
    const current = () => stop.signal.throwIfAborted();
    const service = offlineVaults(sqlite, mini, offlineIndex(directory, current), stop.signal);
    function close() {
        stop.abort();
        sqlite.close();
        rmSync(directory, { recursive: true, force: true });
    }

    let grants: OfflineGrant[];
    async function publishOwner(bytes: ArrayBuffer) {
        const version = await hash(bytes);
        grants = await Promise.all([grantFor(a, version), grantFor(b, version)]);
        const issuer = service.session(sender.key, active);
        issuer.ready(async () => {});
        await service.backup(sender.key, sourceId, bytes,
            () => saveCatalogCopy(sqlite, mini, sender, { id: sourceId, name: 'Work' }, bytes, current));
        await issuer.message(['member-hello']);
        await issuer.message(['member-access', sourceId], encodeOffline(grants));
        issuer.closed();
    }

    async function connect(me: Identity, storage: Storage, self: Device, other: Device) {
        const run = <T>(action: () => T) => profiles.run({ storage, me }, action);
        const owner = { ...sender, secret: self.secret };
        storage.reset();
        storage.seed(['device-sync-devices', 1], [manager, owner, node, other]);
        storage.seed(['device-sync-membership', 1], network);
        storage.seed(['device-sync-roster', 1], { roster });
        // Both clients only receive this vault and have no outgoing grants.
        const vaults = new OfflineVaults(() => {}, node => store.offlinePermissions(node, false));
        const { file, model, info } = modelFixture(self.name);
        const changes: { peer: string; review: boolean }[] = [];
        const sync = new MemberBackups(model, vaults, () => {}, (_, peer, review) => changes.push({ peer, review }));
        let beforePut: (() => Promise<void>) | undefined;
        let uploads = 0;
        let disconnect: () => void;
        async function reconnect() {
            const { events } = vaults.session(node, me, active)!;
            const remote = service.session(me.publicKey, active);
            disconnect = () => { sync.reset(); events.closed(); remote.closed(); };
            run(() => events.ready(async (fields, bytes, signal) => {
                if (fields[0] === 'member-put') {
                    uploads++;
                    if (beforePut) await beforePut();
                }
                signal?.throwIfAborted();
                await remote.message([...fields], bytes?.slice(0));
            }));
            remote.ready(async (fields, bytes, signal) => {
                signal?.throwIfAborted();
                await run(() => events.message([...fields], bytes?.slice(0)));
            });
            await until(self.name + ' offer', () => vaults.offers().length === 1);
            await until(self.name + ' editor directory', () => !!vaults.backups()[0]?.editors);
            expect(vaults.backups()[0].editors).toEqual([other.key]);
        }
        stop.signal.addEventListener('abort', () => disconnect(), { once: true });
        await reconnect();
        const offer = vaults.offers()[0];
        const currentGrant = () => grants.find(grant => grant.recipient === self.key)!;
        const grant = currentGrant();
        expect(offer.grant.signature).toBe(grant.signature);
        const source = { id: grant.id, owner: await ownerTag(owner, grant.id) };
        Object.assign(info, { shareSource: source });
        async function reopen() {
            const bytes = await store.saved(file.id);
            file.db = await Kdbx.load(bytes.slice(0), new Credentials(null));
            rememberLocalSave(model, file, bytes);
        }
        await run(async () => {
            const bytes = await vaults.download(offer, stop.signal);
            expect(bytes).toEqual(initial);
            storage.seed(file.id, bytes);
            await reopen();
            const binding = await syncGrant(file, owner);
            const peer = { ...binding, source, grantId: nonce(), head, base: bytes };
            storage.seed(vaultStateKey(file.id), { peers: [peer] });
            await until(self.name + ' member channel', () => [...vaults.memberLinks(file.id, grant.id)].length === 1);
        });
        function tick() {
            // Advance the normal idle poll without sleeping for fifteen seconds.
            setSystemTime(Date.now() + 16_000);
            run(() => sync.tick(file, active));
        }
        const saved = () => run(() => store.saved(file.id));
        const state = () => run(() => store.state(file.id));
        return {
            saved, state, disconnect: () => disconnect(), reconnect,
            async confirmInitial() {
                const { peers } = await state();
                const key = fileRecords(file.id, 'member-checkpoint', peers[0].scope!, owner.key, node.key).key();
                tick();
                await until(self.name + ' initial node checkpoint', () => !!storage.get(key));
            },
            receipt: (version: string) => vaults.memberStatus(node.key, grant.id, version),
            uploads: () => uploads,
            get: (key: string) => fields(file.db).get(key),
            edit: (key: string, value: string) => run(async () => {
                fields(file.db).set(key, value);
                const bytes = await file.db.save();
                storage.seed(file.id, bytes);
                file.editSeq++;
                await reopen();
                return bytes;
            }),
            async publish() {
                const bytes = await saved(), next = await hash(bytes);
                tick();
                await until(self.name + ' published checkpoint', async () => {
                    if (vaults.memberStatus(node.key, grant.id, next) !== 'stored') return false;
                    const latest = vaults.offers()[0];
                    const operation = await run(() => openMemberSync(model, file, { ...latest, grant: currentGrant() }, current));
                    return operation.base.head === next;
                });
                return bytes;
            },
            async loseRaceTo(competingSave: () => Promise<ArrayBuffer>) {
                // Let the other client publish after this one has signed its
                // edit but before Headless processes its member-put.
                const next = await hash(await saved());
                beforePut = async () => { await competingSave(); };
                tick();
                await until(self.name + ' losing receipt', () =>
                    vaults.memberStatus(node.key, grant.id, next) === 'stored');
                beforePut = undefined;
            },
            async receive(review = false) {
                // A receipt may arrive while the sender is still verifying the
                // post-write tip. Keep driving the runtime until it is idle.
                const timer = setInterval(tick, 100);
                try {
                    tick();
                    await until(self.name + ' vault change', () => changes.length > 0);
                } finally { clearInterval(timer); }
                expect(changes.splice(0)).toEqual([{ peer: sender.key, review }]);
            },
            resolve: () => run(async () => {
                const [peer] = (await state()).peers;
                const host = vaultHost(model, file, peer, current, true);
                const snapshot = await host.read();
                const plan = await reviewPlan(model, file, peer, snapshot, current, ['local']);
                expect(plan.conflicts.map(c => c.field)).toEqual(['Title']);
                await host.install(snapshot, await plan.apply());
            })
        };
    }
    try {
        await service.admitted(roster, [manager, sender, a, b]);
        await publishOwner(initial);
        // No owner connection exists while the two members import and edit.
        const left = await connect(phone, phoneStorage, a, b);
        const right = await connect(tablet, tabletStorage, b, a);
        return { left, right, head, initial, publishOwner, check: () => checkStore(volume), [Symbol.dispose]: close };
    } catch (error) { close(); throw error; }
}

test('reconnecting members track a newer Headless backup without either owner online', async () => {
    using mesh = await fixture();
    const { left, right, initial } = mesh;
    await Promise.all([left.confirmInitial(), right.confirmInitial()]);
    left.disconnect();
    right.disconnect();
    const revision = await Kdbx.load(initial.slice(0), new Credentials(null));
    fields(revision).set('Title', 'Updated by owner');
    const backup = await revision.save();
    await mesh.publishOwner(backup);
    await left.edit('Notes', 'Edited offline');
    await Promise.all([left.reconnect(), right.reconnect()]);
    await right.receive();
    expect(await right.saved()).toEqual(backup);
    await left.receive();
    expect(left.get('Title')).toBe('Updated by owner');
    expect(left.get('Notes')).toBe('Edited offline');
    const merged = await left.publish();
    await right.receive();
    expect(await right.saved()).toEqual(merged);
    expect(right.receipt(await hash(merged))).toBe('stored');
    expect((await right.state()).peers[0].confirmed).toBeUndefined();
}, 15_000);

test('offline owner: members exchange real KDBX edits and merge independent changes via Headless', async () => {
    using mesh = await fixture();
    const { left, right, head } = mesh;
    const first = await left.edit('Title', 'From phone');
    await left.publish();
    await right.receive();
    expect(await right.saved()).toEqual(first);
    expect(right.get('Title')).toBe('From phone');

    await left.edit('Notes', 'Phone notes');
    await right.edit('Title', 'Tablet title');
    await left.publish();
    await right.receive();
    expect(right.get('Notes')).toBe('Phone notes');
    expect(right.get('Title')).toBe('Tablet title');
    const merged = await right.publish();
    await left.receive();
    expect(await left.saved()).toEqual(merged);
    expect(left.get('Title')).toBe('Tablet title');
    expect(left.get('Notes')).toBe('Phone notes');
    for (const client of [left, right]) {
        const { peers } = await client.state();
        expect(peers).toHaveLength(1);
        expect(peers[0].head).toBe(head);
        expect(peers[0].confirmed).toBeUndefined();
        expect(peers[0].pending).toBeUndefined();
    }
}, 15_000);

test('offline owner: conflicting edits require review, then propagate the chosen value via Headless', async () => {
    using mesh = await fixture();
    const { left, right } = mesh;
    const common = await left.edit('Title', 'Common');
    await left.publish();
    await right.receive();
    const theirs = await left.edit('Title', 'Phone');
    const mine = await right.edit('Title', 'Tablet');
    await left.publish();
    await right.receive(true);
    expect(await right.saved()).toEqual(mine);
    const [peer] = (await right.state()).peers;
    expect(peer.pending).toEqual(theirs);
    expect(peer.conflictBase).toBe(await hash(common));
    await right.resolve();
    expect(right.get('Title')).toBe('Tablet');
    expect((await right.state()).peers[0].pending).toBeUndefined();
    const resolved = await right.publish();
    await left.receive();
    expect(await left.saved()).toEqual(resolved);
    expect(left.get('Title')).toBe('Tablet');
}, 15_000);

test('a racing member retains its own edit, merges the winning tip and republishes both changes', async () => {
    using mesh = await fixture();
    const { left, right, initial } = mesh;
    const winner = await left.edit('Title', 'Phone');
    const branch = await right.edit('Notes', 'Tablet');
    await right.loseRaceTo(left.publish);
    expect(await right.saved()).toEqual(branch);
    await right.receive();
    expect(right.get('Title')).toBe('Phone');
    expect(right.get('Notes')).toBe('Tablet');
    const merged = await right.publish();
    await left.receive();
    expect(await left.saved()).toEqual(merged);
    expect(left.uploads()).toBe(1);
    expect(right.uploads()).toBe(2);
    expect(await mesh.check()).toEqual({
        revisions: 4, bytes: initial.byteLength + winner.byteLength + branch.byteLength + merged.byteLength
    });
}, 15_000);
