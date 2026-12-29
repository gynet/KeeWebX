import { useRef, useState } from 'preact/hooks';
import { ActionRow, Card, IconTile } from 'ui-kit/components';
import { RuntimeInfo } from 'const/runtime-info';
import type { LibraryHost, LibraryViews } from 'app/extension-host/library-contribution';
import { PromptDialog } from 'app/prompt-dialog';
import { t } from 'app/i18n';
import { isThemePackCompatible, summarizeThemePack, type ThemePack } from 'extension-contract/theme-pack';
import { DirectoryBrowser, type DirectoryPreview } from './directory-browser';
import { ThemePackDetails } from './theme-pack-details';
import { canBrowseThemes, communityThemes, themePackImportEnabled, useCommunityThemes } from './theme-runtime';
import { themeSettingsError } from './theme-settings';
import { directoryThemeKey, installedThemes, readThemeFile } from './theme-store';

export type ThemePage = { key: string } | { preview: ThemePack | DirectoryPreview };
type Host = LibraryHost<ThemePage>;

function BrowseThemes({ host }: { host: Host }) {
    const upload = useRef<HTMLInputElement>(null);
    const choose = useRef<HTMLButtonElement>(null);
    const fileSelected = async (file?: File) => {
        if (!themePackImportEnabled || !file || !choose.current) return;
        const request = host.beginPreview(choose.current);
        try {
            const preview = await readThemeFile(file, RuntimeInfo.version);
            if (host.isCurrent(request)) host.open({ preview });
        } catch (error) {
            if (host.isCurrent(request)) host.setError(themeSettingsError(error));
        }
    };
    return <>
        <DirectoryBrowser beginPreview={host.beginPreview} onPreview={(preview, request) => {
            if (host.isCurrent(request)) host.open({ preview });
        }} />
        {themePackImportEnabled && <section class="kx-card extensions__import" aria-labelledby="local-theme-heading">
            <IconTile name="file-lock" size={21} />
            <h2 id="local-theme-heading">{t('Install from a file')}</h2>
            <p class="muted">{t('Preview a KeeWebX theme pack before installing it.')}</p>
            <input ref={upload} type="file" hidden accept=".json,application/json"
                aria-label={t('Theme pack file')} onChange={event => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = '';
                    void fileSelected(file);
                }} />
            <button ref={choose} type="button" class="pill pill--primary"
                onClick={() => upload.current?.click()}>{t('Choose theme file')}</button>
        </section>}
    </>;
}

export function useThemeLibrary(host: Host, official: { active: boolean; clear(): Promise<void> }): LibraryViews {
    const state = useCommunityThemes();
    const [removing, setRemoving] = useState<ThemePage>();
    const installed = installedThemes(state);
    const visible = installed.length > 0 || (state.paused && canBrowseThemes());
    const { selected } = host;
    const current = selected && 'key' in selected ? installed.find(item => item.key === selected.key) : undefined;
    const incoming = selected && 'preview' in selected ? selected.preview : undefined;
    const catalog = incoming && 'entry' in incoming ? incoming : undefined;
    const pack = incoming ? ('entry' in incoming ? incoming.pack : incoming) : current?.pack;
    // A signed directory and an imported file can legitimately use the same ID.
    const key = catalog ? directoryThemeKey(catalog.pack.id) : current?.key ?? pack?.id;
    const handle = async (action: () => void | Promise<void>) => {
        try {
            await action();
            host.setError('');
        } catch (error) { host.setError(themeSettingsError(error)); }
    };

    const views: LibraryViews = {
        controls: visible && <button type="button" class="pill extensions__pause"
            onClick={() => handle(() => communityThemes.pause(!state.paused))}>
            {state.paused ? t('Resume community extensions') : t('Pause community extensions')}
        </button>,
        notice: visible && state.paused && <p class="extensions__notice" role="status">{t('Community extensions are paused.')}</p>,
        installed: installed.length > 0 && <section aria-labelledby="community-themes-heading">
            <h2 id="community-themes-heading" class="group-title">{t('Community themes')}</h2>
            <Card class="extension-list">
                {installed.map(item => <ActionRow key={item.key} icon="sun"
                    label={item.pack.name} meta={'v' + item.pack.version} detail={item.pack.author}
                    aria-pressed={current?.key === item.key}
                    onClick={event => host.open({ key: item.key }, event.currentTarget)}>
                    {item.withdrawn ? <small class="extension-label">{t('Withdrawn')}</small>
                        : state.selection?.packId === item.key && !official.active && !state.paused &&
                            isThemePackCompatible(item.pack, RuntimeInfo.version) && <small class="extension-label">{t('Applied')}</small>}
                </ActionRow>)}
            </Card>
        </section>,
        browse: <BrowseThemes host={host} />
    };
    if (!pack || !key) return views;
    const summary = summarizeThemePack(pack, RuntimeInfo.version, installed.find(item => item.key === key)?.pack);
    const pair = state.selection?.packId === key ? state.selection.pairId : undefined;
    views.detail = {
        headingId: 'theme-pack-heading',
        content: <>
            <ThemePackDetails key={key + '/' + pack.version} pack={pack}
                publisher={catalog?.entry.publisher ?? current?.entry?.publisher}
                compatible={summary.compatible}
                withdrawn={current?.withdrawn ?? (!!catalog && state.directory.withdrawn.includes(catalog.entry.sha256))}
                defaultPair={pair} activePair={state.paused || official.active ? undefined : pair}
                paused={state.paused} incoming={!!incoming} installedVersion={summary.installedVersion}
                onCancel={host.back}
                onInstall={pairId => handle(async () => {
                    if (catalog) communityThemes.installDirectory(pack, catalog.entry, catalog.directory, pairId);
                    else communityThemes.install(pack, pairId);
                    if (pairId) await official.clear();
                    host.installed({ key });
                })}
                onApply={pairId => handle(async () => {
                    communityThemes.select({ packId: key, pairId });
                    await official.clear();
                })}
                onDisable={() => handle(() => communityThemes.select(null))}
                onRemove={() => setRemoving(selected)} />
            {removing && removing === selected && <PromptDialog title={t('Remove theme pack?')} icon="trash" confirmLabel={t('Remove')}
                cancel={() => setRemoving(undefined)} getReturnFocus={host.getReturnFocus}
                confirm={() => handle(() => {
                    communityThemes.remove(key);
                    setRemoving(undefined);
                    host.back();
                })}>
                <p>{t('Remove {} from this browser?', pack.name)}</p>
                {host.error && <p class="extension-error" role="alert">{host.error}</p>}
            </PromptDialog>}
        </>
    };
    return views;
}
