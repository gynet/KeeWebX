import { beforeEach, expect, mock, test } from 'bun:test';
import { hash, nonce } from '@keewebx/crypto';
import { ownerTag } from '@keewebx/sync/catalog';
import { FileInfoCollection as infos } from 'collections/file-info-collection';
import type { AppModel } from 'models/app-model';
import type { VaultState } from '../store';

const owner = { key: nonce(), secret: nonce(), name: 'Owner' };
const paired = [{ ...owner, name: 'Phone' }];
const offer = nonce();
const source = { id: offer, owner: await ownerTag(owner, offer) };
const received = { id: 'copy', name: 'Received', openDate: new Date(100), shareSource: source };
const own = { id: 'local', name: 'Own', openDate: new Date(10) };
const remote = { ...received, id: 'remote', storage: 'webdav', path: '/Cloud' };
const rows = [own, received, remote];
const files = new Map<string, { active: boolean; dirty?: boolean }>();
const settings = { canRemoveLatest: true, canOpenStorage: true, canSaveTo: true, disableOfflineStorage: false };
const model = { fileInfos: infos, files, settings } as unknown as AppModel;
const storage = { fileInfo: '' };
const removed = new Map<string, number>();
const download = mock((_name: string, _bytes: ArrayBuffer) => {});
let bytes: ArrayBuffer | undefined;
let record: VaultState;
let beforeDelete: () => void;
let epoch = 0;
let draft = false;
let writes = 0;
let failList = false;

// Separate request success from commit. The real snapshot reader and
// removal guards run against the values present when each transaction opens.
function transaction() {
    const steps: (() => void)[] = [];
    let aborted = false;
    function request(value: unknown) {
        const result = { result: structuredClone(value), onsuccess() {} };
        steps.push(() => result.onsuccess());
        return result;
    }
    const tx = {
        oncomplete() {}, onabort() {},
        abort() { aborted = true; },
        objectStore: () => ({
            transaction: tx,
            get: (key: unknown) => request(Array.isArray(key) && key[0] === 'device-sync-devices' ? paired :
                key === received.id ? bytes : record),
            getKey: (key: unknown) => request(bytes && key),
            count: () => request(0), put() {}
        })
    };
    queueMicrotask(() => {
        while (steps.length && !aborted) steps.shift()!();
        if (aborted) tx.onabort();
        else tx.oncomplete();
    });
    return tx;
}

const db = { transaction };
const cache = {
    io: { db, beginTransaction: transaction, initDb(ready: () => void) { ready(); } },
    remove(id: string, _opts: unknown, finish: (error?: Error) => void, current: () => boolean,
        check: (store: unknown) => void) {
        if (!current()) return finish();
        beforeDelete();
        const tx = transaction();
        tx.onabort = () => finish(Error('rolled back'));
        tx.oncomplete = () => {
            writes++;
            bytes = undefined;
            removed.set(id, received.openDate.getTime());
            finish();
        };
        check(tx.objectStore());
    }
};
Object.assign(globalThis, {
    localStorage: storage,
    indexedDB: { cmp: (a: unknown, b: unknown) => a === b ? 0 : 1 },
    IDBKeyRange: { bound: () => ({}) }
});
mock.module('storage', () => ({ Storage: { cache } }));
mock.module('storage/removed-copies', () => ({
    removedCopyKey: (id: string) => ['removed-copy', id],
    readRemovedCopies: async () => removed,
    finishRemovedCopy: async (_io: unknown, id: string, opened: number, update: (mode: 'remove') => string) => {
        if (bytes || removed.get(id) !== opened) return 'changed';
        if (failList) return 'retry';
        return update('remove');
    }
}));
mock.module('app/extension-host/vault-sync', () => ({ vaultSync: undefined }));
mock.module('app/pending-drafts', () => ({ blocksVaultReplacement: () => draft }));
mock.module('comp/app/session-access', () => ({
    getSessionAccess: () => ({
        state: 'open', epoch, isCurrent: (id: number) => id === epoch,
        assertOpen: (id: number) => { if (epoch !== id) throw Error('expired session'); }
    })
}));
mock.module('../download', () => ({ download }));
const { inspectLeaveVaults, inspectWithdrawnVaults, assertNoReceivedVaults } = await import('../leave-vaults');
const { receivedVaultRemovals } = await import('app/vault-sync-host');

beforeEach(async () => {
    infos.length = 0;
    storage.fileInfo = JSON.stringify(rows);
    await infos.load();
    files.clear();
    removed.clear();
    writes = 0;
    failList = draft = false;
    settings.canRemoveLatest = settings.canSaveTo = true;
    beforeDelete = () => {};
    bytes = new Uint8Array([1, 3, 5]).buffer;
    record = { peers: [{ ...owner, head: await hash(bytes), confirmed: 50 }] };
    download.mockClear();
});

test('the host independently refuses to remove owned vaults and external copies', async () => {
    const cleanup = await receivedVaultRemovals(model);
    for (const id of [own.id, remote.id]) {
        const action = cleanup(id);
        if (action.pending) throw Error('unexpected cleanup retry');
        await expect(action.remove(() => {})).rejects.toThrow();
    }
    expect(writes).toBe(0);
    expect(infos.map(info => info.id)).toEqual(rows.map(row => row.id));
});

test('review affects only received local copies and backup downloads the exact saved file', async () => {
    const items = await inspectLeaveVaults(model);
    expect(items.map(item => item.name)).toEqual(['Received']);
    expect(items[0]).toMatchObject({ blocked: false, open: false, unknown: false, unsynced: false, conflicts: false });
    await items[0].backup();
    expect(download.mock.calls[0][0]).toMatch(/^Received-backup-\d+\.kdbx$/);
    expect(download.mock.calls[0][1]).toEqual(bytes);
    expect(writes).toBe(0);
    await items[0].remove();
    expect(writes).toBe(1);
    expect(infos.map(info => info.id)).toEqual(['local', 'remote']);
    expect(assertNoReceivedVaults(model)).toBeUndefined();
    await expect(items[0].remove()).rejects.toThrow();
    expect(writes).toBe(1);
});

test('stale owner receipts and missing owner receipts are distinct from saved versions', async () => {
    record.peers[0].head = nonce();
    expect((await inspectLeaveVaults(model))[0]).toMatchObject({ unsynced: true, unknown: false });
    record.peers[0].key = nonce();
    expect((await inspectLeaveVaults(model))[0].unknown).toBe(true);
    record.peers = [];
    expect((await inspectLeaveVaults(model))[0].unknown).toBe(true);
});

test('an open dirty vault, drafts and pending branches allow a saved backup but block removal', async () => {
    files.set('copy', { active: true, dirty: true });
    const [active] = await inspectLeaveVaults(model);
    expect(active).toMatchObject({ open: true, blocked: true, unsynced: true });
    await active.backup();
    files.clear();
    await expect(active.remove()).rejects.toThrow();
    draft = true;
    expect((await inspectLeaveVaults(model))[0]).toMatchObject({ blocked: true, unsynced: true });
    draft = false;
    record.peers[0].pendingHead = nonce();
    const [conflict] = await inspectLeaveVaults(model);
    expect(conflict).toMatchObject({ blocked: true, conflicts: true });
    await conflict.backup();
    await expect(conflict.remove()).rejects.toThrow();
    expect(writes).toBe(0);
});

test('missing bytes and malformed receipts keep a blocked row and never start deletion', async () => {
    record.peers = [null as never];
    expect((await inspectLeaveVaults(model))[0].blocked).toBe(true);
    bytes = undefined;
    const [missing] = await inspectLeaveVaults(model);
    expect(missing).toMatchObject({ blocked: true, unknown: true });
    await expect(missing.remove()).rejects.toThrow();
    expect(writes).toBe(0);
});

for (const [label, change] of [
    ['a new primary', () => { bytes = new Uint8Array([2, 3, 5]).buffer; }],
    ['a new conflict', () => { record.peers[0].pendingHead = nonce(); }],
    ['a reopened vault', () => { files.set('copy', { active: true }); }],
    ['a different owner', () => { infos.get('copy')!.shareSource = null; }],
    ['a replacement in another tab', () => { storage.fileInfo = JSON.stringify([{ ...received, name: 'Replacement' }]); }],
    ['an app lock', () => { epoch++; }],
    ['a policy change', () => { settings.canRemoveLatest = false; }]
] as const) {
    test(label + ' after review rolls back the entire removal transaction', async () => {
        const [item] = await inspectLeaveVaults(model);
        beforeDelete = change;
        await expect(item.remove()).rejects.toThrow('rolled back');
        expect(writes).toBe(0);
        expect(infos.get('copy')).toBeDefined();
    });
}

test('receipt or version changes before backup and removal require a new review', async () => {
    const [item] = await inspectLeaveVaults(model);
    bytes = new Uint8Array([1, 1, 1]).buffer;
    await expect(item.backup()).rejects.toThrow();
    await expect(item.remove()).rejects.toThrow();
    expect(download).not.toHaveBeenCalled();
    expect(writes).toBe(0);
});

test('an interrupted recent-list update resumes without deleting any bytes again', async () => {
    failList = true;
    const [initial] = await inspectLeaveVaults(model);
    await expect(initial.remove()).rejects.toThrow('recent list update pending');
    expect(writes).toBe(1);
    const [pending] = await inspectLeaveVaults(model);
    expect(pending).toMatchObject({ pending: true, blocked: false });
    failList = false;
    await pending.remove();
    expect(writes).toBe(1);
    assertNoReceivedVaults(model);
});

test('a newly received copy in another tab or an unreadable list blocks the final network change', async () => {
    expect(() => assertNoReceivedVaults(model)).toThrow();
    infos.length = 0;
    expect(() => assertNoReceivedVaults(model)).toThrow();
    await expect(inspectLeaveVaults(model)).rejects.toThrow();
    storage.fileInfo = '{';
    expect(() => assertNoReceivedVaults(model)).toThrow();
    await expect(inspectLeaveVaults(model)).rejects.toThrow();
    Reflect.deleteProperty(storage, 'fileInfo');
    expect(assertNoReceivedVaults(model)).toBeUndefined();
});

const withdrawn = (active = () => true) => inspectWithdrawnVaults(model, new Set(rows.map(row => row.id)), active);

test('only a confirmed owner withdrawal permits cleanup, regardless of the selected IDs', async () => {
    record.peers[0].paused = true;
    record.peers.push({ ...owner, key: nonce(), removed: true });
    expect(await withdrawn()).toEqual([]);
    record.peers = [];
    expect(await withdrawn()).toEqual([]);
    record.peers.push({ ...owner, removed: true, paused: true });
    expect(await inspectWithdrawnVaults(model, new Set([own.id, remote.id]), () => true)).toEqual([]);
    const list = await withdrawn();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: received.id, owner: 'Phone', blocked: false });
    await list[0].remove();
    expect(infos.map(info => info.id)).toEqual([own.id, remote.id]);
    expect(paired).toHaveLength(1);
    expect(writes).toBe(1);
});

async function conflict() {
    const pending = await Bun.file(new URL(import.meta.resolve('kdbxweb/resources/KDBX4.1.kdbx'))).arrayBuffer();
    Object.assign(record.peers[0], { removed: true, paused: true, pending, pendingHead: await hash(pending) });
    return pending;
}

test('a withdrawn conflict has distinct saved and incoming backups and requires its own cleanup', async () => {
    const incoming = await conflict();
    record.peers.push({ ...record.peers[0], key: nonce() }); // One download per distinct version.
    const [wholeNetwork] = await inspectLeaveVaults(model);
    expect(wholeNetwork.blocked).toBe(true);
    const [item] = await withdrawn();
    expect(item).toMatchObject({ blocked: false, conflicts: true, incomplete: false });
    expect(item.incoming).toHaveLength(1);
    await item.backup();
    await item.incoming[0]();
    expect(download.mock.calls[0][1]).toEqual(bytes);
    expect(download.mock.calls[1][0]).toMatch(/^Received-incoming-[0-9a-f]{12}\.kdbx$/);
    expect(download.mock.calls[1][1]).toEqual(incoming);
    expect(writes).toBe(0);
    await item.remove();
    expect(writes).toBe(1);
    expect(infos.map(info => info.id)).toEqual([own.id, remote.id]);
});

test('a damaged incoming copy keeps cleanup blocked even if its stored digest matches', async () => {
    const incoming = await conflict();
    const peer = record.peers[0];
    for (const invalid of [undefined, new ArrayBuffer(256), incoming.slice(0, -1), incoming.slice(0, -36)]) {
        peer.pending = invalid;
        peer.pendingHead = invalid ? await hash(invalid) : nonce();
        const [item] = await withdrawn();
        expect(item).toMatchObject({ conflicts: true, blocked: true, incomplete: true, incoming: [] });
        await item.backup();
        await expect(item.remove()).rejects.toThrow();
    }
    peer.pending = incoming;
    for (const head of [undefined, nonce()]) {
        peer.pendingHead = head;
        const [item] = await withdrawn();
        expect(item).toMatchObject({ blocked: true, incomplete: true, incoming: [] });
    }
    expect(writes).toBe(0);
});

test('a re-grant or replacement of incoming bytes during deletion aborts the entire transaction', async () => {
    const incoming = await conflict();
    const [item] = await withdrawn();
    beforeDelete = () => { record.peers[0].removed = false; };
    await expect(item.remove()).rejects.toThrow('rolled back');
    expect(await withdrawn()).toEqual([]);
    record.peers[0].removed = true;
    beforeDelete = () => { record.peers[0].pending = incoming.slice(0, -1); };
    await expect(item.remove()).rejects.toThrow('rolled back');
    await expect(item.incoming[0]()).rejects.toThrow();
    await expect(item.remove()).rejects.toThrow('incoming copy changed');
    expect(writes).toBe(0);
    expect(download).not.toHaveBeenCalled();
});

test('closing the review or reopening a withdrawn vault invalidates outstanding cleanup', async () => {
    record.peers[0].removed = true;
    let current = true;
    const [item] = await withdrawn(() => current);
    current = false;
    await expect(item.backup()).rejects.toThrow('withdrawal changed');
    await expect(item.remove()).rejects.toThrow('withdrawal changed');
    files.set(received.id, { active: true });
    const [open] = await withdrawn();
    expect(open).toMatchObject({ open: true, blocked: true });
    await open.backup();
    await expect(open.remove()).rejects.toThrow();
    expect(writes).toBe(0);
});
