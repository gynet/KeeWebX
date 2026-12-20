import { useEffect, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { ShareSource } from '@keewebx/sync/catalog';
import { cacheDb, receivedCopyStopped } from './store';
import { watchReport } from './revisions/report-changes';

interface Copy { id: string; source: ShareSource }
interface Result {
    key: string;
    ids: ReadonlySet<string>;
    error: boolean;
}
const empty: ReadonlySet<string> = new Set();

// Views share one policy, independent of the network and open vaults.
// Keep a known withdrawal through a transient storage failure. A new source
// for the same local id must instead be evaluated on its own merits.
export function useWithdrawnCopies(model: AppModel) {
    const copies: Copy[] = [];
    for (const info of model.fileInfos) {
        if (!info.storage && !info.path && info.shareSource) {
            const { id, owner } = info.shareSource;
            copies.push({ id: info.id, source: { id, owner } });
        }
    }
    const key = JSON.stringify(copies);
    const [result, setResult] = useState<Result>();
    useEffect(() => {
        if (!copies.length) return;
        let active = true;
        let version = 0;
        const stop: (() => void)[] = [];
        const fail = () => setResult(last => ({ key, error: true, ids: last?.key === key ? last.ids : empty }));
        const refresh = () => {
            const request = ++version;
            void Promise.all(copies.map(async ({ id, source }) =>
                await receivedCopyStopped(id, source) ? id : undefined
            )).then(rows => {
                if (active && version === request) {
                    setResult({ key, error: false, ids: new Set(rows.filter(id => id !== undefined)) });
                }
            }, () => { if (active && version === request) fail(); });
        };
        void cacheDb().then(db => {
            if (!active) return;
            for (const { id } of copies) stop.push(watchReport(db, id, refresh));
            refresh();
        }).catch(() => { if (active) fail(); });
        return () => { active = false; stop.forEach(unsubscribe => unsubscribe()); };
    }, [key]);
    const current = result?.key === key ? result : undefined;
    return { ids: current?.ids ?? empty, loading: !!copies.length && !current, error: !!current?.error };
}
