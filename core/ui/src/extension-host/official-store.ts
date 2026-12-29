import type { DirectoryCheckpoint } from 'extension-contract/signed-directory';
import { storageKey } from 'comp/settings/storage-namespace';

// Keep only the wire bytes and their proof. Reconstruct manifests with the
// current build's trust roots, host version and validators on every open.
export interface CatalogProof extends DirectoryCheckpoint {
    readonly text: string;
    readonly checkedAt: number;
}

export interface SavedVersion {
    readonly bytes: Uint8Array<ArrayBuffer>;
    readonly proof: CatalogProof;
}

export interface SavedRegistry {
    readonly revision: number;
    readonly latest: CatalogProof;
    readonly withdrawn: readonly string[];
    readonly themeId?: string;
    readonly installed: readonly {
        id: string;
        enabled: boolean;
        autoUpdate: boolean;
        current: SavedVersion;
        previous?: SavedVersion;
    }[];
}

export interface OfficialStore {
    read(): Promise<SavedRegistry | undefined>;
    write(next: SavedRegistry, signal: AbortSignal, expiresAt?: number): Promise<boolean>;
}

export const officialStoreName = storageKey('keewebx-official-packs');
const table = 'registry';

function open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(officialStoreName, 1);
        let blocked = false;
        request.onupgradeneeded = () => request.result.createObjectStore(table);
        request.onblocked = () => { blocked = true; reject(); };
        request.onerror = () => reject();
        request.onsuccess = () => {
            if (blocked) request.result.close();
            else resolve(request.result);
        };
    });
}

// One bounded record keeps checkpoint, withdrawals, settings and both copies
// atomic. Never hold an IndexedDB transaction open over fetch or WebCrypto.
export const officialStore: OfficialStore = {
    async read() {
        const db = await open();
        try {
            return await new Promise<SavedRegistry | undefined>((resolve, reject) => {
                const tx = db.transaction(table);
                const request = tx.objectStore(table).get('state');
                tx.onabort = () => reject();
                tx.oncomplete = () => resolve(request.result);
            });
        } finally { db.close(); }
    },
    async write(next, signal, expiresAt) {
        const db = await open();
        try {
            return await new Promise<boolean>((resolve, reject) => {
                const tx = db.transaction(table, 'readwrite');
                const store = tx.objectStore(table);
                const request = store.get('revision');
                let written = false;
                const abort = () => {
                    try { tx.abort(); } catch { /* The transaction already committed. */ }
                };
                signal.addEventListener('abort', abort, { once: true });
                tx.onabort = () => {
                    signal.removeEventListener('abort', abort);
                    reject();
                };
                tx.oncomplete = () => {
                    signal.removeEventListener('abort', abort);
                    resolve(written);
                };
                request.onsuccess = () => {
                    if (signal.aborted || (request.result ?? 0) !== next.revision - 1 ||
                        expiresAt !== undefined && expiresAt <= Date.now()) return;
                    store.put(next, 'state');
                    store.put(next.revision, 'revision');
                    written = true;
                };
            });
        } finally { db.close(); }
    }
};
