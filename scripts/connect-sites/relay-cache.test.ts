import { afterEach, expect, mock, test } from 'bun:test';
import { createTurnGrant, turnServer, type TurnGrant } from '../../shared/p2p/src/transport';
import type { RelayProvider } from '../connect-beta/relay-provider';
import { cachedRelay, clearRelayCache } from './relay-cache';

const scope = '04' + 'ab'.repeat(64);
const url = 'turns:relay.example.test:443?transport=tcp';
const popup = 'https://beta.keewebx.app/connect/fill.html';
const username = 'synthetic-username-only';
const credential = 'synthetic-credential-only';
const fresh = (expiresAt = Date.now() + 7200_000, endpoint = url) =>
    createTurnGrant({ kind: 'keewebx', url: endpoint, username, credential, expiresAt });
const signal = () => new AbortController().signal;
const globals = ['window', 'location', 'document', 'indexedDB'].map(key =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);

afterEach(async () => {
    await clearRelayCache().catch(() => {});
    for (const [key, descriptor] of globals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

// Bun has WebCrypto but no IndexedDB. Model the single object-store transaction
// and structured clones, including the non-extractable CryptoKey.
function fixture(issue: (signal: AbortSignal) => Promise<TurnGrant> = async () => fresh()) {
    type Row = { id: string; sealed?: { key: CryptoKey; iv: Uint8Array; data: ArrayBuffer } };
    const saved = new Map<string, Row>();
    const open = mock(() => {
        const result = {
            close() {},
            transaction() {
                const tx = {
                    oncomplete() {}, onabort() {}, abort() { tx.onabort(); },
                    objectStore() {
                        return {
                            get(key: string) {
                                const request = { result: structuredClone(saved.get(key)), onsuccess() {} };
                                queueMicrotask(() => { request.onsuccess(); tx.oncomplete(); });
                                return request;
                            },
                            put(value: Row, key: string) { saved.set(key, structuredClone(value)); },
                            delete(key: string) { saved.delete(key); }
                        };
                    }
                };
                return tx;
            }
        };
        const request = { result, onsuccess() {} };
        queueMicrotask(() => request.onsuccess());
        return request;
    });
    const enabled = { value: true };
    const page = { hidden: false };
    const location = { href: popup };
    const window = { isSecureContext: true, get top() { return this; }, opener: { closed: false } };
    const env = { window, location, document: page, indexedDB: { open } };
    for (const [key, value] of Object.entries(env)) Object.defineProperty(globalThis, key, { configurable: true, value });
    const request = mock(issue);
    const close = mock(() => {});
    const provider: RelayProvider = { path: '/api/turn', endpoint: url, create: () => ({ request, close, state: 'idle' }) };
    const access = (key = scope) => cachedRelay(provider, key).create(() => enabled.value, () => {});
    return { saved, open, page, location, window, enabled, request, close, provider, access };
}

test('paired popups reuse only a sealed grant with its original expiry and independent channel lifetimes', async () => {
    const { access, request, saved, open } = fixture();
    const first = access();
    expect(open).not.toHaveBeenCalled();
    const channel = new AbortController();
    const [a, b] = await Promise.all([first.request(channel.signal), first.request(signal())]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(first.state).toBe('ready');
    const record = [...saved.values()][0];
    expect(record.sealed!.key.extractable).toBe(false);
    expect(record.sealed!.key.algorithm.name).toBe('AES-GCM');
    await expect(crypto.subtle.exportKey('raw', record.sealed!.key)).rejects.toThrow();
    expect(JSON.stringify(record)).not.toContain(credential);
    expect(new TextDecoder().decode(record.sealed!.data)).not.toContain(username);
    expect(JSON.stringify(a)).not.toContain(credential);
    channel.abort();
    expect(a.signal.aborted).toBe(true);
    expect(turnServer(b).username).toBe(username);
    first.close();
    expect(b.signal.aborted).toBe(true);
    await expect(first.request(signal())).rejects.toThrow();
    const next = await access().request(signal());
    expect(request).toHaveBeenCalledTimes(1);
    expect(next.expiresAt).toBe(a.expiresAt);
    expect(turnServer(next).credential).toBe(credential);
    await clearRelayCache();
    expect(next.signal.aborted).toBe(true);
    expect(saved.size).toBe(0);
    await access().request(signal());
    expect(request).toHaveBeenCalledTimes(2);
});

test('scope substitution, corrupt ciphertext and alternate providers cannot reuse a grant', async () => {
    const { access, request, provider, saved } = fixture();
    const first = access();
    await first.request(signal());
    first.close();
    const other = '04' + 'cd'.repeat(64);
    const second = access(other);
    await second.request(signal());
    second.close();
    expect(request).toHaveBeenCalledTimes(2);
    new Uint8Array([...saved.values()][0].sealed!.data)[0] ^= 1;
    await access(other).request(signal());
    expect(request).toHaveBeenCalledTimes(3);
    const alternate = { ...provider, path: '/other/provider' };
    expect(cachedRelay(alternate, scope)).toBe(alternate);
    const unpinned = { ...provider, endpoint: undefined };
    expect(cachedRelay(unpinned, scope)).toBe(unpinned);
    expect(cachedRelay(provider, '')).toBe(provider);
});

test('never cache the wrong TURN endpoint, revoked grants, or insufficient remaining lifetime', async () => {
    const revoked = fresh();
    revoked.revoke();
    const grants = [fresh(Date.now() + 500_000, 'turns:other.example.test:443?transport=tcp'),
        revoked, fresh(Date.now() + 165_000)];
    const { access, saved } = fixture(async () => grants.shift()!);
    while (grants.length) await expect(access().request(signal())).rejects.toThrow();
    expect([...saved.values()].some(row => row.sealed)).toBe(false);
});

test('a stored grant too near expiry is replaced without extending it', async () => {
    const { access, request } = fixture();
    const first = access();
    const grant = await first.request(signal());
    first.close();
    const now = Date.now;
    try {
        Date.now = () => grant.expiresAt - 165_000;
        const next = await access().request(signal());
        expect(request).toHaveBeenCalledTimes(2);
        expect(next.expiresAt).toBeGreaterThan(grant.expiresAt);
    } finally { Date.now = now; }
});

test('hidden, stale, redirected and orphaned pickers cannot request or restore a credential', async () => {
    const { access, request, enabled, page, location, window } = fixture();
    const first = access();
    await first.request(signal());
    first.close();
    const stale = access();
    page.hidden = true;
    await expect(stale.request(signal())).rejects.toThrow();
    page.hidden = false;
    location.href = popup + '#changed';
    await expect(stale.request(signal())).rejects.toThrow();
    location.href = popup;
    window.opener.closed = true;
    await expect(stale.request(signal())).rejects.toThrow();
    window.opener.closed = false;
    const reading = stale.request(signal());
    enabled.value = false;
    await expect(reading).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
});

test('one cancelled waiter cannot cancel another channel and clearing defeats a late issuer', async () => {
    let resolve!: (grant: TurnGrant) => void;
    const { access, request, saved } = fixture(() => new Promise<TurnGrant>(done => { resolve = done; }));
    const first = access();
    const controller = new AbortController();
    const one = first.request(controller.signal);
    const two = first.request(signal());
    controller.abort();
    await expect(one).rejects.toThrow();
    await Bun.sleep(0);
    expect(request).toHaveBeenCalledTimes(1);
    const issued = fresh();
    resolve(issued);
    expect((await two).expiresAt).toBe(issued.expiresAt);
    await clearRelayCache();
    const pending = access().request(signal());
    await Bun.sleep(0);
    expect(request).toHaveBeenCalledTimes(2);
    const stopped = pending.then(() => false, () => true);
    await clearRelayCache();
    const late = fresh();
    resolve(late);
    expect(await stopped).toBe(true);
    await Bun.sleep(0);
    expect(late.signal.aborted).toBe(true);
    expect(saved.size).toBe(0);
});

test('another popup deleting the reserved slot prevents late writes from recreating it', async () => {
    const { access, saved } = fixture(async () => {
        expect(saved.size).toBe(1);
        saved.clear();
        return fresh();
    });
    const first = access();
    const live = await first.request(signal());
    expect(turnServer(live).urls).toBe(url);
    expect(saved.size).toBe(0);
    first.close();
    expect(live.signal.aborted).toBe(true);
});

test('disabled access during issuance revokes the response and never saves the credential', async () => {
    const grant = fresh();
    const { access, enabled, saved } = fixture(async () => {
        enabled.value = false;
        return grant;
    });
    await expect(access().request(signal())).rejects.toThrow('Relay unavailable');
    expect(grant.signal.aborted).toBe(true);
    expect([...saved.values()].some(row => row.sealed)).toBe(false);
});

test('storage failure still uses live opt-in and respects provider errors without retaining credentials', async () => {
    const { access, request, open, saved } = fixture();
    const blocked = () => { throw Error('Storage disabled'); };
    open.mockImplementationOnce(blocked).mockImplementationOnce(blocked);
    const first = access();
    expect(turnServer(await first.request(signal())).urls).toBe(url);
    first.close();
    request.mockRejectedValueOnce(Error('Rate limited'));
    await expect(access().request(signal())).rejects.toThrow('Rate limited');
    expect(request).toHaveBeenCalledTimes(2);
    expect(saved.size).toBe(0);
});
