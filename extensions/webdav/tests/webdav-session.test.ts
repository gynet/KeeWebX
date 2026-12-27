import * as kdbx from 'kdbxweb';
import { describe } from 'bun:test';
import { afterAll, afterEach, expect, test } from 'bun:test';
import { authChallenge, authInvalid, authUnreachable } from '@keewebx/browser-auth';

const originals = ['window', 'location', 'fetch'].map(key =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
Object.assign(globalThis, { window: new EventTarget(), location: new URL('https://app.example.com/') });
const { StorageWebDav } = await import('../storage');
const storage = new StorageWebDav().init();
const url = 'https://dav.example.com/db.kdbx';
const auth = { type: 'browser-session', version: 1, loginUrl: 'https://dav.example.com/' } as const;
const login = { user: 'alice', password: 'test' };
const opts = { ...login, auth };
const signal = new AbortController().signal;
const signature = new Uint8Array([3, 217, 162, 154, 103, 251, 75, 181]);
const calls: RequestInit[] = [];
function respond(fn: (request: RequestInit) => Response) {
    Object.assign(globalThis, { fetch: async (_url: URL, request: RequestInit) => {
        calls.push(request);
        return fn(request);
    } });
}
afterEach(() => { calls.length = 0; });
afterAll(() => {
    for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

test('protected reads add a browser session to Basic, only for the chosen origin', async () => {
    respond(() => new Response(signature));
    await storage.testConnection(url, login, signal);
    await storage.testConnection(url, opts, signal);
    await expect(storage.testConnection('https://wrong.example.com/db.kdbx', opts, signal)).rejects.toThrow(authInvalid);
    expect(calls).toHaveLength(2);
    expect(calls[0].credentials).toBeUndefined();
    expect(calls[1]).toMatchObject({ credentials: 'include', referrerPolicy: 'no-referrer', cache: 'no-store' });
    for (const request of calls) {
        expect(request.method).toBe('GET');
        expect(request.redirect).toBe('error');
        const headers = new Headers(request.headers);
        expect(headers.get('Authorization')).toBe('Basic ' + btoa('alice:test'));
        expect(headers.has('Cookie')).toBe(false);
    }
});

test('probes accept a split KDBX header and fail closed on truncated or interrupted reads', async () => {
    respond(() => new Response(new ReadableStream({
        start(controller) { controller.enqueue(signature.slice(0, 2)); controller.enqueue(signature.slice(2)); }
    })));
    await storage.testConnection(url, opts, signal);
    respond(() => new Response(signature.slice(0, 4)));
    await expect(storage.testConnection(url, opts, signal)).rejects.toThrow('InvalidSig');
    respond(() => new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('disconnected')); }
    })));
    await expect(storage.testConnection(url, opts, signal)).rejects.toThrow(authUnreachable);
    expect(calls.map(c => c.method)).toEqual(['GET', 'GET', 'GET']);
});

function save() {
    return new Promise(resolve => storage.save(url, opts, signature.buffer, resolve, '"v1"'));
}

test('a concealed 404 cannot recreate an existing protected file during sync', async () => {
    respond(() => new Response(null, { status: 404 }));
    expect(String(await save())).toContain('HTTP status 404');
    expect(calls.map(c => c.method)).toEqual(['HEAD']);
});

test('a login page at the upload step cannot trigger a MOVE or a write retry', async () => {
    respond(request => request.method === 'HEAD' ? new Response(null, { headers: { ETag: '"v1"' } }) :
        new Response('<html>Sign in</html>', { headers: { 'Content-Type': 'text/html' } }));
    expect(String(await save())).toContain(authChallenge);
    expect(calls.map(c => c.method)).toEqual(['HEAD', 'PUT']);
});

describe('WebDAV credentials', () => {
    const password = kdbx.ProtectedValue.fromString('vault password');
    const otherPassword = kdbx.ProtectedValue.fromString('other vault password');
    const keyFile = new Uint8Array(32).fill(2);
    const opts = { user: 'admin', password: 'remote password' };

    async function makeFile(secret: typeof password | null, key?: Uint8Array) {
        const credentials = new kdbx.Credentials(secret, key?.slice());
        await credentials.ready;
        const db = kdbx.Kdbx.create(credentials, 'WebDAV test');
        // Use a small real AES KDF so the fixture needs no Argon2 worker.
        const params = db.header.kdfParameters!;
        params.set('$UUID', kdbx.VarDictionary.ValueType.Bytes, kdbx.ByteUtils.base64ToBytes(kdbx.Consts.KdfId.Aes));
        params.set('R', kdbx.VarDictionary.ValueType.UInt64, new kdbx.Int64(16));
        return { uuid: 'test-vault', db };
    }

    test('unwraps transformed-key credentials before making a network request', async () => {
        const file = await makeFile(password, keyFile);
        const stored = await storage.fileOptsToStoreOpts(opts, file);
        expect(stored.encpass).toStartWith('aesgcm-v2:');
        expect(stored.encpassKdf).toBeTruthy();
        expect(stored.password).toBeUndefined();
        expect(await storage.prepareOpenOpts(stored, password, keyFile.slice())).toEqual(opts);
        await expect(storage.prepareOpenOpts(stored, password)).rejects.toMatchObject({ code: 'InvalidKey' });
        await expect(storage.prepareOpenOpts(stored, otherPassword, keyFile.slice())).rejects.toMatchObject({ code: 'InvalidKey' });
        await expect(storage.prepareOpenOpts({ ...stored, encpassSalt: 'another-vault' }, password, keyFile.slice()))
            .rejects.toMatchObject({ code: 'InvalidKey' });
    });

    test('a key-file-only vault also uses the KDBX KDF', async () => {
        const file = await makeFile(null, keyFile);
        const stored = await storage.fileOptsToStoreOpts(opts, file);
        expect(stored.encpass).toStartWith('aesgcm-v2:');
        expect(await storage.prepareOpenOpts(stored, null, keyFile.slice())).toEqual(opts);
    });

    test('does not persist a remote password when KDBX factors cannot protect it', async () => {
        const file = await makeFile(password);
        expect(await storage.fileOptsToStoreOpts(opts, { ...file, chalResp: true })).toEqual({ user: opts.user });
        expect(await storage.fileOptsToStoreOpts(opts, { uuid: file.uuid })).toEqual({ user: opts.user });
    });
});
