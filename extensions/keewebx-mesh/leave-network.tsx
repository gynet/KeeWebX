import { useEffect, useId, useState } from 'preact/hooks';
import { t } from 'app/i18n';
import { Icon } from 'ui-kit/mark';
import type { AppModel } from 'models/app-model';
import { inspectLeaveVaults, type LeaveVault } from './leave-vaults';

interface Props {
    model: AppModel;
    owner?: boolean;
    leaving: boolean;
    onLeave(): Promise<void>;
    onDone(): void;
}

function risks(item: LeaveVault) {
    if (item.pending) return t('Only the recent vaults list needs updating.');
    return [
        item.open && t('Open on this device'),
        item.conflicts && t('Unresolved conflicts'),
        item.unsynced && t('Unsynced changes'),
        item.unknown && t('Sync status unknown')
    ].filter(Boolean).join(' · ');
}

function leaveDescription(owner?: boolean) {
    return owner
        ? t('All devices will leave this network when they reconnect. All local vaults, their history and Headless backups will stay in place.')
        : t('This browser will leave the network. All local vaults, their history and Headless backups will stay in place.');
}

export function LeaveNetwork(props: Props) {
    const [review, setReview] = useState(false);
    const hint = useId();
    if (!review && !props.leaving) return <div class="device-sync__leave-preview">
        <button type="button" class="kx-card device-sync__leave-action" aria-describedby={hint} onClick={() => setReview(true)}>
            <Icon name="exclamation-triangle" size={20} />{props.owner ? t('Dissolve network') : t('Leave network')}
        </button>
        <small id={hint} class="muted">{leaveDescription(props.owner)}</small>
    </div>;
    return <LeaveReview key={props.owner ? 'owner' : 'member'} {...props} close={() => setReview(false)} />;
}

function LeaveReview({ model, owner, leaving, onLeave, onDone, close }: Props & { close(): void }) {
    const consentId = useId();
    const [items, setItems] = useState<LeaveVault[]>();
    const [confirmed, setConfirmed] = useState(false);
    const [task, setTask] = useState<'backup' | 'leave'>();
    const [error, setError] = useState('');
    const [revision, refresh] = useState(0);
    const busy = task !== undefined;
    const ready = items && !busy && (!items.length || confirmed);

    useEffect(() => {
        let active = true;
        setConfirmed(false);
        setItems(undefined);
        void inspectLeaveVaults(model).then(result => {
            if (active) setItems(result);
        }, () => {
            if (active) setError(t('Could not check received vaults. Check browser storage and try again.'));
        });
        return () => { active = false; };
    }, [model, revision]);

    async function backup(item: LeaveVault) {
        if (busy) return;
        setTask('backup');
        setError('');
        try { await item.backup(); }
        catch {
            setConfirmed(false);
            setError(t('Could not download {}. Your local copy is unchanged.', item.name));
        } finally { setTask(undefined); }
    }

    async function leave() {
        if (!items || !ready) return;
        setTask('leave');
        setError('');
        try {
            // Leaving changes the network only. No vault removal callback can
            // cross this boundary, even if another tab opened a new copy.
            await onLeave();
        } catch {
            setTask(undefined);
            setConfirmed(false);
            setItems(undefined);
            setError(t('Could not finish leaving. Check browser storage and try again.'));
            refresh(value => value + 1);
            return;
        }
        close();
        onDone();
    }

    const action = owner ? t('Dissolve network') : t('Leave network');
    const finish = owner ? t('Finish dissolving network') : t('Finish leaving');
    return <section class="kx-card device-sync__leave" aria-label={action}>
        <h3>{leaving ? finish : action}</h3>
        <p>{leaveDescription(owner)}</p>
        {!items && !error && <small role="status">{t('Loading…')}</small>}
        {!!items?.length && <>
            <small>{t('Received vaults will stay in this browser as local copies. Sync and backup to this network will stop.')}</small>
            {items.map(item => <div class="device-sync__leave-vault" key={item.id}>
                <span><strong>{item.name}</strong><small>{risks(item)}</small></span>
                {!item.pending && <button class="link" type="button" disabled={busy} onClick={() => void backup(item)}>
                    {t('Download backup')}
                </button>}
            </div>)}
            <label class="device-sync__leave-confirm" for={consentId}>
                <input type="checkbox" id={consentId} disabled={busy} checked={confirmed}
                    onChange={e => setConfirmed(e.currentTarget.checked)} />
                <span>{t('Stop syncing with this network and keep my local copies.')}</span>
            </label>
        </>}
        {busy && <small role="status">{task === 'backup' ? t('Preparing backup…') : t('Updating network membership…')}</small>}
        {error && <small role="alert">{error}</small>}
        <div class="device-sync__actions">
            <button type="button" class="pill" disabled={!ready} onClick={() => void leave()}>
                {leaving ? finish : owner ? t('Confirm and dissolve') : t('Confirm and leave')}
            </button>
            {!items && error && <button type="button" class="link" disabled={busy}
                onClick={() => { setError(''); refresh(value => value + 1); }}>{t('Try again')}</button>}
            {!leaving && <button type="button" class="link" disabled={busy} onClick={close}>{t('Cancel')}</button>}
        </div>
    </section>;
}
