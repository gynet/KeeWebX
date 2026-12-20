import { afterAll, expect, mock, test } from 'bun:test';
import { IoBrowserCache } from 'storage/io-browser-cache';
import { Logger } from 'util/logger';
import { nonce } from '@keewebx/crypto';
import { joinDeviceNetwork, readDeviceNetwork } from '@keewebx/mesh';
import type { Device, Removal, VaultState } from '../store';
import { deviceNames, memberAlias, type MemberLabel } from '../member-state';
import { watchReport } from '../revisions/report-changes';
import { requestReader } from '../revisions/transaction';
import { vaultStateKey } from '../records';

const peer = { key: 'one', secret: 'original', name: 'Phone' };
const current = () => true;
const io = new IoBrowserCache({ cacheName: 'files', logger: new Logger('test', undefined, Logger.Level.Off) });
mock.module('storage', () => ({ Storage: { cache: { io } } }));
const { addDevice, devices, pairedDevice, saveDeviceLabel, saveProposedName, withdraw, beginLeave, finishLeave,
    clearRemoval, deviceDirectory, grantSecret, inbox, isCurrentRemoval, removeDevice, receivedCopyStopped, state, stopGrants, storeRoster,
    storedRoster, withdrawals } = await import('../store');
const { enablePeer, prepareImport, seedBase, trackImportedPeer } = await import('../enrollment');

// Only prefix ranges are used for scanning grant records and clearing queues.
const originalRange = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange');
Object.defineProperty(globalThis, 'IDBKeyRange', { configurable: true, value: {
    bound(lower: string[], upper: unknown[], lowerOpen: boolean, upperOpen: boolean) {
        expect([upper, lowerOpen, upperOpen]).toEqual([[...lower, []], false, true]);
        return { lower };
    }
} });
afterAll(() => {
    if (originalRange) Object.defineProperty(globalThis, 'IDBKeyRange', originalRange);
    else Reflect.deleteProperty(globalThis, 'IDBKeyRange');
});

// Model the cloned read and the separate commit step of the device-list
// transaction, including the possibility that a successful put rolls back.
function profile(...initial: Device[]) {
    const devicesId = JSON.stringify(['device-sync-devices', 1]);
    let data = new Map<string, unknown>([[devicesId, structuredClone(initial)]]);
    let writes = 0;
    let rollback = false;
    const db = {
        vaults: new Map<string, VaultState>(),
        deleted: [] as string[][],
        join(role: 'owner' | 'member', ownerKey: string) {
            const network = joinDeviceNetwork(readDeviceNetwork(undefined), nonce(), ownerKey, role);
            data.set(JSON.stringify(['device-sync-membership', 1]), network);
            return network;
        },
        notices: () => [...data].filter(([key]) => JSON.parse(key)[0] === 'device-sync-removal')
            .map(([, row]) => structuredClone(row) as Removal),
        writes: () => writes,
        failCommit: () => { rollback = true; }
    };
    io.db = {
        name: 'test-' + nonce(),
        transaction(_name: string, mode: string) {
            const staged = structuredClone(data);
            let aborted = false;
            const vaults = structuredClone(db.vaults);
            const deleted: string[][] = [];
            const steps: (() => void)[] = [];
            const events = new EventTarget();
            const tx = {
                oncomplete() {}, onabort() {},
                db: io.db,
                addEventListener: events.addEventListener.bind(events),
                abort() { aborted = true; this.onabort(); },
                objectStore: () => ({
                    transaction: tx,
                    get(key: IDBValidKey) {
                        const request = { result: structuredClone(staged.get(JSON.stringify(key))), onsuccess() {} };
                        steps.push(() => request.onsuccess());
                        return request;
                    },
                    put(next: unknown, key: IDBValidKey) {
                        const encoded = JSON.stringify(key);
                        if (encoded === devicesId) writes++;
                        staged.set(encoded, structuredClone(next));
                    },
                    delete(range: IDBKeyRange | IDBValidKey[]) {
                        if (Array.isArray(range)) return staged.delete(JSON.stringify(range));
                        const prefix = range.lower as string[];
                        deleted.push(prefix);
                        for (const key of staged.keys()) {
                            const path = JSON.parse(key);
                            if (prefix.every((part, index) => part === path[index])) staged.delete(key);
                        }
                    },
                    openCursor(range: IDBKeyRange) {
                        expect(range.lower).toEqual(['device-sync']);
                        const keys = vaults.keys();
                        const cursor = {
                            onsuccess() {},
                            get result() {
                                const id = keys.next().value;
                                if (!id) return null;
                                return {
                                    key: ['device-sync', id],
                                    value: structuredClone(vaults.get(id)),
                                    update: (value: VaultState) => vaults.set(id, structuredClone(value)),
                                    delete: () => vaults.delete(id),
                                    continue: () => steps.push(() => cursor.onsuccess())
                                };
                            }
                        };
                        steps.push(() => cursor.onsuccess());
                        return cursor;
                    }
                })
            };
            queueMicrotask(() => {
                while (steps.length && !aborted) steps.shift()!();
                if (aborted) return;
                if (rollback && mode === 'readwrite') { rollback = false; tx.abort(); return; }
                data = staged;
                db.vaults = vaults;
                db.deleted.push(...deleted);
                events.dispatchEvent(new Event('complete'));
                tx.oncomplete();
            });
            return tx;
        }
    } as unknown as IDBDatabase;
    return db;
}

test('a damaged device record fails the read without returning an empty list or replacing the record', async () => {
    const db = profile(null as unknown as Device);
    await expect(devices()).rejects.toThrow('invalid device list');
    await expect(pairedDevice(peer.key)).rejects.toThrow('invalid device list');
    expect(db.writes()).toBe(0);
});

const replacement = { ...peer, secret: 'new', ...deviceNames('', 'New phone') };
const tablet = { key: 'two', secret: 'tablet', name: 'Tablet' };

test('ambiguous records for one key never authorize a replacement', async () => {
    const db = profile(peer, { ...peer, secret: 'different' });
    await expect(pairedDevice(peer.key)).rejects.toThrow('invalid device list');
    await expect(addDevice(replacement, current, peer)).rejects.toThrow('invalid device list');
    expect(db.writes()).toBe(0);
});

test('a new pairing cannot silently replace a device or reuse consent for a different one', async () => {
    const db = profile(tablet);
    expect(await pairedDevice(peer.key)).toBeUndefined();
    expect(await addDevice(peer, current)).toEqual(peer);
    expect(await pairedDevice(peer.key)).toEqual(peer);
    await expect(addDevice(replacement, current)).rejects.toThrow('invalid pairing');
    await expect(addDevice(replacement, current, { ...peer, key: tablet.key })).rejects.toThrow('stale pairing');
    await expect(addDevice(peer, current, peer)).rejects.toThrow('stale pairing');
    await expect(addDevice(replacement, () => false, peer)).rejects.toThrow('stale pairing');
    expect(db.writes()).toBe(1);
    expect(await devices()).toEqual([tablet, peer]);
});

test('re-pairing keeps the latest alias and revokes only this device across every vault', async () => {
    const db = profile(peer, tablet);
    const previous = await pairedDevice(peer.key);
    await saveDeviceLabel(peer, { name: 'Personal' }, current);
    const copy = { key: tablet.key, id: 'other' };
    const storage = { key: tablet.key, scope: 'v', grantId: 'other' };
    const bytes = new Uint8Array([1, 2]).buffer;
    db.vaults.set('shared', {
        peers: [peer, tablet],
        copyGrants: [{ key: peer.key, id: 'one', sync: true }, copy],
        storageGrants: [{ key: peer.key, scope: 'v', grantId: 'old' }, storage],
        previous: bytes
    });
    db.vaults.set('legacy', { peers: [{ ...peer, scope: 'old', grantId: 'sync' }] });
    db.vaults.set('unrelated', { peers: [tablet] });
    const saved = await addDevice(replacement, current, previous);
    expect(saved).toEqual({ ...replacement, name: 'Personal', alias: 'Personal' });
    expect(await devices()).toEqual([saved, tablet]);
    expect(db.vaults).toEqual(new Map([
        ['shared', { peers: [tablet], copyGrants: [copy], storageGrants: [storage], previous: bytes }],
        ['unrelated', { peers: [tablet] }]
    ]));
    expect(db.deleted).toEqual([
        ['device-sync-removal', peer.key],
        ['file-data', 'shared', 'revisions', 'v', 'queue', peer.key],
        ['file-data', 'shared', 'revisions', 'v', 'stored', peer.key],
        ['file-data', 'legacy', 'revisions', 'old', 'queue', peer.key]
    ]);
});

test('a replacement cannot undo a newer pairing or resurrect a device removed in another tab', async () => {
    const db = profile(peer);
    const active = await addDevice(replacement, current, peer);
    expect(memberAlias(active)).toBe('Phone');
    const later = { ...replacement, secret: 'late' };
    await expect(addDevice(later, current, peer)).rejects.toThrow('stale pairing');
    await expect(withdraw(peer, '', current)).rejects.toThrow('stale pairing');
    expect(await devices()).toEqual([active]);
    await withdraw(active, '', current);
    await expect(addDevice(later, current, active)).rejects.toThrow('stale pairing');
    expect(await devices()).toEqual([]);
    expect(db.writes()).toBe(2);
});

test('a lock during grant cleanup or a commit failure rolls back both the pairing and its grants', async () => {
    const db = profile(peer);
    const original = { peers: [peer], storageGrants: [{ key: peer.key, scope: 'v', grantId: 'old' }] };
    db.vaults.set('first', original);
    db.vaults.set('second', original);
    let checks = 0;
    await expect(addDevice(replacement, () => ++checks < 3, peer)).rejects.toThrow('stale pairing');
    db.failCommit();
    await expect(addDevice(replacement, current, peer)).rejects.toThrow();
    expect(await devices()).toEqual([peer]);
    expect(db.vaults).toEqual(new Map([['first', original], ['second', original]]));
    expect(db.deleted).toEqual([]);
});

test('withdrawing a storage scope still preserves the pairing and unrelated vault grants', async () => {
    const db = profile(peer);
    const old = { key: peer.key, scope: 'v', grantId: 'revoked' };
    const keep = { key: peer.key, scope: 'other', grantId: 'kept' };
    db.vaults.set('first', { peers: [], storageGrants: [old, keep] });
    db.vaults.set('second', { peers: [], storageGrants: [keep] });
    expect(await withdraw(peer, old.scope, current)).toBe('first');
    expect(await devices()).toEqual([peer]);
    expect(db.vaults.get('first')?.storageGrants).toEqual([keep]);
    expect(db.vaults.get('second')?.storageGrants).toEqual([keep]);
    expect(db.deleted).toEqual([
        ['file-data', 'first', 'revisions', old.scope, 'queue', peer.key],
        ['file-data', 'first', 'revisions', old.scope, 'stored', peer.key]
    ]);
});

test('a vault withdrawal refreshes observers exactly once after commit, never on rollback', async () => {
    const db = profile(peer);
    const scope = nonce();
    db.vaults.set('received', { peers: [{ ...peer, scope, secret: await grantSecret(scope, peer.secret) }] });
    const changed = mock(() => {});
    const browser = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const document = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.assign(globalThis, { window: new EventTarget(), document: new EventTarget() });
    const stop = watchReport(io.db!, 'received', changed);
    try {
        db.failCommit();
        await expect(withdraw(peer, scope, current)).rejects.toThrow();
        expect(changed).not.toHaveBeenCalled();
        expect(await withdraw(peer, scope, current)).toBe('received');
        expect(await withdraw(peer, scope, current)).toBeUndefined();
        expect(changed).toHaveBeenCalledTimes(1);
    } finally {
        stop();
        if (browser) Object.defineProperty(globalThis, 'window', browser);
        else Reflect.deleteProperty(globalThis, 'window');
        if (document) Object.defineProperty(globalThis, 'document', document);
        else Reflect.deleteProperty(globalThis, 'document');
    }
});

test('legacy aliases survive remote renames and clearing reveals the most recent proposal', async () => {
    const other = { ...peer, key: 'two', name: 'Tablet' };
    const db = profile(peer, other);
    expect(await saveProposedName(peer, 'Phone', current)).toBe(true);
    expect(await saveProposedName(peer, '  Work phone  ', current)).toBe(true);
    expect(await saveProposedName(peer, 'Work phone', current)).toBe(false);
    expect(await devices()).toEqual([{ ...peer, alias: 'Phone', proposedName: 'Work phone' }, other]);
    await saveDeviceLabel(peer, { name: '' }, current);
    await saveDeviceLabel(peer, { name: '' }, current);
    expect(await devices()).toEqual([{ ...peer, name: 'Work phone', proposedName: 'Work phone' }, other]);
    expect(db.writes()).toBe(3);
});

test('alias changes use the committed record and can pin the same text as the peer proposal', async () => {
    const paired = { ...peer, ...deviceNames('', 'Phone') };
    const db = profile(paired);
    await saveDeviceLabel(paired, { name: 'Phone' }, current);
    await saveDeviceLabel(paired, { name: '  Phone  ' }, current);
    expect(await saveProposedName(paired, 'Studio', current)).toBe(true);
    const [saved] = await devices();
    expect(saved.name).toBe('Phone');
    expect(memberAlias(saved)).toBe('Phone');
    await saveDeviceLabel(paired, { name: '' }, current);
    expect(await saveProposedName(paired, 'Tablet', current)).toBe(true);
    await saveDeviceLabel(paired, { kind: 'mobile' }, current);
    await saveDeviceLabel(paired, { kind: 'mobile' }, current);
    expect(await devices()).toEqual([{ ...peer, name: 'Tablet', proposedName: 'Tablet', kind: 'mobile' }]);
    expect(db.writes()).toBe(5);
});

test('the committed role is immutable for both legacy and network Headless pairings', async () => {
    for (const networkId of [undefined, nonce()]) {
        const node: Device = { ...peer, kind: 'headless', networkId };
        const browser: Device = { ...tablet, kind: 'mobile', networkId };
        const db = profile(node, browser);
        const outdated: Device = { ...node, kind: 'desktop' };
        await expect(saveDeviceLabel(outdated, { kind: 'mobile' }, current)).rejects.toThrow('fixed peer role');
        await expect(saveDeviceLabel(node, { kind: undefined }, current)).rejects.toThrow('fixed peer role');
        const forged = { kind: 'headless' } as unknown as MemberLabel;
        await expect(saveDeviceLabel(browser, forged, current)).rejects.toThrow('fixed peer role');
        expect(db.writes()).toBe(0);
        expect(await devices()).toEqual([node, browser]);

        await saveDeviceLabel(node, { name: 'Mini' }, current);
        await saveDeviceLabel(browser, { kind: 'desktop' }, current);
        expect(await devices()).toEqual([{ ...node, name: 'Mini', alias: 'Mini' }, { ...browser, kind: 'desktop' }]);
        await saveDeviceLabel(browser, { kind: undefined }, current);
        expect((await pairedDevice(browser.key))?.kind).toBeUndefined();
    }
});

test('late proposals, stale callers and invalid names cannot change a pairing', async () => {
    const db = profile(peer);
    expect(await saveProposedName({ ...peer, secret: 'changed' }, 'New name', current)).toBe(false);
    expect(await saveProposedName({ ...peer, key: 'missing' }, 'New name', current)).toBe(false);
    expect(await saveProposedName(peer, 'New name', () => false)).toBe(false);
    await expect(saveProposedName(peer, 'Bad\u202ename', current)).rejects.toThrow();
    await expect(saveDeviceLabel(peer, { name: 'New name' }, () => false)).rejects.toThrow('stale pairing');
    expect(db.writes()).toBe(0);
    expect(await devices()).toEqual([peer]);
});

test('a rolled-back proposal never reports a committed change', async () => {
    const db = profile(peer);
    db.failCommit();
    await expect(saveProposedName(peer, 'New name', current)).rejects.toThrow();
    expect(await devices()).toEqual([peer]);
});

const owner = { key: '04' + 'a'.repeat(128), secret: nonce(), name: 'Owner' };
const member = { key: '04' + 'b'.repeat(128), secret: nonce(), name: 'Member' };
const otherMember = { key: '04' + 'c'.repeat(128), secret: nonce(), name: 'Other' };
const cleaned = () => {};

function snapshot(networkId: string, version: number) {
    return {
        roster: { networkId, version, ownerKey: owner.key, signature: nonce(), members: [] },
        tickets: []
    };
}

test('only the stored owner role permits removing a member, even for a peer without network metadata', async () => {
    const db = profile(owner, otherMember);
    const network = db.join('member', owner.key);
    await expect(removeDevice(otherMember, current)).rejects.toThrow('owner required');
    await expect(removeDevice(owner, current)).rejects.toThrow('owner required');
    await expect(withdraw({ ...otherMember, ownerKey: otherMember.key }, '', current)).rejects.toThrow('owner required');
    expect(await deviceDirectory()).toEqual({ network, devices: [owner, otherMember] });
    expect(db.notices()).toEqual([]);
});

test('missing membership cannot turn a modern directory into a legacy pairing', async () => {
    const db = profile({ ...owner, ownerKey: owner.key, networkId: nonce() }, member);
    await expect(deviceDirectory()).rejects.toThrow('missing membership');
    await expect(removeDevice(member, current)).rejects.toThrow('missing membership');
    await expect(addDevice(otherMember, current)).rejects.toThrow('stale pairing');
    expect(db.writes()).toBe(0);
    expect(db.notices()).toEqual([]);
});

test('an existing legacy Headless pairing keeps its original secret, grants and presence updates', async () => {
    const headless = { ...peer, kind: 'headless' as const, lastSeen: 50 };
    const db = profile(headless);
    const grants = { peers: [peer], copyGrants: [{ key: peer.key, id: nonce(), sync: true as const }] };
    db.vaults.set('local', grants);
    const directory = await deviceDirectory();
    expect(directory.network.role).toBe('legacy');
    expect(directory.devices).toEqual([headless]);
    expect(await saveProposedName(headless, 'Mac mini', current)).toBe(true);
    expect((await devices())[0]).toMatchObject({ ...headless, proposedName: 'Mac mini' });
    expect(db.vaults.get('local')).toEqual(grants);
    expect(db.notices()).toEqual([]);
});

test('the owner commits a higher revision and one durable notice for an offline peer', async () => {
    const db = profile(member, otherMember);
    const network = db.join('owner', owner.key);
    await removeDevice(member, current);
    const [notice] = db.notices();
    expect(notice).toMatchObject({ key: member.key, scope: '', address: await inbox(member, member.key) });
    expect(await deviceDirectory()).toEqual({ network: { ...network, revision: network.revision + 1 }, devices: [otherMember] });
    await expect(removeDevice(member, current)).rejects.toThrow('stale pairing');
    await clearRemoval({ ...notice, token: nonce() });
    expect(db.notices()).toEqual([notice]);
    await clearRemoval(notice);
    expect(db.notices()).toEqual([]);
    await withdraw(otherMember, '', current);
    expect(await deviceDirectory()).toEqual({ network: { ...network, revision: network.revision + 2 }, devices: [] });
    expect(db.notices()).toEqual([]);
});

for (const via of ['owner notice', 'signed roster']) {
    test(via + ' suspends the removed member without discarding pending changes or echoing an exit', async () => {
        const db = profile(owner, otherMember);
        const network = db.join('member', owner.key);
        const directory = await deviceDirectory();
        const branch = new Uint8Array([1, 2, 3]).buffer;
        const copies = { peers: [{ ...owner, pending: branch, pendingHead: nonce(), base: branch }], previous: branch };
        db.vaults.set('received', copies);
        if (via === 'owner notice') {
            await withdraw(owner, '', current);
        } else {
            expect(await storeRoster(directory, undefined, snapshot(network.networkId!, 5), current,
                { devices: [], removed: true })).toBe(true);
        }
        const reloaded = await deviceDirectory();
        expect(reloaded.network.phase).toBe('leaving');
        expect(reloaded.devices).toEqual([]);
        expect(db.vaults.get('received')).toEqual(copies);
        await expect(withdraw(owner, '', current)).rejects.toThrow('stale pairing');
        await expect(addDevice(owner, current)).rejects.toThrow('stale pairing');
        await expect(storeRoster(directory, undefined, snapshot(network.networkId!, 6), current,
            { devices: [owner], removed: false })).rejects.toThrow('membership changed');
        const pending = await beginLeave(reloaded, current);
        await expect(finishLeave(pending, current, () => { throw Error('needs backup'); })).rejects.toThrow('needs backup');
        expect(db.vaults.get('received')).toEqual(copies);
        expect(db.notices()).toEqual([]);
        await finishLeave(pending, current, cleaned);
        expect(db.notices()).toEqual([]);
        expect((await deviceDirectory()).network.phase).toBe('detached');
        expect(await storedRoster()).toBeUndefined();
        await expect(addDevice(owner, current)).rejects.toThrow('stale pairing');
    });
}

test('a member leaving voluntarily notifies only the owner and can retry a failed final commit', async () => {
    const db = profile(owner, otherMember);
    db.join('member', owner.key);
    const pending = await beginLeave(await deviceDirectory(), current);
    db.failCommit();
    await expect(finishLeave(pending, current, cleaned)).rejects.toThrow();
    expect(db.notices()).toEqual([]);
    const restored = await deviceDirectory();
    expect(restored.network).toEqual(pending);
    await finishLeave(await beginLeave(restored, current), current, cleaned);
    expect(db.notices().map(row => row.key)).toEqual([owner.key]);
    await expect(finishLeave(pending, current, cleaned)).rejects.toThrow('membership changed');
    expect(db.notices()).toHaveLength(1);
});

for (const role of ['owner', 'legacy']) {
    test(role + ' departure notifies all direct pairings once and rejects a stale directory', async () => {
        const db = profile(member, otherMember);
        if (role === 'owner') db.join('owner', owner.key);
        const directory = await deviceDirectory();
        expect(directory.network.role).toBe(role);
        await expect(beginLeave({ ...directory, devices: [member] }, current)).rejects.toThrow('members changed');
        const pending = await beginLeave(directory, current);
        await finishLeave(pending, current, cleaned);
        expect(db.notices().map(row => row.key)).toEqual([member.key, otherMember.key]);
        expect((await deviceDirectory()).network.phase).toBe('detached');
        await expect(beginLeave(directory, current)).rejects.toThrow('membership changed');
        expect(db.notices()).toHaveLength(2);
    });
}

test('a late roster cannot revive a removed sibling, evict the local member or replace the owner', async () => {
    const db = profile(owner, otherMember);
    const network = db.join('member', owner.key);
    const issued = snapshot(network.networkId!, 5);
    const previous = await deviceDirectory();
    expect(await storeRoster(previous, undefined, issued, current, { devices: [owner], removed: false })).toBe(true);
    const updated = await deviceDirectory();
    const stale = snapshot(network.networkId!, 4);
    expect(await storeRoster(updated, issued, stale, current, { devices: [owner, otherMember], removed: false })).toBe(false);
    expect(await storeRoster(updated, issued, stale, current, { devices: [], removed: true })).toBe(false);
    await expect(storeRoster(updated, issued, snapshot(network.networkId!, 6), current, {
        devices: [{ ...owner, secret: nonce() }], removed: false
    })).rejects.toThrow('missing owner');
    expect(await deviceDirectory()).toEqual({ network, devices: [owner] });
    expect(await storedRoster()).toEqual(issued);
});

async function grantWrite(edit: (store: IDBObjectStore, read: ReturnType<typeof requestReader>) => void) {
    await new Promise<void>((resolve, reject) => {
        const tx = io.db!.transaction('files', 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error || Error('grant write aborted'));
        edit(tx.objectStore('files'), requestReader(() => {}, error => { reject(error); tx.abort(); }));
    });
}

test('delivery reads the committed token after re-enrollment, replacement and late acknowledgements', async () => {
    const db = profile(peer);
    const grant = { ...peer, scope: nonce() };
    const record: VaultState = { peers: [{ ...grant }] };
    const stop = () => grantWrite(store => stopGrants(store, 'file', record, grant.scope));
    await stop();
    const [old] = db.notices();
    expect(await isCurrentRemoval(old)).toBe(true);
    await grantWrite(store => enablePeer(record, store, grant));
    expect(await isCurrentRemoval(old)).toBe(false);
    await stop();
    const [next] = db.notices();
    expect(await isCurrentRemoval(old)).toBe(false);
    await clearRemoval(old);
    expect(await isCurrentRemoval(next)).toBe(true);
    await clearRemoval(next);
    expect(await isCurrentRemoval(next)).toBe(false);
});

test('a withdrawal before first unlock preserves the copy but disables only its stale grant', async () => {
    const db = profile(peer, tablet);
    const scope = nonce(), id = nonce(), bytes = new Uint8Array([1, 2, 3]).buffer;
    const grant = { ...peer, scope, secret: await grantSecret(scope, peer.secret) };
    const first = await prepareImport(peer, id);
    const install = async (source: typeof first, file: string) => {
        const record: VaultState = { peers: [] };
        await grantWrite((store, read) => {
            const imported = enablePeer(record, store, grant);
            seedBase(imported, bytes, 'original');
            trackImportedPeer(store, read, file, record, imported, source);
            store.put(record, vaultStateKey(file));
        });
        return (await state(file)).peers[0];
    };
    await withdraw(tablet, scope, current);
    await withdraw(peer, nonce(), current);
    db.failCommit();
    await expect(withdraw(peer, scope, current)).rejects.toThrow();
    expect((await install(first, 'unaffected')).paused).toBeUndefined();
    expect(await withdraw(peer, scope, current)).toBeUndefined();
    const stopped = await install(first, 'delayed');
    expect(stopped).toMatchObject({ paused: true, removed: true, head: 'original', base: bytes });
    expect(stopped.confirmed).toBeUndefined();
    expect(await receivedCopyStopped('delayed', first)).toBe(true);
    expect(await receivedCopyStopped('unaffected', first)).toBe(false);
    expect(await receivedCopyStopped('delayed', { ...first, id: nonce() })).toBe(false);
    expect(await devices()).toEqual([peer, tablet]);
    const fresh = await prepareImport(peer, id);
    expect(fresh).toEqual(first);
    expect((await install(fresh, 'fresh')).paused).toBeUndefined();
    expect((await withdrawals(peer.key)).has(scope)).toBe(true);
    await withdraw(peer, '', current);
    expect((await withdrawals(peer.key)).size).toBe(0);
});
