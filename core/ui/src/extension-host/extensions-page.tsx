import { useLayoutEffect, useRef } from 'preact/hooks';
import { PageHeader } from 'ui-kit/components';
import type { AppModel } from 'models/app-model';
import { t } from '../i18n';
import type { BrowserConnectionControl, ExtensionSessionsApi } from '@keewebx/connect';
import { ExtensionManager } from './extension-manager';
import type { ExtensionRoute } from './installed-core';
import { vaultSync } from './vault-sync';

export type ExtensionPageRoute = ExtensionRoute | 'mesh';

export function ExtensionsPage({ model, route, fromSettings, sessions, control, onBack, onManageLocalFile }: {
    model: AppModel;
    route: ExtensionPageRoute;
    fromSettings: boolean;
    sessions?: ExtensionSessionsApi;
    control: BrowserConnectionControl;
    onBack(): void;
    onManageLocalFile(): void;
}) {
    const title = useRef<HTMLHeadingElement>(null);
    const mesh = route === 'mesh';
    const Panel = mesh ? vaultSync?.getSettings() : undefined;
    const heading = mesh ? 'mesh-title' : 'extensions-title';
    const back = t(fromSettings ? 'Back to Settings' : mesh && !model.files.hasOpenFiles() ? 'Back' : 'Back to vault');
    useLayoutEffect(() => {
        if (mesh) title.current?.focus({ preventScroll: true });
    }, [mesh]);
    return <div class={mesh ? 'vault vault--settings mesh-page' : 'vault vault--settings extensions-page'}>
        <main class="settings" aria-labelledby={heading}>
            <div class={mesh ? 'settings__inner' : 'settings__inner extensions-page__inner'}>
                <PageHeader title={t(mesh ? 'Mesh' : 'Extensions')} titleRef={title} titleId={heading}
                    backLabel={back} onBack={onBack} />
                {mesh ? Panel && <div class="mesh-page__panel">
                    <Panel model={model} onManageLocalFile={onManageLocalFile} overview />
                </div> : <ExtensionManager key={route} model={model} initialRoute={route} sessions={sessions} control={control} pageTitle={title} />}
            </div>
        </main>
    </div>;
}
