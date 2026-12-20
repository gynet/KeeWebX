import { beforeEach, expect, mock, test } from 'bun:test';
import { Credentials, CryptoEngine, Kdbx, ProtectedValue } from 'kdbxweb';
import type { BackupVersion } from '@keewebx/backup-history/storage';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { argon2 } from '../../db/test/test-support/argon2';

CryptoEngine.setArgon2Impl(argon2);
let epoch = 0;
let captureEnabled = true;
let draft = false;
const payloads = new Map<string, ArrayBuffer>();
const read = mock(async ({ id }: BackupVersion) => payloads.get(id)!.slice(0));
mock.module('@keewebx/backup-history/storage', () => ({ BackupHistoryError: Error, readBackupVersion: read }));
mock.module('comp/app/vault-history', () => ({ historyCaptureEnabled: () => captureEnabled }));
mock.module('comp/app/session-access', () => ({
    getSessionAccess: () => ({ state: 'open', epoch, isCurrent: (bound: number) => bound === epoch })
}));
mock.module('../src/pending-drafts', () => ({ hasPendingDrafts: () => draft }));
const { previousBackups, backupComparison } = await import('../src/compare-backups');

beforeEach(() => {
    captureEnabled = true;
    draft = false;
    epoch++;
    payloads.clear();
    read.mockClear();
});

function version(id: string, vaultId = 'first'): BackupVersion {
    return { id, vaultId, savedAt: Number(id), digest: id, byteLength: 1 };
}
const older = version('1'), latest = version('3');
async function fixture() {
    const db = Kdbx.create(new Credentials(ProtectedValue.fromString('sample')), 'Travel');
    const file = { db, id: older.vaultId, active: true, editSeq: 8 } as FileModel;
    const model = { files: { get: () => file } } as unknown as AppModel;
    const entry = db.createEntry(db.getDefaultGroup());
    entry.fields.set('Title', 'Maps');
    payloads.set(older.id, await db.save());
    entry.fields.set('Notes', 'Private local note');
    payloads.set(latest.id, await db.save());
    return { model, file, db, compare: () => backupComparison(model, file, older, latest) };
}

test('interleaved archives compare consecutive retained backups per vault, even after removal', () => {
    const second = version('2', 'second'), next = version('4', 'second'), newest = version('5');
    const parents = previousBackups([newest, next, latest, second, older]);
    expect(parents.get(newest)).toBe(latest);
    expect(parents.get(next)).toBe(second);
    expect(parents.get(latest)).toBe(older);
    expect(parents.has(second)).toBe(false);
    expect(parents.has(older)).toBe(false);
    expect(previousBackups([newest, next, second, older]).get(newest)).toBe(older);
});

test('a local comparison reads only the selected snapshots on demand and leaves the editor untouched', async () => {
    const { file, db, compare } = await fixture();
    const show = compare()!;
    db.meta.name = 'Live draft';
    expect(read).not.toHaveBeenCalled();
    expect(await show(new AbortController().signal)).toEqual([
        { object: 'entry', kind: 'edited', title: 'Maps', fields: ['notes'] }
    ]);
    expect(read.mock.calls.map(([row]) => row.id)).toEqual([older.id, latest.id]);
    expect(file.db).toBe(db);
    expect(file.db.meta.name).toBe('Live draft');
    expect(file.editSeq).toBe(8);
});

test('inactive, mismatched, disabled or editing vaults have no comparison action', async () => {
    const { file, model, compare } = await fixture();
    expect(backupComparison(model, file, older, older)).toBeUndefined();
    expect(backupComparison(model, file, older, version('2', 'second'))).toBeUndefined();
    captureEnabled = false;
    expect(compare()).toBeUndefined();
    captureEnabled = true;
    draft = true;
    expect(compare()).toBeUndefined();
    draft = false;
    file.active = false;
    expect(compare()).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
});

test('a matching file ID cannot substitute for the vault root', async () => {
    const { db, compare } = await fixture();
    payloads.set(older.id, await Kdbx.create(db.credentials, 'Travel').save());
    await expect(compare()!(new AbortController().signal)).rejects.toThrow('verification');
    expect(read).toHaveBeenCalledTimes(1);
});

test('a comparison is cancelled when its session, active file or credentials change mid-read', async () => {
    for (const change of ['abort', 'lock', 'replace', 'credentials', 'disabled']) {
        captureEnabled = true;
        const { file, db, compare } = await fixture();
        const controller = new AbortController();
        const show = compare()!;
        read.mockClear();
        read.mockImplementationOnce(async () => {
            if (change === 'abort') controller.abort();
            if (change === 'lock') epoch++;
            if (change === 'replace') file.db = Kdbx.create(db.credentials, 'Travel');
            if (change === 'credentials') db.credentials = new Credentials(null);
            if (change === 'disabled') captureEnabled = false;
            return payloads.get(older.id)!.slice(0);
        });
        await expect(show(controller.signal)).rejects.toThrow();
        expect(read).toHaveBeenCalledTimes(1);
    }
});
