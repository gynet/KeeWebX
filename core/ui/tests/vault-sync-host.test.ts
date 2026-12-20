import { beforeEach, expect, mock, test } from 'bun:test';
import { Credentials, CryptoEngine, Kdbx, ProtectedValue } from 'kdbxweb';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { FileInfoModel } from 'models/file-info-model';
import { argon2 } from '../../db/test/test-support/argon2';

CryptoEngine.setArgon2Impl(argon2);
let editing = false;
let epoch = 1;
beforeEach(() => { editing = false; epoch = 1; });
mock.module('storage', () => ({ Storage: {} }));
mock.module('comp/app/session-access', () => ({
    getSessionAccess: () => ({ state: 'open', epoch, isCurrent: (bound: number) => bound === epoch })
}));
mock.module('../src/pending-drafts', () => ({ blocksVaultReplacement: () => editing }));
const { compareVaultVersions, createVaultSyncHost, reconcileVaultName } = await import('../src/vault-sync-host');

function fixture() {
    const db = Kdbx.create(new Credentials(ProtectedValue.fromString('test')), 'Personal');
    const set = function (this: object, update: object) { Object.assign(this, update); };
    const file = {
        db, id: 'local', active: true, name: 'Old label', editSeq: 7, set,
        reload: mock(), setName: mock(), setOpenFile() {}, getLocalEditState() {}
    } as unknown as FileModel;
    const info = {
        id: file.id, name: file.name, shareSource: { owner: 'phone', id: 'offer' }, set
    } as unknown as FileInfoModel;
    const files = [file], fileInfos = [info];
    const save = mock(() => fileInfos.map(({ id, name }) => ({ id, name })));
    const model = {
        files: Object.assign(files, { get: (id: string) => files.find(item => item.id === id) }),
        fileInfos: Object.assign(fileInfos, { get: (id: string) => fileInfos.find(item => item.id === id), save })
    } as unknown as AppModel;
    return { db, model, file, info, files, fileInfos, save };
}

async function snapshotFixture() {
    const f = fixture();
    let disk = await f.db.save();
    f.file.db = await Kdbx.load(disk.slice(0), f.db.credentials);
    const commit = mock(async (_expected: ArrayBuffer, next: { bytes: ArrayBuffer }, validate: () => void) => {
        validate();
        disk = next.bytes.slice(0);
    });
    const access = {
        current() {}, maxBytes: 1024 * 1024, read: async () => disk, commit,
        hash: async (bytes: ArrayBuffer) => Bun.CryptoHasher.hash('sha256', bytes, 'hex')
    };
    const host = createVaultSyncHost(f.model, f.file, access);
    const { head } = await host.getEncryptedSnapshot();
    return { ...f, host, head, commit, read: () => disk, access };
}

test('history compares the requested pair, never the open editor or its backing file', async () => {
    const { db, model, file, access, commit, save } = await snapshotFixture();
    const opened = file.db;
    const entry = db.createEntry(db.getDefaultGroup());
    entry.fields.set('Title', 'Train');
    entry.fields.set('Notes', 'First private note');
    const before = await db.save();
    entry.fields.set('Notes', 'Second private note');
    const after = await db.save();
    const read = mock(access.read);
    const changes = await compareVaultVersions(model, file, { ...access, read },
        { bytes: before, head: await access.hash(before) }, { bytes: after, head: await access.hash(after) });
    expect(changes).toEqual([{ object: 'entry', title: 'Train', kind: 'edited', fields: ['notes'] }]);
    expect(file.db).toBe(opened);
    expect(opened.getDefaultGroup().entries).toHaveLength(0);
    expect(file.editSeq).toBe(7);
    for (const action of [read, commit, file.reload, save]) expect(action).not.toHaveBeenCalled();
});

test('history rejects a mismatched version, oversized payload or different root on either side', async () => {
    const { model, file, access, head, read } = await snapshotFixture();
    const version = { bytes: read(), head };
    const other = await Kdbx.create(file.db.credentials, 'Other vault').save();
    const foreign = { bytes: other, head: await access.hash(other) };
    for (const [invalid, message] of [
        [{ ...version, head: foreign.head }, 'version changed'],
        [{ ...version, bytes: new ArrayBuffer(access.maxBytes + 1) }, 'size'],
        [foreign, 'vault mismatch']
    ] as const) {
        await expect(compareVaultVersions(model, file, access, version, invalid)).rejects.toThrow(message);
        await expect(compareVaultVersions(model, file, access, invalid, version)).rejects.toThrow(message);
    }
});

test('a pending draft blocks history reads and a late cancellation discards the second version', async () => {
    const { model, file, access, head, read } = await snapshotFixture();
    const version = { bytes: read(), head };
    const hash = mock(access.hash);
    editing = true;
    await expect(compareVaultVersions(model, file, { ...access, hash }, version, version)).rejects.toThrow('vault changed');
    expect(hash).not.toHaveBeenCalled();
    editing = false;
    const current = () => {
        if (hash.mock.calls.length === 2) throw Error('cancelled');
    };
    await expect(compareVaultVersions(model, file, { ...access, current, hash }, version, version)).rejects.toThrow('cancelled');
    expect(hash).toHaveBeenCalledTimes(2);
});

test('history stops after cancellation, a new unlock, an edit or a database replacement during comparison', async () => {
    for (const interrupt of ['cancel', 'unlock', 'edit', 'replace']) {
        const { model, file, db, access, head, read } = await snapshotFixture();
        const version = { bytes: read(), head };
        const controller = new AbortController();
        const current = () => controller.signal.throwIfAborted();
        const hash = mock(async (bytes: ArrayBuffer) => {
            const result = await access.hash(bytes);
            if (interrupt === 'cancel') controller.abort();
            if (interrupt === 'unlock') epoch++;
            if (interrupt === 'edit') file.editSeq++;
            if (interrupt === 'replace') file.db = db;
            return result;
        });
        await expect(compareVaultVersions(model, file, { ...access, current, hash }, version, version)).rejects.toThrow();
        expect(hash).toHaveBeenCalledTimes(1);
    }
});

test('a verified remote rename updates the open browser vault and its recent row without writing back', async () => {
    const { file, info, db, save, host, head, commit, read } = await snapshotFixture();
    db.meta.name = db.getDefaultGroup().name = 'Family';
    const remote = await db.save();
    await host.applySnapshot(head, remote);
    expect([file.name, info.name, file.db.meta.name]).toEqual(['Family', 'Family', 'Family']);
    expect(save.mock.results[0].value).toEqual([{ id: file.id, name: 'Family' }]);
    expect(file.setName).not.toHaveBeenCalled();
    expect(file.editSeq).toBe(8);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(read()).toEqual(remote);
});

test('a failed readback cannot publish a rename', async () => {
    const { file, info, db, save, host, head, commit } = await snapshotFixture();
    db.meta.name = 'Family';
    commit.mockImplementationOnce(async () => {});
    await expect(host.applySnapshot(head, await db.save())).rejects.toThrow('readback');
    expect([file.name, info.name, file.db.meta.name]).toEqual(['Old label', 'Old label', 'Personal']);
    expect(save).not.toHaveBeenCalled();
});

test('an unrelated update, unsafe name or path-backed file keeps its local label', async () => {
    const { file, info, db, host, head } = await snapshotFixture();
    db.meta.defaultUser = 'New user';
    const updated = await host.applySnapshot(head, await db.save());
    expect(file.name).toBe('Old label');
    db.meta.name = '../Other';
    const next = await host.applySnapshot(updated.head, await db.save());
    expect(file.name).toBe('Old label');
    file.path = '/path/local.kdbx';
    db.meta.name = 'Family';
    await host.applySnapshot(next.head, await db.save());
    expect([file.name, info.name, file.path]).toEqual(['Old label', 'Old label', '/path/local.kdbx']);
});

test('confirmed old names are repaired once, preserving the copy, identity and neighboring vaults', () => {
    const { model, file, db, info, files, fileInfos, save } = fixture();
    files.push({ id: 'open', name: 'PERSONAL' } as FileModel);
    fileInfos.push({ id: 'closed', name: 'Personal (2)' } as FileInfoModel);
    expect(reconcileVaultName(model, file, 'Personal.KDBX')).toBe(true);
    expect([file.name, info.name]).toEqual(['Personal (3)', 'Personal (3)']);
    expect(save.mock.results[0].value).toEqual([
        { id: 'local', name: 'Personal (3)' }, { id: 'closed', name: 'Personal (2)' }
    ]);
    expect(reconcileVaultName(model, file, 'Personal')).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    expect(file.db).toBe(db);
    expect(file.editSeq).toBe(7);
    expect(file.setName).not.toHaveBeenCalled();
    expect(file.reload).not.toHaveBeenCalled();
});

test('a stale recent label alone can be repaired without changing the open name', () => {
    const { model, file, info, save } = fixture();
    file.name = 'Personal';
    expect(reconcileVaultName(model, file, 'Personal')).toBe(true);
    expect(info.name).toBe('Personal');
    expect(save).toHaveBeenCalledTimes(1);
    expect(file.editSeq).toBe(7);
});

test('an offer cannot rename a different, local, linked, editing or uncommitted vault', () => {
    const { model, file, info, files, save } = fixture();
    const repair = () => reconcileVaultName(model, file, 'Personal');
    expect(reconcileVaultName(model, file, 'Other')).toBe(false);
    editing = true;
    expect(repair()).toBe(false);
    editing = false;
    for (const flag of ['created', 'dirty', 'modified', 'syncing'] as const) {
        file[flag] = true;
        expect(repair()).toBe(false);
        file[flag] = false;
    }
    info.storage = 'webdav';
    expect(repair()).toBe(false);
    info.storage = null;
    info.path = '/path/local.kdbx';
    expect(repair()).toBe(false);
    info.path = null;
    files[0] = { ...file } as FileModel;
    expect(repair()).toBe(false);
    files[0] = file;
    info.shareSource = null;
    expect(repair()).toBe(false);
    expect(save).not.toHaveBeenCalled();
});

test('matching invalid metadata and offers never become browser file names', () => {
    const { model, db, file, save } = fixture();
    for (const name of [' ', '.kdbx', '.', '..', '\u200b', 'a/b', 'a\\b', 'a:b', 'a\nb', 'a\u202eb', 'a'.repeat(121)]) {
        db.meta.name = name;
        expect(reconcileVaultName(model, file, name)).toBe(false);
    }
    expect(save).not.toHaveBeenCalled();
});
