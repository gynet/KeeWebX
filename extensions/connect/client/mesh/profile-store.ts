import { browserScope, isConnectLoginSite, type ConnectProfile } from '@keewebx/connect-sdk/mesh/client';

// Origin-private structured clones preserve the non-exportable CryptoKey.
// Only the dedicated companion or extension popup loads this module. Never copy this record to GM.
const records = 'members';
type Stored = ConnectProfile & { providers?: readonly string[] };
type Edit = (previous?: Stored) => Stored | null;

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
                    try {
                        const next = profile(previous.result);
                        if (next) store.put(next, origin);
                        else store.delete(origin);
                    }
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

async function readPairing(scope: string) {
    const stored = await profileTransaction(scope);
    if (stored && (stored.link.origin !== scope || stored.keys.privateKey.extractable !== false)) {
        throw Error('Invalid site pairing');
    }
    return stored;
}

/** Look up the shared browser record first. A legacy record can only be
 * used on the precise site that was signed. Never copy or upgrade its key. */
export async function siteProfile(origin: string) {
    if (!isConnectLoginSite(origin)) throw Error('Unsupported login site');
    return await readPairing(browserScope) ?? readPairing(origin);
}

function sameAdmission(previous: Stored | undefined, profile: ConnectProfile) {
    return previous?.link.admission === profile.link.admission &&
        previous.link.clientKey === profile.link.clientKey && previous.link.origin === profile.link.origin;
}

export async function checkPairing(profile: ConnectProfile) {
    if (!sameAdmission(await readPairing(profile.link.origin), profile)) throw Error('Pairing changed');
}

export function forgetPairing(profile: ConnectProfile) {
    return profileTransaction(profile.link.origin, previous => {
        if (!sameAdmission(previous, profile)) throw Error('Pairing changed');
        return null;
    });
}

export function rememberSite(profile: ConnectProfile, providers?: readonly string[]) {
    return profileTransaction(profile.link.origin, previous => {
        // A delayed directory reply must never overwrite a replacement or recreate a forgotten pairing.
        if (providers ? !sameAdmission(previous, profile) : previous || profile.link.origin !== browserScope) {
            throw Error('Pairing changed');
        }
        if (profile.keys.privateKey.extractable !== false) throw Error('Unsupported key');
        return { ...profile, providers };
    });
}
