import type { PanelContribution } from 'app/extension-host/panel-contribution';
import { t } from 'app/i18n';
import { coreThemeExtensions } from './palettes';
import { CoreThemeSettings } from './theme-settings';
import manifest from './package.json';
import { theme } from './theme';
import { communityThemes } from './theme-runtime';

export const themeMigration = {
    pending: () => communityThemes.state().selection ? undefined : theme.pendingPack(),
    finish: theme.finishMigration
};

export const themesPanel = {
    apiVersion: 1,
    extension: { id: 'core.themes', name: 'Themes', kind: 'theme', packageVersion: manifest.version },
    icon: 'sun',
    describe: () => coreThemeExtensions.map(extension => t(extension.name)).join(' · '),
    getSettings: () => CoreThemeSettings
} as const satisfies PanelContribution<Parameters<typeof CoreThemeSettings>[0]>;

export { coreThemeExtensions, CoreThemeSettings };
export { useThemeLibrary, type ThemePage } from './theme-library';
export { useThemeStorageSync, useWorkspaceTheme } from './theme-runtime';
export { ThemeAppearance } from './theme-settings';
