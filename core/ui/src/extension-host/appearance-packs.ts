import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { RuntimeInfo } from 'const/runtime-info';
import { compareExtensionVersions } from 'extension-contract/versions';
import { errorMessage } from './official-errors';
import type { OfficialRegistryState } from './official-registry';
import { setOfficialTheme, useOfficialPacks } from './official-runtime';

type Choice = {
    id: string;
    name: string;
    locale?: string;
    action?: 'install' | 'enable' | 'incompatible';
};

// The two Appearance selectors share the verified catalog and the same
// install / enable / apply sequence. Local choices remain usable offline.
export function useAppearancePacks(kind: 'language' | 'theme') {
    const { state, registry, apply } = useOfficialPacks();
    const [pending, setPending] = useState('');
    const [error, setError] = useState<OfficialRegistryState['error']>();
    const mounted = useRef(true);
    useLayoutEffect(() => () => { mounted.current = false; }, []);
    useEffect(() => {
        if (state.configured && state.ready) void registry.refreshIfStale();
    }, [registry, state.configured, state.ready]);

    const choices: Choice[] = [];
    for (const { pack, enabled } of state.installed) {
        if (pack.kind !== kind) continue;
        choices.push({ id: pack.id, name: pack.name, locale: pack.kind === 'language' ? pack.data.locale : undefined,
            action: enabled ? undefined : 'enable' });
    }
    for (const entry of state.catalog) {
        if (entry.kind !== kind || choices.some(item => item.id === entry.id || entry.locale && item.locale === entry.locale)) continue;
        const { id, name, locale, minHostVersion } = entry;
        const incompatible = minHostVersion && compareExtensionVersions(RuntimeInfo.version, minHostVersion) < 0;
        choices.push({ id, name, locale, action: incompatible ? 'incompatible' : 'install' });
    }

    const select = async (id: string, activate = true) => {
        const choice = choices.find(item => item.id === id);
        if (!choice || choice.action === 'incompatible' || registry.state.busy) return;
        setPending(choice.name);
        setError(undefined);
        try {
            if (choice.action === 'enable') await registry.setEnabled(id, true);
            if (choice.action === 'install') await registry.install(id);
            // Navigation or a handoff to another tab can finish before a download.
            if (!mounted.current) return;
            if (choice.action && registry.state.error) setError(registry.state.error);
            else if (kind === 'theme') await setOfficialTheme(id);
            else if (activate) await apply(id);
        } catch {
            if (mounted.current) setError(registry.state.error ?? 'storage');
        } finally {
            if (mounted.current) setPending('');
        }
    };
    const clearError = () => setError(undefined);
    return { state, registry, choices, pending, select, error, clearError };
}

export function useThemePacks() {
    const { state, choices, pending, select, error, clearError } = useAppearancePacks('theme');
    return {
        choices, pending, busy: state.busy, selected: state.themeId ?? state.pendingThemeId,
        error: error && errorMessage(error),
        select(id: string | null) {
            clearError();
            return id === null ? setOfficialTheme(null) : select(id);
        }
    };
}
