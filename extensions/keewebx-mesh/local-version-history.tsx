import type { RefObject } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { t } from 'app/i18n';
import { vaultDisplayName } from 'app/vault-location';
import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { scope } from './enrollment';
import { clean, ownsVault, recoveryGuard } from './host';
import { LocalBranchDialog } from './local-branch-dialog';
import { HistoryPublication } from './history-publication';
import { download } from './download';
import { runtime } from './runtime';
import { cacheDb, deviceIdentity, hasDeviceProfile, type Device } from './store';
import { VaultTimeline } from './vault-timeline';
import { activityStore, type Activity } from './revisions/activity';
import { recoverStagedParents } from './network/repair';
import { watchReport } from './revisions/report-changes';
import { MissingFileError } from './revisions/transaction';
import { browserSnapshots, hasLocalVersions } from './revisions/snapshots';
import { inspectHistory, type BranchReview } from './revisions/branch-review';

type Summary = Awaited<ReturnType<typeof inspectHistory>> & { repairFailed?: boolean };
interface HistoryView {
    vaultId: string;
    self?: string;
    activity: readonly Activity[];
    history?: Summary;
    partial: boolean;
}
type Status = 'empty' | 'legacy' | 'activity' | 'error' | HistoryView;
type CopyKind = 'branch' | 'pending';

function reviewLabel(kind: BranchReview['kind']) {
    switch (kind) {
        case 'merge': return t('Review branches');
        case 'advance': return t('Use newer version');
        case 'compare': return t('Compare merge results');
    }
}

function BranchList({ model, file, history, select }: {
    model: AppModel; file: FileModel; history: Summary; select?: (review: BranchReview) => void;
}) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);
    const [lifetime] = useState(() => new AbortController());
    useEffect(() => () => lifetime.abort(), [lifetime]);
    async function save(id: string, kind: CopyKind) {
        if (busy) return;
        setBusy(true);
        setError(false);
        try {
            const current = recoveryGuard(model, file, () => lifetime.signal.throwIfAborted());
            const { vaultId } = history;
            const copy = await browserSnapshots(await cacheDb(), file.id, vaultId, current).read(vaultId, id);
            current();
            if (!copy) throw Error('missing version');
            const name = vaultDisplayName(model, file).replace(/[^\p{L}\p{N} _.-]/gu, '_');
            download(name + '-' + kind + '-' + id.slice(0, 12) + '.kdbx', copy.bytes);
        } catch { setError(true); }
        finally { setBusy(false); }
    }
    function downloadButton({ revisionId, timestamp }: Summary['heads'][number], kind: CopyKind) {
        const label = revisionId.slice(0, 12);
        const action = kind === 'branch' ? t('Download branch {}', label) :
            t('Download version {} (history incomplete)', label);
        return <button type="button" class="link" disabled={busy} onClick={() => void save(revisionId, kind)}>
            {action} · {new Date(timestamp).toLocaleString()}
        </button>;
    }
    return <>
        {history.heads.map(head => {
            const { revisionId } = head;
            const label = revisionId.slice(0, 12);
            const review = !history.review && history.choices.get(revisionId);
            return <div key={revisionId} class="device-sync__actions">
                {downloadButton(head, 'branch')}
                {revisionId === history.local && <small>{t('This device')}</small>}
                {select && review && <button type="button" class="pill" disabled={busy} onClick={() => select(review)}>
                    {review.kind === 'advance' ? t('Use branch {}', label) : t('Review branch {}', label)}
                </button>}
            </div>;
        })}
        {history.waiting.map(tip => <div key={tip.revisionId} class="device-sync__actions">
            {downloadButton(tip, 'pending')}
        </div>)}
        {error && <p role="alert">{t('Local version history is unavailable. Check browser storage and try again.')}</p>}
    </>;
}

interface Props {
    model: AppModel;
    file: FileModel;
    devices: readonly Device[];
    shared: boolean;
    initialFocus?: RefObject<HTMLElement | null>;
}

async function localAuthor() {
    if (await hasDeviceProfile()) return (await deviceIdentity()).publicKey;
}

export function LocalVersionHistory({ model, file, devices, shared, initialFocus }: Props) {
    const access = getSessionAccess(model), epoch = access.epoch;
    const { id, db: database, editSeq, syncDate } = file;
    const sync = runtime(model);
    const canCompare = clean(model, file);
    const canRecover = sync.config.enabled && canCompare;
    const ready = canRecover && ownsVault(model, file);
    const [review, setReview] = useState<BranchReview>();
    const [expanded, setExpanded] = useState(!!initialFocus);
    const [view, setView] = useState<{ database: FileModel['db']; id: string; epoch: number; editSeq: number; status: Status }>();

    useEffect(() => {
        let active = true;
        const controller = new AbortController();
        let stop: (() => void) | undefined;
        const valid = () => active && file.db === database && file.id === id && file.editSeq === editSeq && access.isCurrent(epoch);
        const show = (status: Status) => {
            if (valid()) setView({ database, id, epoch, editSeq, status });
        };
        async function start() {
            const current = recoveryGuard(model, file, () => {
                if (!valid()) throw Error('Local history request expired');
            });
            const [initial, vaultId] = await Promise.all([cacheDb(), scope(file)]);
            current();
            let reading = false, requested = false;
            const journal = activityStore(id, vaultId);
            async function branches(db: IDBDatabase): Promise<Summary> {
                const opened = ready ? await sync.openedContentHash(file) : undefined;
                const inspect = () => inspectHistory(db, id, vaultId, current, opened);
                const history = await inspect();
                if (canRecover && history.pending) {
                    const local = { fileId: id, vaultId, current };
                    try {
                        const result = await recoverStagedParents(db, local, controller.signal);
                        if (result?.repaired) return inspect();
                    } catch {
                        current();
                        // Keep all readable branches available if an optional
                        // staged copy cannot be recovered from browser storage.
                        return { ...await inspect(), repairFailed: true };
                    }
                }
                return history;
            }
            async function read(): Promise<Status> {
                // The subscription uses the database name. Its original
                // connection may have closed since the preceding read.
                const db = await cacheDb();
                current();
                if (!expanded) {
                    if (await hasLocalVersions(db, id, vaultId, current)) return 'legacy';
                    return await journal.has(db, current) ? 'activity' : 'empty';
                }
                // Either source can still be useful when the other is damaged.
                // In particular a journal error must not hide recovery actions.
                const [graph, log, identity] = await Promise.allSettled([
                    branches(db), journal.list(db, current), localAuthor()
                ]);
                current();
                for (const result of [graph, log]) {
                    if (result.status === 'rejected' && result.reason instanceof MissingFileError) return 'empty';
                }
                const history = graph.status === 'fulfilled' && graph.value.versions ? graph.value : undefined;
                const activity = log.status === 'fulfilled' ? log.value : [];
                const partial = graph.status === 'rejected' || log.status === 'rejected';
                if (!history && !activity.length) return partial ? 'error' : 'empty';
                return { vaultId, history, activity, partial, self: identity.status === 'fulfilled' ? identity.value : undefined };
            }
            // Multiple ancestors can commit during one read. Discard an
            // outdated count and read once more, never scan in parallel.
            async function refresh() {
                requested = true;
                if (reading) return;
                reading = true;
                try {
                    // Keep the disclosure label stable while refreshing its contents.
                    if (expanded) setView(previous => {
                        if (!previous || !valid()) return previous;
                        const legacy = previous.status === 'legacy' ||
                            (typeof previous.status !== 'string' && previous.status.history);
                        return { ...previous, status: legacy ? 'legacy' : 'activity' };
                    });
                    while (requested && valid()) {
                        requested = false;
                        // The vault report owns the single missing-copy notice.
                        const next = await read().catch((error): Status =>
                            error instanceof MissingFileError ? 'empty' : 'error');
                        if (!requested) show(next);
                    }
                } finally { reading = false; }
            }
            // The first edit can generate activity without creating a branch.
            stop = watchReport(initial, id, refresh, 'review');
            await refresh();
        }
        void start().catch(() => show('error'));
        return () => { active = false; controller.abort(); stop?.(); };
    }, [model, file, id, database, access, epoch, expanded, ready, canRecover, editSeq, syncDate, sync]);
    useEffect(() => setReview(undefined), [id, database, epoch, editSeq, ready]);

    const status = view && view.database === database && view.id === id && view.epoch === epoch &&
        view.editSeq === editSeq ? view.status : undefined;
    if (!access.isCurrent(epoch) || (!initialFocus && (!status || (!shared && status === 'empty')))) return null;
    const data = typeof status !== 'string' ? status : undefined;
    const history = data?.history;
    return <><details class="vault-timeline" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary ref={initialFocus}>{status === 'legacy' || history ? t('Local version history') : t('Version history')}</summary>
        {expanded && <>
            {(status === 'error' || data?.partial) &&
                <p role="alert">{t('Local version history is unavailable. Check browser storage and try again.')}</p>}
            {status === 'empty' && <small>{t('New saved versions will appear here.')}</small>}
            {(!status || status === 'legacy' || status === 'activity') && <small role="status">{t('Loading…')}</small>}
            {data && <VaultTimeline model={model} file={file} vaultId={data.vaultId} activity={data.activity}
                revisions={history?.revisions} devices={devices} self={data.self} canCompare={canCompare} />}
            {history && <div class="device-sync__history" role="status">
                <small>{t('Saved versions · {}', String(history.versions))}</small>
                <small>{t('Complete branches · {}', String(history.heads.length))}</small>
                <small>{t('Versions waiting for ancestors · {}', String(history.pending))}</small>
                {history.repairFailed && <small role="alert">{t('Could not update sync data. Check browser storage and try again.')}</small>}
                {history.matched && <small>{t('Both merge results will be included in the next saved version.')}</small>}
                {ready && history.local && history.heads.some(row => row.revisionId === history.local) &&
                    <HistoryPublication model={model} file={file} vaultId={history.vaultId}
                        head={history.local} revisions={history.revisions} />}
                {ready && history.review && <button type="button" class="pill" onClick={() => setReview(history.review)}>
                    {reviewLabel(history.review.kind)}
                </button>}
                {(history.heads.length > 0 || history.waiting.length > 0) &&
                    <BranchList model={model} file={file} history={history} select={ready ? setReview : undefined} />}
            </div>}
        </>}
    </details>
    {review && ready && <LocalBranchDialog model={model} file={file} review={review} close={() => setReview(undefined)} />}
    </>;
}
