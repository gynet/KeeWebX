import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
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

export function UpdateNotice({ model }: { model: AppModel }) {
    const [ready, setReady] = useState(UpdateModel.updateStatus === 'ready');
    const cancelUpdate = useRef<(() => void) | undefined>(undefined);
    useLayoutEffect(() => () => cancelUpdate.current?.(), [model]);
    useEffect(() => {
        const changed = () => setReady(UpdateModel.updateStatus === 'ready');
        UpdateModel.on('change:updateStatus', changed);
        changed();
        return () => UpdateModel.off('change:updateStatus', changed);
    }, []);
    if (!ready) return null;
    return <aside class="start__update" aria-label={t('App update')}>
        <span role="status">{t('An update is ready.')}</span>
        <button type="button" class="link" id="apply-app-update"
            onClick={() => {
                // The ready button disappears when the worker activates, often
                // before controllerchange. Leaving this entire view cancels consent.
                const epoch = getSessionAccess(model).epoch;
                cancelUpdate.current = ServiceWorkerClient.applyUpdate(() =>
                    !document.querySelector('dialog[open]') && getSessionAccess(model).isCurrent(epoch) && idleWorkspace(model));
            }}>
            {t('Reload to update')}
        </button>
    </aside>;
}
