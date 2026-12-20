import { useEffect, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import { getSessionAccess } from 'comp/app/session-access';
import { isStandalone } from 'comp/browser/standalone';
import { hasPendingDrafts } from './pending-drafts';
import { useVaultVersion } from './vault-state';
import { reloadAllowed, requestStandaloneReload } from './standalone-reload-guard';
import { t } from './i18n';

export function StandaloneReload({ model }: { model: AppModel }) {
    const [installed, setInstalled] = useState(isStandalone);
    useVaultVersion(model);
    useEffect(() => {
        const query = matchMedia('(display-mode: standalone)');
        const changed = () => setInstalled(isStandalone());
        query.addEventListener('change', changed);
        return () => query.removeEventListener('change', changed);
    }, []);
    if (!installed) return null;
    const read = () => ({ standalone: isStandalone(), openVaults: model.files.hasOpenFiles(), drafts: hasPendingDrafts(),
        phase: getSessionAccess(model).state, epoch: getSessionAccess(model).epoch });
    return <section aria-label={t('Standalone app')}>
        <p>{t('To reload the standalone app, save and lock all vaults first.')}</p>
        <button class="pill" type="button" disabled={!reloadAllowed(read())} onClick={event => {
            const button = event.currentTarget;
            requestStandaloneReload(read, () => button.isConnected && !button.closest('[inert], [hidden]'),
                () => window.confirm(t('Reload the app now?')), () => location.reload());
        }}>{t('Reload app')}</button>
    </section>;
}
