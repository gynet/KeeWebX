import { useLayoutEffect, useState } from 'preact/hooks';
import { RuntimeInfo } from 'const/runtime-info';
import { AppSettingsModel } from 'models/app-settings-model';
import { themeMigration } from '@keewebx/themes';
import { languages } from '@keewebx/languages/catalog';
import { currentLocale } from '../i18n';
import { SettingsStore } from 'comp/settings/settings-store';
import { formerLanguage } from './language-migration';
import { replaceInstalledLanguages } from './bundled-languages';
import { OfficialRegistry } from './official-registry';

declare const __KW_OFFICIAL_PACK_KEYS__: Record<string, string>;

// Only the host sees settings and the registry. Downloaded packs are plain data.
const roots = new Map(Object.entries(typeof __KW_OFFICIAL_PACK_KEYS__ === 'undefined' ? {} : __KW_OFFICIAL_PACK_KEYS__));
// The browser preference stays null when a user uninstalls a pack. Mark a
// completed migration once so a later launch respects that explicit removal.
const migrationKey = 'language-packs-migrated';
let migrated = false;
function languageToRestore() {
    if (!migrated) return formerLanguage(AppSettingsModel.locale, navigator.languages, registry.state.installed);
}
const createRegistry = (): OfficialRegistry => new OfficialRegistry({
    roots, hostVersion: RuntimeInfo.version, bundledLocales: languages.map(item => item.locale), languageToRestore, themeMigration
});
let registry = createRegistry();

function publishLanguages() {
    const state = registry.state;
    if (!state.ready) return;
    if (!migrated && state.configured && !state.error && !languageToRestore()) {
        migrated = true;
        void SettingsStore.save(migrationKey, true);
    }
    const removed = replaceInstalledLanguages(state.installed.flatMap(({ enabled, pack }) =>
        enabled && pack.kind === 'language' ? [pack.data] : []));
    // Do not turn a browser-following choice into a fixed one on uninstall.
    if (AppSettingsModel.locale && removed.includes(AppSettingsModel.locale)) AppSettingsModel.locale = 'en-US';
}

/** Only the primary app instance starts storage listeners and automatic checks. */
export function usePackRuntime() {
    useLayoutEffect(() => {
        try { migrated = SettingsStore.readStored(migrationKey) === true; } catch { /* Storage may be unavailable. */ }
        const unsubscribe = registry.subscribe(publishLanguages);
        void registry.start();
        return () => {
            unsubscribe();
            registry.dispose();
            // A different tab can own the app while this document is suspended.
            // On return, re-verify persistent packs before presenting them again.
            replaceInstalledLanguages([]);
            registry = createRegistry();
        };
    }, []);
    const { state } = useOfficialPacks();
    const theme = state.installed.find(item => item.enabled && item.pack.id === state.themeId)?.pack;
    return theme?.kind === 'theme' ? { id: theme.id, pair: theme.data.contributes[0] } : undefined;
}

export function useOfficialPacks() {
    const [, render] = useState(0);
    useLayoutEffect(() => registry.subscribe(() => render(n => n + 1)), []);
    const state = registry.state;
    const activeId = (kind: 'language' | 'theme') => kind === 'theme' ? state.themeId :
        state.installed.find(({ enabled, pack }) =>
            enabled && pack.kind === 'language' && pack.data.locale === currentLocale())?.pack.id;
    const apply = async (id: string) => {
        const pack = registry.state.installed.find(item => item.pack.id === id && item.enabled)?.pack;
        if (pack?.kind === 'language') AppSettingsModel.locale = pack.data.locale;
        if (pack?.kind === 'theme') await registry.selectTheme(id);
    };
    return { state, registry, apply, activeId };
}

// Keep the previous local palette as a fallback. The official selection has
// priority until the registry confirms a switch to a local or built-in theme.
export async function setOfficialTheme(id: string | null) {
    if (registry.state.pendingThemeId || registry.state.themeId !== (id ?? undefined)) await registry.selectTheme(id);
    if (registry.state.themeId !== (id ?? undefined)) throw new Error('Theme selection was not saved');
}
