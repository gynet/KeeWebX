import { h } from 'preact';
import { setOfficialTheme, useOfficialPacks } from './official-runtime';
import type { AppModel } from 'models/app-model';
import { RuntimeInfo } from 'const/runtime-info';
import { t } from '../i18n';
import { connectPanel, type BrowserConnectionControl, type ExtensionSessionsApi } from '@keewebx/connect';
import { languagesPanel } from '@keewebx/languages';
import { useLanguagePacks } from './language-packs';
import { linkedFilePanel } from '@keewebx/linked-local-file';
import { themesPanel, ThemeAppearance, useThemeLibrary, type ThemePage } from '@keewebx/themes';
import { webDavPanel } from '@keewebx/webdav';
import { bindPanel, createPanelRegistry } from './panel-contribution';
import type { SyncVaultTarget } from './sync-contribution';
import { vaultSync } from './vault-sync';

export interface PanelContext {
    model: AppModel;
    syncTarget?: SyncVaultTarget;
    sessions?: ExtensionSessionsApi;
    control: BrowserConnectionControl;
    onBrowse(): void;
    onManageLocalFile(): void;
}

const sync = vaultSync;
const bind = bindPanel<PanelContext>();
const workspace = ({ model }: PanelContext) => ({ model });

export function bundledVersion(version: string) {
    return 'v' + version + ' · ' + t('Bundled with KeeWebX {}', RuntimeInfo.version);
}

// Explicit imports preserve the standalone build and the optional Mesh build flag.
// Each adapter selects the props its settings component actually needs.
export const bundledPanels = createPanelRegistry([
    bind(webDavPanel, workspace),
    bind(linkedFilePanel, workspace),
    ...(sync ? [bind(sync, ({ model, onManageLocalFile, syncTarget }) => ({
        model, onManageLocalFile, versionLabel: bundledVersion(sync.extension.packageVersion), target: syncTarget
    }))] : []),
    bind(connectPanel, ({ model, sessions, control }) => ({ model, sessions, control })),
    bind(themesPanel, ({ onBrowse }) => ({ onBrowse })),
    bind({ ...languagesPanel, getSettings: () => LanguagePreference }, () => ({ id: 'extension-locale' }))
]);

export type CoreExtensionId = typeof bundledPanels.entries[number]['id'];

// The directory owns navigation. Only its bundled provider knows how to read an item.
export type LibraryItem = ThemePage;
export function useExtensionLibrary(host: Parameters<typeof useThemeLibrary>[0]) {
    const { state } = useOfficialPacks();
    return useThemeLibrary(host, { active: !!state.themeId, clear: () => setOfficialTheme(null) });
}
export function LanguagePreference({ id }: { id?: string }) {
    return h(languagesPanel.getSettings(), { id, packs: useLanguagePacks() });
}
export function AppearanceSettings({ onBrowse }: { onBrowse(trigger: HTMLButtonElement): void }) {
    const { state } = useOfficialPacks();
    const choices = state.installed.flatMap(({ enabled, pack }) =>
        enabled && pack.kind === 'theme' ? [{ id: pack.id, name: pack.name }] : []);
    return h(ThemeAppearance, { onBrowse, official: {
        choices, selected: state.themeId, select: setOfficialTheme
    } });
}
export const localFilePanelId = linkedFilePanel.extension.id;
