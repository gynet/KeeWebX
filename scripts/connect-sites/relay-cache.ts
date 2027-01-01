import { betaOrigin, onConnectRelayPage } from '../../extensions/connect/client/userscript/mesh/demo-contract';
import { createTurnGrant, turnServer, type TurnGrant } from '../../shared/p2p/src/transport';
import type { RelayAccess, RelayProvider } from '../connect-beta/relay-provider';

const remaining = 165_000;
const database = 'keewebx.connect.sites.relay.v1';
const sessions = new Set<RelayAccess>();
const encoder = new TextEncoder();
let clearing: Promise<void> | undefined;

interface Slot {
    readonly id: string;
    readonly sealed?: { key: CryptoKey; iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer };
}

// Keep one slot in the popup origin, independent of the browser pairing.
// Reserve its ID before fetching. A late writer cannot recreate a cleared
// record or overwrite another popup's replacement.
async function edit(update: (before?: Slot) => Slot | undefined) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(database, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('relay');
        request.onsuccess = () => resolve(request.result);
        request.onerror = request.onblocked = () => {
            request.onsuccess = () => request.result.close();
            reject(Error('Relay storage unavailable'));
        };
    });
    try {
        return await new Promise<Slot | undefined>((resolve, reject) => {
            const tx = db.transaction('relay', 'readwrite');
            const store = tx.objectStore('relay');
            const read = store.get('current');
            let next: Slot | undefined;
            read.onsuccess = () => {
                try {
                    next = update(read.result);
                    if (!next) store.delete('current');
                    else if (next !== read.result) store.put(next, 'current');
                } catch { tx.abort(); }
            };
            tx.oncomplete = () => resolve(next);
            tx.onabort = () => reject(Error('Relay storage unavailable'));
        });
    } finally { db.close(); }
}

export function clearRelayCache(): Promise<void> {
    for (const access of sessions) access.close();
    // A quick off/on must wait for deletion. If it failed, bypass storage.
    return clearing = edit(() => undefined).then(() => {});
}

function details(grant: TurnGrant, endpoint: string) {
    const server = turnServer(grant);
    if (grant.kind !== 'keewebx' || server.urls !== endpoint || grant.expiresAt - Date.now() <= remaining) {
        throw Error('Relay unavailable');
    }
    return { kind: grant.kind, url: endpoint, username: server.username!, credential: server.credential!,
        expiresAt: grant.expiresAt };
}

async function restore(slot: Slot, binding: Uint8Array<ArrayBuffer>, endpoint: string) {
    if (!slot.sealed) return;
    const { key, iv, data } = slot.sealed;
    if (!(key instanceof CryptoKey) || key.extractable || key.algorithm.name !== 'AES-GCM' ||
        (key.algorithm as AesKeyAlgorithm).length !== 256 || !(iv instanceof Uint8Array) || iv.length !== 12 ||
        !(data instanceof ArrayBuffer) || data.byteLength > 4096) return;
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: binding }, key, data);
    const { username, credential, expiresAt } = JSON.parse(new TextDecoder().decode(plaintext));
    if (!Number.isSafeInteger(expiresAt) || expiresAt - Date.now() <= remaining) return;
    return createTurnGrant({ kind: 'keewebx', url: endpoint, username, credential, expiresAt });
}

async function persist(slot: Slot, binding: Uint8Array<ArrayBuffer>, grant: TurnGrant, endpoint: string, current: () => boolean) {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: binding },
        key, encoder.encode(JSON.stringify(details(grant, endpoint))));
    await edit(before => before && before.id === slot.id && current() && !grant.signal.aborted ?
        { id: crypto.randomUUID(), sealed: { key, iv, data } } : before);
}

interface Pending {
    controller: AbortController;
    result: Promise<TurnGrant>;
    waiters: number;
}

/** Only the trusted, already paired Sites picker gets a reusable hosted lease.
 * A cache miss, unsupported CryptoKey cloning or disabled storage falls back
 * to the original provider, including its retry policy and rate limits. */
export function cachedRelay(provider: RelayProvider, scope: string): RelayProvider {
    const endpoint = provider.endpoint ?? '';
    if (!/^turns:[a-z0-9.-]+:443\?transport=tcp$/.test(endpoint)) return provider;
    if (provider.path !== '/api/turn' || !/^04[0-9a-f]{128}$/.test(scope)) return provider;
    const binding = encoder.encode(JSON.stringify([database, betaOrigin, provider.path, scope, endpoint]));
    return { path: provider.path, create(available, changed) {
        const lifetime = new AbortController();
        const active = () => !lifetime.signal.aborted && available() && !document.hidden &&
            onConnectRelayPage() && location.href === betaOrigin + '/connect/fill.html';
        const source = provider.create(active, changed);
        let lease: TurnGrant | undefined;
        let pending: Pending | undefined;

        async function acquire(signal: AbortSignal) {
            const current = () => !signal.aborted && active();
            if (!current()) throw Error('Relay unavailable');
            let slot: Slot | undefined;
            try {
                await clearing;
                if (current()) slot = await edit(before => before ?? { id: crypto.randomUUID() });
            } catch { /* The hosted provider also works without persistent storage. */ }
            if (!current()) throw Error('Relay unavailable');
            const restored = slot && await restore(slot, binding, endpoint).catch(() => undefined);
            if (!current()) { restored?.revoke(); throw Error('Relay unavailable'); }
            const grant = restored ?? await source.request(signal);
            try {
                if (!current()) throw Error('Relay unavailable');
                details(grant, endpoint);
                if (slot && !restored) await persist(slot, binding, grant, endpoint, current).catch(() => {});
                if (!current()) throw Error('Relay unavailable');
                lease = grant;
                return grant;
            } catch (error) {
                grant.revoke();
                throw error;
            }
        }

        async function shared(signal: AbortSignal) {
            if (lease && !lease.signal.aborted && lease.expiresAt - Date.now() > remaining) return lease;
            lease?.revoke();
            lease = undefined;
            if (!pending) {
                const controller = new AbortController();
                const result = acquire(controller.signal).finally(() => {
                    if (pending?.controller === controller) {
                        pending = undefined;
                        changed();
                    }
                });
                pending = { controller, result, waiters: 0 };
            }
            const job = pending;
            job.waiters++;
            let cancel!: () => void;
            const cancelled = new Promise<never>((_, reject) => {
                cancel = () => {
                    reject(signal.reason);
                    if (!--job.waiters && pending === job) {
                        pending = undefined;
                        job.controller.abort();
                        changed();
                    }
                };
                signal.addEventListener('abort', cancel, { once: true });
            });
            try {
                if (job.waiters === 1) changed();
                return await Promise.race([job.result, cancelled]);
            } finally { signal.removeEventListener('abort', cancel); }
        }

        const access: RelayAccess = {
            get state() {
                if (lifetime.signal.aborted) return 'idle';
                if (pending) return 'pending';
                return lease && !lease.signal.aborted ? 'ready' : source.state;
            },
            async request(signal) {
                const live = AbortSignal.any([signal, lifetime.signal]);
                live.throwIfAborted();
                if (!active()) throw Error('Relay unavailable');
                const grant = await shared(live);
                live.throwIfAborted();
                if (!active()) throw Error('Relay unavailable');
                // Each channel owns its own revocation signal, never a sibling's.
                const copy = createTurnGrant(details(grant, endpoint));
                live.addEventListener('abort', copy.revoke, { once: true, signal: copy.signal });
                return copy;
            },
            close() {
                if (lifetime.signal.aborted) return;
                sessions.delete(access);
                lifetime.abort();
                pending?.controller.abort();
                lease?.revoke();
                source.close();
            }
        };
        sessions.add(access);
        return access;
    } };
}
