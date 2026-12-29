import { expect, mock, test } from 'bun:test';
import type { FileModel } from 'models/file-model';
import { linkedFileStorage } from '@keewebx/linked-local-file/contract';

const openWebDav = mock(async (_request: object) => ({ openedFileId: 'vault' }));
const rememberRevision = mock((_db: object, _bytes: ArrayBuffer, _source: string) => {});
mock.module('comp/app/vault-api', () => ({ VaultApi: { openWebDav } }));
mock.module('storage', () => ({ Storage: { [linkedFileStorage]: { rememberRevision } } }));
mock.module('@keewebx/webdav', () => ({ webDavRuntime: {} }));
mock.module('@keewebx/linked-local-file', () => ({ linkedFileRuntime: {} }));

const { vaultStorage } = await import('../src/extension-host/storage-runtime');
const { fileLinks } = await import('../src/extension-host/file-links');

test('the provider supplies server login fields only; the host retains admission and unlock credentials', async () => {
    const login = { url: 'https://example.test/db.kdbx', user: 'test', pass: 'server-login' };
    const connection = { ...login, canOpen: () => true, password: 'ignored', keyFileData: 'ignored', extra: true };
    let active = true;
    const credentials = { password: 'vault-login', canOpen: () => active };
    const result = await vaultStorage.openRemote(connection, credentials);
    expect(result).toEqual({ openedFileId: 'vault' });
    expect(openWebDav).toHaveBeenCalledTimes(1);
    const request = openWebDav.mock.calls[0][0] as typeof credentials;
    expect(request).toEqual({ ...login, auth: undefined, ...credentials });
    expect(request.canOpen()).toBe(true);
    active = false;
    expect(request.canOpen()).toBe(false);
});

test('only an export of the current browser database can become a write-back revision', () => {
    const db = {} as FileModel['db'];
    const bytes = new ArrayBuffer(16);
    const file = { db, storage: null } as FileModel;
    fileLinks.downloaded(file, {} as FileModel['db'], bytes);
    fileLinks.downloaded({ db, storage: linkedFileStorage } as FileModel, db, bytes);
    fileLinks.downloaded({ db, storage: 'webdav' } as FileModel, db, bytes);
    expect(rememberRevision).not.toHaveBeenCalled();
    fileLinks.downloaded(file, db, bytes);
    expect(rememberRevision).toHaveBeenCalledTimes(1);
    expect(rememberRevision).toHaveBeenCalledWith(db, bytes, 'downloaded');
});
