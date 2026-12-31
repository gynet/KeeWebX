import { h } from 'preact';
import { useMemo } from 'preact/hooks';
import { setOfficialTheme, useOfficialPacks } from './official-runtime';
import type { AppModel } from 'models/app-model';
import { RuntimeInfo } from 'const/runtime-info';
import { t } from '../i18n';
import { ConnectAutofillPanel, connectPanel, connectMeshAccess, type ConnectMeshAccess, type BrowserConnectionControl, type ExtensionSessionsApi } from '@keewebx/connect';
import { languagesPanel } from '@keewebx/languages';
import { useThemePacks } from './appearance-packs';
import { useLanguagePacks } from './language-packs';
import { linkedFilePanel } from '@keewebx/linked-local-file';
import { themesPanel, ThemeAppearance, useThemeLibrary, type ThemePage } from '@keewebx/themes';
import { webDavPanel } from '@keewebx/webdav';
import { bindPanel, createPanelRegistry, type DependencyResolution } from './panel-contribution';
import type { ConnectOptIn, SyncVaultTarget } from './sync-contribution';
import { useWithdrawnCopies, vaultSync } from './vault-sync';
import { canSyncVault } from '../vault-sync-host';

export interface PanelRuntime {
    readonly graph: DependencyResolution;
    readonly connectMesh: ConnectMeshAccess;
}

export interface PanelContext {
    runtime: PanelRuntime;
    onOpenConnect?: () => void;
    onOpenMesh?: (trigger: HTMLButtonElement) => void;
    model: AppModel;
    syncTarget?: SyncVaultTarget;
    sessions?: ExtensionSessionsApi;
    control: BrowserConnectionControl;
    onBrowse(): void;
    onManageLocalFile(): void;
}

const sync = vaultSync;
const bind = bindPanel<PanelContext>();
declare const __KW_CONNECT_MESH_BETA__: boolean;

// A missing provider, a failed startup or a pending membership read is not an opt-out.
function connectOptIn({ runtime, control, onOpenConnect }: PanelContext): ConnectOptIn | undefined {
    if (typeof __KW_CONNECT_MESH_BETA__ === 'undefined' || !__KW_CONNECT_MESH_BETA__ ||
        location.origin !== 'https://beta.keewebx.app' || window.top !== window ||
        !sync?.openAutofill || !onOpenConnect || !control.setMeshAutofill || control.error ||
        runtime.connectMesh.status !== 'ready' || control.meshAutofill === undefined ||
        (control.enabled && control.meshAutofill)) return;
    const disabled = control.enabled ? 'autofill' : control.meshAutofill ? 'connections' : 'both';
    return { disabled, openSettings: onOpenConnect };
}

// Connect shows the same restricted rows without mounting a second pairing flow.
// These are presentation hints only. Mesh rechecks ownership and saved state on every grant.
function ConnectDevices({ model, mesh }: { model: AppModel; mesh: ConnectMeshAccess }) {
    const withdrawn = useWithdrawnCopies(model);
    const vaults = model.files.filter(file => canSyncVault(model, file) && !withdrawn.ids.has(file.id) &&
        !(withdrawn.loading && model.fileInfos.get(file.id)?.shareSource)).map(file => {
        const info = model.fileInfos.get(file.id);
        return { file, owned: !!info && !info.shareSource };
    });
    return h(ConnectAutofillPanel, { model, mesh, sync, vaults });
}

const workspace = ({ model }: PanelContext) => ({ model });

export function bundledVersion(version: string) {
    return 'v' + version + ' · ' + t('Bundled with KeeWebX {}', RuntimeInfo.version);
}

// Explicit imports preserve the standalone build and the optional Mesh build flag.
// Each adapter selects the props its settings component actually needs.
export const bundledPanels = createPanelRegistry([
    bind(webDavPanel, workspace),
    bind(linkedFilePanel, workspace),
    ...(sync ? [bind(sync, context => {
        const { model, onManageLocalFile, syncTarget, runtime, control } = context;
        return {
            connectOptIn: connectOptIn(context),
            autofill: control.enabled && control.meshAutofill && sync.openAutofill ?
                props => h(ConnectAutofillPanel, { ...props, model, sync, mesh: runtime.connectMesh }) : undefined,
            model, onManageLocalFile, versionLabel: bundledVersion(sync.extension.packageVersion), target: syncTarget
        };
    })] : []),
    bind(connectPanel, ({ model, sessions, control, runtime, onOpenMesh }) => ({
        model, sessions, control, mesh: runtime.connectMesh.status, onOpenMesh,
        browsers: control.enabled && control.meshAutofill && sync?.openAutofill && runtime.connectMesh.status === 'ready'
            ? h(ConnectDevices, { model, mesh: runtime.connectMesh }) : undefined
    })),
    bind(themesPanel, ({ onBrowse }) => ({ onBrowse })),
    bind({ ...languagesPanel, getSettings: () => LanguagePreference }, () => ({ id: 'extension-locale' }))
]);

// Resolve the build flag once. Pausing Mesh changes the graph, never the order of hooks.
const useSyncDependency = sync?.useDependency ?? (() => undefined);
export function usePanelRuntime(model: AppModel): PanelRuntime {
    const state = useSyncDependency(model);
    const enabled = state?.enabled;
    const graph = useMemo(() => bundledPanels.resolve(id => id !== sync?.extension.id || enabled !== false), [enabled]);
    return { graph, connectMesh: connectMeshAccess(graph, state) };
}

export type CoreExtensionId = typeof bundledPanels.entries[number]['id'];

// The directory owns navigation. Only its bundled provider knows how to read an item.
export type LibraryItem = ThemePage;
export function useExtensionLibrary(host: Parameters<typeof useThemeLibrary>[0]) {
    const { state } = useOfficialPacks();
    return useThemeLibrary(host, { active: !!(state.themeId || state.pendingThemeId), clear: () => setOfficialTheme(null) });
}
export function LanguagePreference({ id }: { id?: string }) {
    return h(languagesPanel.getSettings(), { id, packs: useLanguagePacks() });
}
export function AppearanceSettings({ onBrowse }: { onBrowse(trigger: HTMLButtonElement): void }) {
    return h(ThemeAppearance, { onBrowse, official: useThemePacks() });
}
export const connectPanelId = connectPanel.extension.id;
export const localFilePanelId = linkedFilePanel.extension.id;
