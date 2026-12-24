import type { ComponentChildren } from 'preact';
import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { PageHeader } from 'ui-kit/components';
import type { AppModel } from 'models/app-model';
import { t } from '../i18n';
import type { BrowserConnectionControl, ExtensionSessionsApi } from '@keewebx/connect';
import { linkedFilePanel } from '@keewebx/linked-local-file';
import { ExtensionManager } from './extension-manager';
import type { CoreExtensionId, ExtensionRoute } from './installed-core';
import { bundledPanels } from './bundled-panels';
import type { SyncVaultTarget } from './sync-contribution';

interface PageProps {
    model: AppModel;
    route: ExtensionRoute;
    syncTarget?: SyncVaultTarget;
    fromSettings: boolean;
    sessions?: ExtensionSessionsApi;
    control: BrowserConnectionControl;
    onBack(): void;
    onNavigate(route: ExtensionRoute): void;
}

function Workspace({ name, back, onBack, children }: {
    name: string; back: string; onBack(): void; children: ComponentChildren;
}) {
    const heading = useId();
    const title = useRef<HTMLHeadingElement>(null);
    useLayoutEffect(() => { title.current?.focus({ preventScroll: true }); }, []);
    return <div class="vault vault--settings extension-workspace">
        <main class="settings" aria-labelledby={heading}>
            <div class="settings__inner">
                <PageHeader title={t(name)} titleRef={title} titleId={heading} backLabel={back} onBack={onBack} />
                <div class="settings__scroll">{children}</div>
            </div>
        </main>
    </div>;
}

export function ExtensionsPage({ model, route, syncTarget, fromSettings, sessions, control, onBack, onNavigate }: PageProps) {
    const title = useRef<HTMLHeadingElement>(null);
    const [selection, setSelection] = useState<{ id: CoreExtensionId; trigger: HTMLButtonElement }>();
    const direct = bundledPanels.page(route);
    const page = selection ? bundledPanels.page(selection.id) : direct;
    const back = t(fromSettings ? 'Back to Settings' : 'Back to vault');
    const closePage = () => {
        if (!selection) return onBack();
        setSelection(undefined);
        requestAnimationFrame(() => selection.trigger.focus());
    };

    // Keep the directory's scroll position and launch button when a row opens a page.
    // A direct shortcut mounts only the selected page.
    return <>
        {!direct && <div class="vault vault--settings extensions-page" hidden={!!selection}>
            <main class="settings" aria-labelledby="extensions-title">
                <div class="settings__inner extensions-page__inner">
                    <PageHeader title={t('Extensions')} titleRef={title} titleId="extensions-title"
                        backLabel={back} onBack={onBack} />
                    <div class="settings__scroll">
                        <ExtensionManager model={model} initialRoute={route} sessions={sessions} control={control}
                            pageTitle={title} onOpenPage={(id, trigger) => setSelection({ id, trigger })} />
                    </div>
                </div>
            </main>
        </div>}
        {page && <Workspace name={page.name} onBack={closePage}
            back={selection ? t('Back to extensions') : !fromSettings && !model.files.hasOpenFiles() ? t('Back') : back}>
            {page.render({ model, sessions, control, syncTarget, onBrowse: () => onNavigate('browse'),
                onManageLocalFile: () => onNavigate(linkedFilePanel.extension.id) })}
        </Workspace>}
    </>;
}
