import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { RuntimeInfo } from 'const/runtime-info';
import { compareExtensionVersions } from 'extension-contract/versions';
import { usePreferences } from '../app-preferences';
import { availableLanguages, currentLocale } from '../i18n';
import { errorMessage } from './official-errors';
import type { OfficialRegistryState } from './official-registry';
import { useOfficialPacks } from './official-runtime';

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
    const { state, registry, apply } = useOfficialPacks();
    const [pending, setPending] = useState('');
    const [followBrowser, setFollowBrowser] = useState(false);
    const [error, setError] = useState<OfficialRegistryState['error']>();
    const mounted = useRef(true);
    useLayoutEffect(() => () => { mounted.current = false; }, []);
    useEffect(() => {
        if (state.configured && state.ready) void registry.refreshIfStale();
    }, [registry, state.configured, state.ready]);

    const local = availableLanguages().map(language => language.locale);
    const known = new Set(local);
    const choices = state.installed.flatMap(({ pack, enabled }) => {
        if (enabled || pack.kind !== 'language' || known.has(pack.data.locale)) return [];
        known.add(pack.data.locale);
        return [{ id: pack.id, name: pack.name, locale: pack.data.locale, installed: true, incompatible: false }];
    });
    for (const { id, name, locale, minHostVersion } of state.catalog) {
        if (!locale || known.has(locale)) continue;
        const incompatible = !!minHostVersion && compareExtensionVersions(RuntimeInfo.version, minHostVersion) < 0;
        choices.push({ id, name, locale, incompatible, installed: false });
    }

    const select = async (locale: string, follow = false) => {
        setError(undefined);
        setFollowBrowser(!locale && state.configured);
        if (!locale || local.includes(locale)) {
            settings.locale = locale || null;
            return;
        }
        const choice = choices.find(item => item.locale === locale);
        if (!choice || choice.incompatible || registry.state.busy) return;
        setPending(choice.name);
        if (choice.installed) await registry.setEnabled(choice.id, true);
        else await registry.install(choice.id);
        // An in-flight request may finish after navigation or a new tab takes over.
        if (!mounted.current) return;
        if (registry.state.error) setError(registry.state.error);
        else if (!follow) await apply(choice.id);
        setPending('');
    };

    // Only a deliberate switch to Browser language may fetch a missing pack.
    // Wait for the catalog, skip disabled packs and keep the preference null.
    useEffect(() => {
        if (!followBrowser || !state.ready || state.busy || registry.state.busy) return;
        setFollowBrowser(false);
        if (settings.locale !== null) return;
        const downloads = choices.filter(item => !item.installed && !item.incompatible);
        const match = browserLocale([...local, ...downloads.map(item => item.locale)]);
        if (match && !local.includes(match)) void select(match, true);
    }, [followBrowser, state]);

    const failure = error || (!state.catalog.length && state.error);
    return {
        choices, pending, select, busy: state.busy,
        value: settings.locale ? currentLocale() : '',
        error: failure ? errorMessage(failure) : undefined,
        refresh: () => {
            setError(undefined);
            setFollowBrowser(settings.locale === null);
            void registry.refresh();
        }
    };
}
