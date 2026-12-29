import { useEffect, useMemo, useState } from 'preact/hooks';
import { Storage } from 'storage';
import type { AppModel } from 'models/app-model';
import type { SyncContribution, SyncSelectionSource } from './sync-contribution';

// Before unlock, only check whether this vault has sync history. Never load
// peer identities, pairing secrets or snapshots into the lock screen.
export async function hasSyncRecord(id: string): Promise<boolean> {
    const io = Storage.cache.io;
    if (!io) return false;
    await new Promise<void>((resolve, reject) => io.initDb(err => err ? reject(err) : resolve()));
    const db = io.db!;
    return new Promise((resolve, reject) => {
        const request = db.transaction('files').objectStore('files').getKey(['device-sync', id]);
        request.onsuccess = () => resolve(request.result !== undefined);
        request.onerror = () => reject(request.error);
    });
}

export function bindSyncSelection(source?: SyncSelectionSource): SyncContribution['useSelection'] {
    return function useSelection(model: AppModel, id?: string, locked = false) {
        // Never reuse an unlocked answer while checking the same vault on the lock screen.
        const request = useMemo(() => Symbol(), [model, id, locked]);
        const [result, setResult] = useState<{ request: symbol; value: boolean | 'error' }>();
        useEffect(() => {
            if (!id) return;
            const active = locked ? undefined : source;
            let token = 0;
            const refresh = () => {
                const attempt = ++token;
                const done = (value: boolean | 'error') => {
                    if (attempt === token) setResult({ request, value });
                };
                void (active ? active.read(id) : hasSyncRecord(id)).then(done, () => done('error'));
            };
            refresh();
            const unsubscribe = active?.subscribe(model, refresh);
            return () => { token++; unsubscribe?.(); };
        }, [request, model, id, locked]);
        return !id ? false : result?.request === request ? result.value : undefined;
    };
}

// A build without the provider must not silently reactivate old grants
// when a vault is linked, unlinked and later opened in the full build.
export const useReservedStorage = bindSyncSelection();
