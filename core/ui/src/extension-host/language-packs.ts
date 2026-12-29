import { useEffect, useState } from 'preact/hooks';
import { usePreferences } from '../app-preferences';
import { availableLanguages, currentLocale } from '../i18n';
import { errorMessage } from './official-errors';
import { useAppearancePacks } from './appearance-packs';

function browserLocale(locales: string[]) {
    for (const preference of navigator.languages) {
        const tag = preference.toLowerCase();
        const language = tag.split('-')[0];
        const match = locales.find(locale => locale.toLowerCase() === tag)
            ?? locales.find(locale => locale.toLowerCase().split('-')[0] === language);
        if (match) return match;
    }
}

// Only expose language choices and their specific actions to the bundled selector.
export function useLanguagePacks() {
    const settings = usePreferences();
    const packs = useAppearancePacks('language');
    const { state, registry, pending } = packs;
    const [followBrowser, setFollowBrowser] = useState(false);
    const local = availableLanguages().map(language => language.locale);
    const choices = packs.choices.flatMap(({ id, locale, name, action }) =>
        locale && action && !local.includes(locale) ? [{ id, name, locale, action }] : []);

    const select = (locale: string) => {
        packs.clearError();
        setFollowBrowser(!locale && state.configured);
        if (!locale || local.includes(locale)) {
            settings.locale = locale || null;
            return;
        }
        const choice = choices.find(item => item.locale === locale);
        if (choice) void packs.select(choice.id);
    };

    // Only a deliberate switch to Browser language may fetch a missing pack.
    // Wait for the catalog, skip disabled packs and keep the preference null.
    useEffect(() => {
        if (!followBrowser || !state.ready || state.busy || registry.state.busy) return;
        setFollowBrowser(false);
        if (settings.locale !== null) return;
        const downloads = choices.filter(item => item.action === 'install');
        const match = browserLocale([...local, ...downloads.map(item => item.locale)]);
        const choice = downloads.find(item => item.locale === match);
        if (choice) void packs.select(choice.id, false);
    }, [followBrowser, state]);

    const failure = packs.error || (!state.catalog.length && state.error);
    return {
        choices, pending, select, busy: state.busy,
        value: settings.locale ? currentLocale() : '',
        error: failure ? errorMessage(failure) : undefined,
        refresh: () => {
            packs.clearError();
            setFollowBrowser(settings.locale === null);
            void registry.refresh();
        }
    };
}
