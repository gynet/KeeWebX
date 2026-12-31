import { openConnectClient, type ClientNetwork, type ConnectProfile } from '../../shared/connect/src/mesh/client';
import { betaOrigin, onDemoPage } from '../../extensions/connect/client/userscript/mesh/demo-contract';

// This store belongs to the trusted Beta page only. No userscript storage,
// form values, approval decisions, vault records or relay configuration.
const database = 'keewebx.connect.demo.v1';
const table = 'pairing';
const id = 'browser';

export interface BrowserPairing {
    readonly profile: ConnectProfile;
    readonly providers: readonly string[];
    /** A paired browser may have no signed directory yet. A verified [] is final. */
    readonly awaitingDirectory?: true;
}

export function canRemember() {
    try { return onDemoPage() && typeof indexedDB.databases === 'function'; }
    catch { return false; }
}

// Project the record explicitly. Never persist an opaque object from the UI.
export function pairingRecord(pairing: BrowserPairing): BrowserPairing {
    const { profile, providers } = pairing;
    const { keys, link } = profile;
    // Only direct pairings were ever eligible for persistence.
    if ('grant' in pairing || 'grant' in profile || 'grant' in link) throw Error('Unsupported browser pairing');
    const { publicKey, privateKey } = keys;
    const { networkId, ownerKey, clientKey, origin, admission, secret } = link;
    if (origin !== betaOrigin || ![privateKey, publicKey].every(key => key instanceof CryptoKey &&
        key.algorithm.name === 'ECDSA' && (key.algorithm as EcKeyAlgorithm).namedCurve === 'P-256') ||
        privateKey.extractable !== false || privateKey.type !== 'private' || publicKey.type !== 'public' ||
        !Array.isArray(providers) || providers.length > 64 || new Set(providers).size !== providers.length ||
        (pairing.awaitingDirectory !== undefined && (pairing.awaitingDirectory !== true || providers.length !== 0)) ||
        !Array.from(providers).every(key => typeof key === 'string' && /^04[0-9a-f]{128}$/.test(key) && key !== clientKey)) {
        throw Error('Unsupported browser pairing');
    }
    return {
        profile: { keys: { publicKey, privateKey }, link: { networkId, ownerKey, clientKey, origin, admission, secret } },
        providers: [...providers],
        ...(pairing.awaitingDirectory ? { awaitingDirectory: true } : {})
    };
}

function open(create: boolean): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        if (!canRemember()) throw Error('Browser storage unavailable');
        const request = indexedDB.open(database, 1);
        request.onupgradeneeded = () => {
            if (!create) request.transaction?.abort();
            else request.result.createObjectStore(table);
        };
        request.onerror = () => reject(Error('Cannot open pairing'));
        request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => db.close();
            resolve(db);
        };
    });
}

async function transaction(signal: AbortSignal, write?: BrowserPairing, refresh = false) {
    signal.throwIfAborted();
    const db = await open(!!write && !refresh);
    try {
        return await new Promise<BrowserPairing | undefined>((resolve, reject) => {
            signal.throwIfAborted();
            const tx = db.transaction(table, write ? 'readwrite' : 'readonly');
            const store = tx.objectStore(table);
            const previous = store.get(id);
            const abort = () => { try { tx.abort(); } catch { /* Already committed. */ } };
            previous.onsuccess = () => {
                if (!write) return;
                // An old tab cannot replace a newer pairing or resurrect a forgotten one.
                if (refresh) {
                    if (previous.result?.profile?.link?.admission !== write.profile.link.admission) return abort();
                    store.put(write, id);
                } else {
                    store.add(write, id);
                }
            };
            signal.addEventListener('abort', abort, { once: true });
            tx.onabort = () => {
                signal.removeEventListener('abort', abort);
                reject(Error('Pairing storage interrupted'));
            };
            tx.oncomplete = () => {
                signal.removeEventListener('abort', abort);
                resolve(previous.result);
            };
        });
    } finally { db.close(); }
}

export async function loadPairing(network: ClientNetwork, signal: AbortSignal) {
    // Opening a nonexistent IndexedDB creates it. Leave browser storage
    // untouched for disposable sessions.
    if (!canRemember()) return;
    const databases = await indexedDB.databases().catch(() => undefined);
    if (!databases?.some(item => item.name === database)) return;
    const previous = await transaction(signal);
    if (!previous) return;
    const saved = pairingRecord(previous);
    // Validate the site, link fields and public key without connecting.
    await openConnectClient(network, saved.profile, betaOrigin, signal);
    return saved;
}

export async function savePairing(pairing: BrowserPairing, signal: AbortSignal, refresh: boolean) {
    await transaction(signal, pairingRecord(pairing), refresh);
}

export function forgetPairing(): Promise<void> {
    return new Promise((resolve, reject) => {
        if (!onDemoPage()) throw Error('Wrong pairing page');
        const request = indexedDB.deleteDatabase(database);
        request.onsuccess = () => resolve();
        request.onerror = request.onblocked = () => reject(Error('Close other Connect tabs and try again'));
    });
}
