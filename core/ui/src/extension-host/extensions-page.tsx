import type { ComponentChildren } from 'preact';
import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { SettingsPage } from 'ui-kit/components';
import { t } from '../i18n';
import { ExtensionManager } from './extension-manager';
import type { CoreExtensionId, ExtensionRoute } from './installed-core';
import { bundledPanels, localFilePanelId, type PanelContext } from './bundled-panels';

interface PageProps extends Pick<PanelContext, 'model' | 'syncTarget' | 'sessions' | 'control'> {
    route: ExtensionRoute;
    fromSettings: boolean;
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
        <SettingsPage title={t(name)} titleRef={title} titleId={heading} backLabel={back} onBack={onBack}>
            {children}
        </SettingsPage>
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
            <SettingsPage title={t('Extensions')} titleRef={title} titleId="extensions-title"
                backLabel={back} onBack={onBack}>
                <ExtensionManager model={model} initialRoute={route} sessions={sessions} control={control}
                    pageTitle={title} onOpenPage={(id, trigger) => setSelection({ id, trigger })} />
            </SettingsPage>
        </div>}
        {page && <Workspace name={page.name} onBack={closePage}
            back={selection ? t('Back to extensions') : !fromSettings && !model.files.hasOpenFiles() ? t('Back') : back}>
            {page.render({ model, sessions, control, syncTarget, onBrowse: () => onNavigate('browse'),
                onManageLocalFile: () => onNavigate(localFilePanelId) })}
        </Workspace>}
    </>;
}
