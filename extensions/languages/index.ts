import type { PanelContribution } from 'app/extension-host/panel-contribution';
import { availableLanguages } from 'app/i18n';
import { LanguagePreference } from './language-preference';
import manifest from './package.json';

export const languagesPanel = {
    apiVersion: 1,
    extension: { id: 'core.languages', name: 'Languages', kind: 'language', packageVersion: manifest.version },
    icon: 'language',
    describe: () => availableLanguages().map(language => language.name).join(' · '),
    getSettings: () => LanguagePreference
} as const satisfies PanelContribution<Parameters<typeof LanguagePreference>[0]>;

export { LanguagePreference };
