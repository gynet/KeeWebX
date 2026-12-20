import { afterAll, expect, mock, test } from 'bun:test';
import { IoBrowserCache } from 'storage/io-browser-cache';
import { Logger } from 'util/logger';
import type { Device, VaultState } from '../store';
import { deviceNames, memberAlias } from '../member-state';

const peer = { key: 'one', secret: 'original', name: 'Phone' };
const current = () => true;
const io = new IoBrowserCache({ cacheName: 'files', logger: new Logger('test', undefined, Logger.Level.Off) });
mock.module('storage', () => ({ Storage: { cache: { io } } }));
const { addDevice, devices, pairedDevice, saveDeviceLabel, saveProposedName, withdraw } = await import('../store');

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
    let list = structuredClone(initial);
    let writes = 0;
    let rollback = false;
    const db = {
        vaults: new Map<string, VaultState>(),
        deleted: [] as string[][],
        writes: () => writes,
        failCommit: () => { rollback = true; }
    };
    io.db = {
        transaction() {
            let update: Device[] | undefined;
            let aborted = false;
            const vaults = structuredClone(db.vaults);
            const deleted: string[][] = [];
            const steps: (() => void)[] = [];
            const request = { result: structuredClone(list), onsuccess() {} };
            const tx = {
                oncomplete() {}, onabort() {},
                abort() { aborted = true; this.onabort(); },
                objectStore: () => ({
                    get: () => request,
                    put(next: Device[]) { writes++; update = structuredClone(next); },
                    delete(range: IDBKeyRange) { deleted.push(range.lower as string[]); },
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
                request.onsuccess();
                while (steps.length && !aborted) steps.shift()!();
                if (aborted) return;
                if (rollback && update) { tx.abort(); return; }
                if (update) list = update;
                db.vaults = vaults;
                db.deleted.push(...deleted);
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
