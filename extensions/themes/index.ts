import type { PanelContribution } from 'app/extension-host/panel-contribution';
import { t } from 'app/i18n';
import { coreThemeExtensions } from './palettes';
import { CoreThemeSettings } from './theme-settings';
import manifest from './package.json';

export const themesPanel = {
    apiVersion: 1,
    extension: { id: 'core.themes', name: 'Themes', kind: 'theme', packageVersion: manifest.version },
    icon: 'sun',
    describe: () => coreThemeExtensions.map(extension => t(extension.name)).join(' · '),
    getSettings: () => CoreThemeSettings
} as const satisfies PanelContribution<Parameters<typeof CoreThemeSettings>[0]>;

export { coreThemeExtensions, CoreThemeSettings };
export { DirectoryBrowser, type DirectoryPreview } from './directory-browser';
export { ThemeSelect } from './theme';
export { ThemePackDetails } from './theme-pack-details';
export { canBrowseThemes, communityThemes, themePackImportEnabled, useCommunityThemes, useThemeStorageSync, useWorkspaceTheme } from './theme-runtime';
export { AppearanceExtensionThemes, themeSettingsError } from './theme-settings';
export { directoryThemeKey, installedThemes, readThemeFile } from './theme-store';
