import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Icon } from 'ui-kit/mark';
import { CoreExtensionSettings, InstalledCoreExtensions, type CoreExtensionId, type ExtensionRoute } from './installed-core';
import { bundledPanels, localFilePanelId, useExtensionLibrary, type LibraryItem, type PanelContext } from './bundled-panels';
import { useOfficialPanels, type ExtensionView } from './official-panels';
import { t } from '../i18n';
import { syncExtensionId, vaultSync } from './vault-sync';
import { BackupHistory, BackupHistoryEntry } from '@keewebx/backup-history';
import './extension-manager.css';

type Selection = { kind: 'core'; id: CoreExtensionId } | { kind: 'official'; id: string }
    | { kind: 'library'; item: LibraryItem } | { kind: 'backup' };

interface ManagerProps extends Pick<PanelContext, 'runtime' | 'model' | 'sessions' | 'control'> {
    initialRoute: ExtensionRoute;
    pageTitle: { current: HTMLHeadingElement | null };
    onOpenPage(id: CoreExtensionId, trigger: HTMLButtonElement, openCore: (id: CoreExtensionId) => void): void;
}

export function ExtensionManager({ runtime, model, initialRoute, sessions, control, pageTitle, onOpenPage }: ManagerProps) {
    const [view, setView] = useState<ExtensionView>(initialRoute === 'browse' ? 'browse' : 'installed');
    const [selection, setSelection] = useState<Selection | undefined>(() =>
        initialRoute === 'installed' || initialRoute === 'browse' ? undefined : { kind: 'core', id: initialRoute });
    const [error, setError] = useState('');
    const installedButton = useRef<HTMLButtonElement>(null);
    const browseButton = useRef<HTMLButtonElement>(null);
    const returnTo = useRef<HTMLButtonElement>(undefined);
    const detail = useRef<HTMLElement>(null);
    const archiveHeading = useRef<HTMLHeadingElement>(null);
    const importGeneration = useRef(0);

    useLayoutEffect(() => {
        (detail.current ?? pageTitle.current)?.focus({ preventScroll: true });
        return () => { importGeneration.current++; };
    }, []);

    const selectView = (next: ExtensionView) => {
        importGeneration.current++;
        setView(next);
        setSelection(undefined);
        setError('');
    };
    const showDetail = (next: Selection, trigger?: HTMLButtonElement) => {
        importGeneration.current++;
        if (trigger) returnTo.current = trigger;
        setSelection(next);
        setError('');
        requestAnimationFrame(() => detail.current?.focus());
    };
    const openPage = (id: CoreExtensionId, trigger: HTMLButtonElement) =>
        onOpenPage(id, trigger, target => showDetail({ kind: 'core', id: target }));
    const back = () => {
        importGeneration.current++;
        setSelection(undefined);
        setError('');
        requestAnimationFrame(() => {
            const target = returnTo.current;
            const fallback = view === 'browse' ? browseButton : installedButton;
            (target?.isConnected ? target : fallback.current)?.focus();
        });
    };
    const official = useOfficialPanels({
        view, selected: selection?.kind === 'official' ? selection.id : undefined,
        open: (id, trigger) => showDetail({ kind: 'official', id }, trigger), back
    });
    const library = useExtensionLibrary({
        selected: selection?.kind === 'library' ? selection.item : undefined,
        open: (item, trigger) => showDetail({ kind: 'library', item }, trigger),
        installed: item => {
            selectView('installed');
            showDetail({ kind: 'library', item });
        },
        beginPreview: trigger => {
            returnTo.current = trigger;
            setSelection(undefined);
            setError('');
            return ++importGeneration.current;
        },
        isCurrent: request => request === importGeneration.current,
        error, setError, back, getReturnFocus: () => detail.current
    });
    const coreId = selection?.kind === 'core' ? selection.id : undefined;
    const archiveOpen = selection?.kind === 'backup';
    const headingId = coreId ? 'core-extension-heading' : archiveOpen ? 'backup-history-heading'
        : official.detail?.headingId ?? library.detail?.headingId;

    return <div class="extensions" data-view={view} data-detail-open={headingId ? 'true' : undefined}>
        <div class="extensions__top">
            <nav class="extension-segments kx-segments" aria-label={t('Extension views')}>
                <button ref={installedButton} type="button" aria-pressed={view === 'installed'}
                    aria-label={t('Installed')} aria-describedby={official.count ? 'extension-update-description' : undefined}
                    onClick={() => selectView('installed')}>
                    {t('Installed')}
                    {official.count > 0 && <span id="extension-update-description" class="extension-update-count">
                        <span class="sr-only">{t('Available updates')} </span><span id="extension-update-count">{official.count}</span>
                    </span>}
                </button>
                <button ref={browseButton} type="button" aria-pressed={view === 'browse'}
                    onClick={() => selectView('browse')}>{t('Marketplace')}</button>
            </nav>
            {library.controls}
        </div>
        {library.notice}
        {error && <p class="extension-error" role="alert">{error}</p>}
        <div class="extensions__layout">
            <div class="extensions__list">
                {official.first && official.list}
                {view === 'installed' &&
                    <InstalledCoreExtensions model={model} selected={coreId}
                        onSelect={(id, trigger) => {
                            if (bundledPanels.page(id, runtime.graph)) openPage(id, trigger);
                            else showDetail({ kind: 'core', id }, trigger);
                        }} />}
                {!official.first && official.list}
                {view === 'installed' && library.installed}
                {view === 'browse' && <>
                    {library.browse}
                    <BackupHistoryEntry model={model} selected={archiveOpen}
                        onOpen={trigger => showDetail({ kind: 'backup' }, trigger)} />
                </>}
            </div>
            {headingId && <section class="kx-card extensions__detail" ref={detail} aria-labelledby={headingId} tabIndex={-1}>
                <button type="button" class="extensions__back link" onClick={back}>
                    <Icon name="back" size={16} /> {t('Back to extensions')}
                </button>
                {coreId && <CoreExtensionSettings runtime={runtime} key={coreId} id={coreId} model={model} sessions={sessions} control={control}
                    onOpenMesh={vaultSync && (trigger => openPage(syncExtensionId, trigger))}
                    onManageLocalFile={() => showDetail({ kind: 'core', id: localFilePanelId })}
                    onBrowse={() => {
                        selectView('browse');
                        requestAnimationFrame(() => browseButton.current?.focus());
                    }} />}
                {official.detail?.content}
                {library.detail?.content}
                {archiveOpen && <BackupHistory model={model} heading={archiveHeading} />}
            </section>}
        </div>
    </div>;
}
