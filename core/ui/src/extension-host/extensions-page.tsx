import type { ComponentChildren } from 'preact';
import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { SettingsPage } from 'ui-kit/components';
import { t } from '../i18n';
import { ExtensionManager } from './extension-manager';
import type { CoreExtensionId, ExtensionRoute } from './installed-core';
import { bundledPanels, connectPanelId, localFilePanelId, type PanelContext } from './bundled-panels';

interface PageProps extends Pick<PanelContext, 'runtime' | 'model' | 'syncTarget' | 'sessions' | 'control'> {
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

export function ExtensionsPage({ runtime, model, route, syncTarget, fromSettings, sessions, control, onBack, onNavigate }: PageProps) {
    const title = useRef<HTMLHeadingElement>(null);
    const [selection, setSelection] = useState<{ id: CoreExtensionId; trigger: HTMLButtonElement; openCore(id: CoreExtensionId): void }>();
    const direct = bundledPanels.page(route, runtime.graph);
    const page = selection ? bundledPanels.page(selection.id, runtime.graph) : direct;
    const back = t(fromSettings ? 'Back to Settings' : 'Back to vault');
    const closePage = () => {
        if (!selection) return onBack();
        setSelection(undefined);
        requestAnimationFrame(() => (selection.trigger.isConnected ? selection.trigger : title.current)?.focus());
    };
    // A provider can be disabled while a dependent workspace is open.
    useLayoutEffect(() => {
        if (selection && !page) closePage();
    }, [selection, page]);

    // Keep the directory's scroll position and launch button when a row opens a page.
    // A direct shortcut mounts only the selected page.
    return <>
        {!direct && <div class="vault vault--settings extensions-page" hidden={!!page}>
            <SettingsPage title={t('Extensions')} titleRef={title} titleId="extensions-title"
                backLabel={back} onBack={onBack}>
                <ExtensionManager runtime={runtime} model={model} initialRoute={route} sessions={sessions} control={control}
                    pageTitle={title} onOpenPage={(id, trigger, openCore) => setSelection({ id, trigger, openCore })} />
            </SettingsPage>
        </div>}
        {page && <Workspace name={page.name} onBack={closePage}
            back={selection ? t('Back to extensions') : !fromSettings && !model.files.hasOpenFiles() ? t('Back') : back}>
            {page.render({ runtime, model, sessions, control, syncTarget, onBrowse: () => onNavigate('browse'),
                onOpenConnect: () => {
                    if (!selection) return onNavigate(connectPanelId);
                    setSelection(undefined);
                    selection.openCore(connectPanelId);
                },
                onManageLocalFile: () => onNavigate(localFilePanelId) })}
        </Workspace>}
    </>;
}
