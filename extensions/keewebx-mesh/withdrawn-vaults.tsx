import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import { t } from 'app/i18n';
import { inspectWithdrawnVaults, type LeaveVault } from './leave-vaults';

interface Props {
    model: AppModel;
    ids: ReadonlySet<string>;
}

export function WithdrawnVaults({ model, ids }: Props) {
    if (!ids.size) return null;
    // A refresh of presence alone must not invalidate the user's review.
    // A new selection or a vault being opened/closed must invalidate it.
    const selection = [...ids].sort().map(id => [id, !!model.files.get(id)?.active]);
    return <Review key={JSON.stringify(selection)} model={model} ids={ids} />;
}

function Review({ model, ids }: Props) {
    const [items, setItems] = useState<LeaveVault[]>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [revision, refresh] = useState(0);
    const generation = useRef(0);

    useLayoutEffect(() => {
        const token = ++generation.current;
        const active = () => generation.current === token;
        setItems(undefined);
        setBusy(false);
        void inspectWithdrawnVaults(model, ids, active).then(result => {
            if (active()) setItems(result);
        }, () => {
            if (active()) setError(t('Could not check received vaults. Check browser storage and try again.'));
        });
        return () => { generation.current++; };
    }, [model, revision]);

    async function run(item: LeaveVault, backup?: () => Promise<void>) {
        if (busy) return;
        if (!backup) {
            if (item.open || item.blocked) return;
            if (!item.pending && !confirm(item.name + '\n\n' +
                t('Delete this local copy and its history? Changes you haven’t backed up will be lost.'))) return;
        }
        const token = generation.current;
        setBusy(true);
        setError('');
        try {
            if (backup) await backup();
            else await item.remove();
        } catch {
            if (generation.current === token) setError(backup
                ? t('Could not download {}. Save a backup before removing this vault.', item.name)
                : t('The vault changed or could not be removed. Review the latest copy and try again.'));
        } finally {
            if (generation.current === token) {
                setBusy(false);
                if (!backup) refresh(value => value + 1);
            }
        }
    }

    if (!items?.length && !error) return null;
    return <section class="kx-card device-sync__leave" aria-label={t('Local copies')}>
        <h3>{t('Local copies')}</h3>
        {items?.map(item => <article key={item.id}>
            <div class="device-sync__leave-vault">
                <strong>{item.name}</strong>
                <span>{t('Sharing stopped')}</span>
            </div>
            <small>{t('Original owner · {}', item.owner || t('Unknown owner'))}</small>
            <p>{item.pending ? t('Only the recent vaults list needs updating.')
                : t('This local copy no longer receives updates. Keep it here or download an encrypted backup.')}</p>
            {(item.conflicts || item.unsynced) && <strong>{[
                item.conflicts && t('Unresolved conflicts'), item.unsynced && t('Unsynced changes')
            ].filter(Boolean).join(' · ')}</strong>}
            {item.open && <p>{t('Save and close this vault before deleting it.')}</p>}
            {item.incomplete && <p role="alert">{t('This incoming copy is incomplete. Keep the local copy until it can be recovered.')}</p>}
            {item.blocked && !item.open && !item.incomplete &&
                <p role="alert">{t('The vault changed or could not be removed. Review the latest copy and try again.')}</p>}
            <div class="device-sync__actions">
                {!item.pending && <button type="button" class="link" disabled={busy}
                    onClick={() => void run(item, item.backup)}>{t('Download backup')}</button>}
                {item.incoming.map((backup, index) => <button key={index} type="button" class="link" disabled={busy}
                    onClick={() => void run(item, backup)}>{t('Download incoming copy {}', String(index + 1))}</button>)}
                <button type="button" class="pill" disabled={busy || item.open || item.blocked}
                    onClick={() => void run(item)}>{item.pending ? t('Try again') : t('Delete local copy')}</button>
            </div>
        </article>)}
        {error && <p role="alert">{error}</p>}
        {(error || items?.some(item => item.blocked)) && <button type="button" class="link" disabled={busy}
            onClick={() => { setError(''); refresh(value => value + 1); }}>{t('Try again')}</button>}
    </section>;
}
