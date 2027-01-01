import type { ConnectProfile } from '@keewebx/connect-sdk/mesh/client';

// Origin-private structured clones preserve the non-exportable CryptoKey.
// Only the dedicated companion or extension popup loads this module. Never copy this record to GM.
const records = 'members';
type Stored = ConnectProfile & { providers?: readonly string[] };
type Edit = (previous?: Stored) => Stored;

async function profileTransaction(origin: string, profile?: Stored | Edit | null): Promise<Stored | undefined> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('keewebx-connect-companion', 1);
        open.onupgradeneeded = () => open.result.createObjectStore(records);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(Error('Connect profile unavailable'));
    });
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(records, profile === undefined ? 'readonly' : 'readwrite');
            const store = tx.objectStore(records);
            if (profile === null) store.delete(origin);
            else if (typeof profile === 'function') {
                const previous = store.get(origin);
                previous.onsuccess = () => {
                    try { store.put(profile(previous.result), origin); }
                    catch { tx.abort(); }
                };
            } else if (profile) store.put(profile, origin);
            const read = store.get(origin);
            tx.oncomplete = () => resolve(read.result);
            tx.onabort = () => reject(Error('Connect profile unavailable'));
        });
    } finally { db.close(); }
}

export function saveProfile(profile: ConnectProfile) {
    return profileTransaction(profile.link.origin, profile);
}

export async function loadProfile(origin: string): Promise<ConnectProfile> {
    const profile = await profileTransaction(origin);
    if (!profile || profile.link.origin !== origin) throw Error('Site not paired');
    return profile;
}

export async function forgetProfile(origin: string) {
    await profileTransaction(origin, null);
}

export async function siteProfile(origin: string) {
    const stored = await profileTransaction(origin);
    if (stored && (stored.link.origin !== origin || stored.keys.privateKey.extractable !== false)) {
        throw Error('Invalid site pairing');
    }
    return stored;
}

export function rememberSite(profile: ConnectProfile, providers?: readonly string[]) {
    return profileTransaction(profile.link.origin, previous => {
        // A delayed directory reply must never overwrite a replacement or recreate a forgotten pairing.
        if (providers ? previous?.link.admission !== profile.link.admission : !!previous) {
            throw Error('Pairing changed');
        }
        if (profile.keys.privateKey.extractable !== false) throw Error('Unsupported key');
        return { ...profile, providers };
    });
}
