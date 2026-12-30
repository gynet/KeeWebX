import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { RuntimeInfo } from 'const/runtime-info';
import { isHostedApp } from 'comp/browser/app-update-policy';
import { ServiceWorkerClient } from 'comp/browser/service-worker-client';
import { useUpdateReady } from './update-notice';
import { UpdateModel } from 'models/update-model';
import type { AppModel } from 'models/app-model';
import { getSessionAccess } from 'comp/app/session-access';
import { isStandalone } from 'comp/browser/standalone';
import { useStandalone } from './viewport';
import { hasPendingDrafts } from './pending-drafts';
import { useVaultVersion } from './vault-state';
import { reloadAllowed, requestStandaloneReload } from './standalone-reload-guard';
import { t } from './i18n';

function AppUpdateCheck({ ready }: { ready: boolean }) {
    const [state, setState] = useState<'idle' | 'checking' | 'failed' | Date>('idle');
    const check = async () => {
        setState('checking');
        const result = await ServiceWorkerClient.checkForUpdates();
        setState(result === 'checked' ? new Date() : result === 'ready' ? 'idle' : 'failed');
    };
    return <>
        <h2 class="group-title">KeeWebX v{RuntimeInfo.version}</h2>
        {!ready && <button class="pill" type="button" disabled={state === 'checking'} onClick={check}>
            {t('Check for app updates')}
        </button>}
        <p role="status">{ready ? t('An update is ready.')
            : state === 'checking' ? t('Checking for updates…')
            : state === 'failed' ? t('Error checking for updates')
            : state instanceof Date ? t('Last successful check was at {}', state.toLocaleTimeString()) : ''}</p>
    </>;
}

export function StandaloneReload({ model }: { model: AppModel }) {
    const installed = useStandalone();
    const ready = useUpdateReady();
    const cancel = useRef<(() => void) | undefined>(undefined);
    useLayoutEffect(() => () => cancel.current?.(), [model, installed]);
    useVaultVersion(model);
    if (!installed) return null;
    const hosted = isHostedApp();
    const read = () => ({ standalone: isStandalone(), openVaults: model.files.hasOpenFiles(),
        drafts: hasPendingDrafts() || model.files.some(file => file.dirty || file.modified || file.syncing),
        phase: getSessionAccess(model).state, epoch: getSessionAccess(model).epoch });
    const blocked = !reloadAllowed(read());
    return <section class="app-preferences" aria-label={t('Standalone app')}>
        {hosted && <AppUpdateCheck ready={ready} />}
        {(!hosted || blocked) && <p>{t('To reload the standalone app, save and lock all vaults first.')}</p>}
        <button class="pill" type="button" disabled={blocked} onClick={event => {
            const button = event.currentTarget;
            requestStandaloneReload(read, () => button.isConnected && !button.closest('[inert], [hidden]'),
                () => window.confirm(t('Reload the app now?')), stillAllowed => {
                    if (hosted && UpdateModel.updateStatus === 'ready') {
                        cancel.current = ServiceWorkerClient.applyUpdate(stillAllowed);
                    } else location.reload();
                });
        }}>{hosted && ready ? t('Reload to update') : t('Reload app')}</button>
    </section>;
}
