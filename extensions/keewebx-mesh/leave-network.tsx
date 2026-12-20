import { useEffect, useId, useState } from 'preact/hooks';
import { t } from 'app/i18n';
import { Icon } from 'ui-kit/mark';
import type { AppModel } from 'models/app-model';
import { inspectLeaveVaults, type LeaveVault } from './leave-vaults';

interface Props {
    model: AppModel;
    owner?: boolean;
    leaving: boolean;
    onLeave(cleanup: () => Promise<void>): Promise<void>;
    onDone(): void;
}

function risks(item: LeaveVault) {
    if (item.pending) return t('Only the recent vaults list needs updating.');
    return [
        item.open && t('Save and close this vault first.'),
        item.conflicts && t('Unresolved conflicts'),
        item.unsynced && t('Unsynced changes'),
        item.unknown && t('Sync status unknown')
    ].filter(Boolean).join(' · ');
}

const blocksRemoval = (item: LeaveVault) => item.open || item.blocked;

function nextSteps(item: LeaveVault, canRemove: boolean) {
    const steps = [
        item.conflicts && t('Resolve the conflicts or review withdrawn copies under Pending cleanup.'),
        item.open && t('This vault is open. Save it and choose Close database, then return to Mesh.'),
        !canRemove && t('Removal from recent vaults is disabled. Enable it in the app configuration.')
    ].filter(Boolean);
    if (steps.length) return steps.join(' ');
    return item.unsynced
        ? t('Check for unsaved changes or sync errors, then save and close this vault.')
        : t('Could not verify this copy for removal. Check browser storage and try again.');
}

function leaveDescription(owner?: boolean) {
    return owner
        ? t('All devices will leave this network when they reconnect. Your own vaults and Headless backups will stay in place.')
        : t('This browser will forget all paired devices. Your own vaults and Headless backups will stay in place.');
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
    const statusId = useId();
    const [items, setItems] = useState<LeaveVault[]>();
    const [confirmed, setConfirmed] = useState(false);
    const [task, setTask] = useState<'backup' | 'leave'>();
    const [error, setError] = useState('');
    const [revision, refresh] = useState(0);
    const busy = task !== undefined;
    const blockers = items?.filter(blocksRemoval) ?? [];
    const blocked = blockers.length > 0;
    const ready = items && !busy && !blocked && (!items.length || confirmed);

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
            setError(t('Could not download {}. Save a backup before removing this vault.', item.name));
        } finally { setTask(undefined); }
    }

    async function leave() {
        if (!items || !ready) return;
        setTask('leave');
        setError('');
        try {
            // A newly received vault was never part of the confirmation. Each
            // original removal also checks the reviewed version at write time.
            const current = await inspectLeaveVaults(model);
            const ids = new Set(items.map(item => item.id));
            if (current.length !== ids.size || current.some(item => !ids.has(item.id) || blocksRemoval(item))) {
                throw Error('received vaults changed');
            }
            await onLeave(async () => {
                for (const item of items) await item.remove();
            });
        } catch {
            setTask(undefined);
            setConfirmed(false);
            setItems(undefined);
            setError(t('Could not finish leaving. Review the remaining vaults and try again.'));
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
            <small>{t('Received vaults will be removed from this browser. Download the last saved copies you want to keep.')}</small>
            {items.map(item => <div class="device-sync__leave-vault" key={item.id}>
                <span><strong>{item.name}</strong><small>{risks(item)}</small></span>
                {!item.pending && <button class="link" type="button" disabled={busy} onClick={() => void backup(item)}>
                    {t('Download backup')}
                </button>}
            </div>)}
            {blocked ? <div class="device-sync__leave-blocked" id={statusId} role="status">
                <strong>{t('Before you can confirm')}</strong>
                {blockers.map(item => <p key={item.id}>
                    <strong>{item.name}</strong> · {nextSteps(item, model.settings.canRemoveLatest)}
                </p>)}
            </div> : <label class="device-sync__leave-confirm" for={consentId}>
                <input type="checkbox" id={consentId} disabled={busy} checked={confirmed}
                    onChange={e => setConfirmed(e.currentTarget.checked)} />
                <span>{t('Remove the listed vaults from this browser. I understand that any changes I haven’t backed up will be lost.')}</span>
            </label>}
        </>}
        {busy && <small role="status">{task === 'backup' ? t('Preparing backup…') : t('Updating network membership…')}</small>}
        {error && <small role="alert">{error}</small>}
        <div class="device-sync__actions">
            <button type="button" class="pill" disabled={!ready} aria-describedby={blocked ? statusId : undefined} onClick={() => void leave()}>
                {leaving ? finish : owner ? t('Confirm and dissolve') : t('Confirm and leave')}
            </button>
            {(blocked || (!items && error)) && <button type="button" class="link" disabled={busy}
                onClick={() => { setError(''); refresh(value => value + 1); }}>{t('Try again')}</button>}
            {!leaving && <button type="button" class="link" disabled={busy} onClick={close}>{t('Cancel')}</button>}
        </div>
    </section>;
}
