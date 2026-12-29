import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Icon } from 'ui-kit/mark';
import { CoreExtensionSettings, InstalledCoreExtensions, type CoreExtensionId, type ExtensionRoute } from './installed-core';
import { bundledPanels, localFilePanelId, useExtensionLibrary, type LibraryItem, type PanelContext } from './bundled-panels';
import { t } from '../i18n';
import { BackupHistory, BackupHistoryEntry } from '@keewebx/backup-history';
import './extension-manager.css';

type View = 'installed' | 'browse';
type Selection = { kind: 'core'; id: CoreExtensionId } | { kind: 'library'; item: LibraryItem } | { kind: 'backup' };

interface ManagerProps extends Pick<PanelContext, 'model' | 'sessions' | 'control'> {
    initialRoute: ExtensionRoute;
    pageTitle: { current: HTMLHeadingElement | null };
    onOpenPage(id: CoreExtensionId, trigger: HTMLButtonElement): void;
}

export function ExtensionManager({ model, initialRoute, sessions, control, pageTitle, onOpenPage }: ManagerProps) {
    const [view, setView] = useState<View>(initialRoute === 'browse' ? 'browse' : 'installed');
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

    const selectView = (next: View) => {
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
    const back = () => {
        importGeneration.current++;
        setSelection(undefined);
        setError('');
        requestAnimationFrame(() => {
            const target = returnTo.current;
            (target?.isConnected ? target : view === 'browse' ? browseButton.current : installedButton.current)?.focus();
        });
    };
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
    const headingId = coreId ? 'core-extension-heading' : archiveOpen ? 'backup-history-heading' : library.detail?.headingId;

    return <div class="extensions" data-view={view} data-detail-open={headingId ? 'true' : undefined}>
        <div class="extensions__top">
            <nav class="extension-segments kx-segments" aria-label={t('Extension views')}>
                <button ref={installedButton} type="button" aria-pressed={view === 'installed'}
                    onClick={() => selectView('installed')}>{t('Installed')}</button>
                <button ref={browseButton} type="button" aria-pressed={view === 'browse'}
                    onClick={() => selectView('browse')}>{t('Browse')}</button>
            </nav>
            {library.controls}
        </div>
        {library.notice}
        {error && <p class="extension-error" role="alert">{error}</p>}
        <div class="extensions__layout">
            <div class="extensions__list">
                {view === 'installed' ? <>
                    <InstalledCoreExtensions model={model} selected={coreId}
                        onSelect={(id, trigger) => {
                            if (bundledPanels.page(id)) onOpenPage(id, trigger);
                            else showDetail({ kind: 'core', id }, trigger);
                        }} />
                    {library.installed}
                </> : <>
                    {library.browse}
                    <BackupHistoryEntry model={model} selected={archiveOpen}
                        onOpen={trigger => showDetail({ kind: 'backup' }, trigger)} />
                    <p class="extensions__empty muted">{t('No additional extensions available.')}</p>
                </>}
            </div>
            {headingId && <section class="kx-card extensions__detail" ref={detail} aria-labelledby={headingId} tabIndex={-1}>
                <button type="button" class="extensions__back link" onClick={back}>
                    <Icon name="back" size={16} /> {t('Back to extensions')}
                </button>
                {coreId && <CoreExtensionSettings key={coreId} id={coreId} model={model} sessions={sessions} control={control}
                    onManageLocalFile={() => showDetail({ kind: 'core', id: localFilePanelId })}
                    onBrowse={() => {
                        selectView('browse');
                        requestAnimationFrame(() => browseButton.current?.focus());
                    }} />}
                {library.detail?.content}
                {archiveOpen && <BackupHistory model={model} heading={archiveHeading} />}
            </section>}
        </div>
    </div>;
}
