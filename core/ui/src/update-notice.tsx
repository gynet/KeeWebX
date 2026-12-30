import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { UpdateModel } from 'models/update-model';
import type { AppModel } from 'models/app-model';
import { getSessionAccess } from 'comp/app/session-access';
import { ServiceWorkerClient } from 'comp/browser/service-worker-client';
import { hasPendingDrafts } from './pending-drafts';
import { t } from './i18n';

export function idleWorkspace(model: AppModel) {
    return getSessionAccess(model).state === 'open' && !hasPendingDrafts() &&
        !model.files.some(file => file.active || file.dirty || file.modified || file.syncing);
}

export function useUpdateReady() {
    const [ready, setReady] = useState(UpdateModel.updateStatus === 'ready');
    useEffect(() => {
        const changed = () => setReady(UpdateModel.updateStatus === 'ready');
        UpdateModel.on('change:updateStatus', changed);
        changed();
        return () => UpdateModel.off('change:updateStatus', changed);
    }, []);
    return ready;
}

export function UpdateNotice({ model }: { model: AppModel }) {
    const ready = useUpdateReady();
    const cancelUpdate = useRef<(() => void) | undefined>(undefined);
    const apply = useCallback(() => {
        const epoch = getSessionAccess(model).epoch;
        cancelUpdate.current = ServiceWorkerClient.applyUpdate(() =>
            !document.querySelector('dialog[open]') && getSessionAccess(model).isCurrent(epoch) && idleWorkspace(model));
    }, [model]);
    // A standalone PWA often resumes its existing document on reopen. Only
    // a real return to an untouched welcome screen counts as a safe restart.
    // A file picker can also hide the page, so disarm on any interaction.
    useLayoutEffect(() => {
        let hidden = document.hidden;
        let touched = false;
        const interact = () => { touched = true; };
        const visibility = () => {
            if (hidden && !document.hidden && !touched && UpdateModel.updateStatus === 'ready') apply();
            hidden = document.hidden;
        };
        document.addEventListener('visibilitychange', visibility);
        for (const event of ['pointerdown', 'keydown', 'click', 'drop']) window.addEventListener(event, interact, true);
        return () => {
            document.removeEventListener('visibilitychange', visibility);
            for (const event of ['pointerdown', 'keydown', 'click', 'drop']) window.removeEventListener(event, interact, true);
            cancelUpdate.current?.();
        };
    }, [apply]);
    if (!ready) return null;
    return <aside class="start__update" aria-label={t('App update')}>
        <span role="status">{t('An update is ready.')}</span>
        <button type="button" class="link" id="apply-app-update"
            onClick={apply}>
            {t('Reload to update')}
        </button>
    </aside>;
}
