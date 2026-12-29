import { useEffect, useState } from 'preact/hooks';
import { storageKey } from 'comp/settings/storage-namespace';
import { RuntimeInfo } from 'const/runtime-info';
import type { ThemePair } from 'extension-contract/theme-pack';
import { useThemeMode } from './theme';
import { communityPaletteTokens } from './palette-controller';
import { themeDirectoryAvailable } from './theme-directory-client';
import { createThemeStore, directoryPreferencesKey, selectedTheme } from './theme-store';

declare const __KW_THEME_PACK_IMPORT__: boolean;

export const themePackImportEnabled = typeof __KW_THEME_PACK_IMPORT__ !== 'undefined' && __KW_THEME_PACK_IMPORT__;
export const canBrowseThemes = () => themePackImportEnabled || themeDirectoryAvailable();

const key = storageKey('communityThemes');
export const communityThemes = createThemeStore({
    getItem: name => localStorage.getItem(name),
    setItem: (name, value) => localStorage.setItem(name, value)
}, key, RuntimeInfo.version);

export function useCommunityThemes() {
    const [state, setState] = useState(communityThemes.state);
    useEffect(() => {
        const sync = () => setState(communityThemes.state());
        const unsubscribe = communityThemes.subscribe(sync);
        sync();
        return unsubscribe;
    }, []);
    return state;
}

export function useThemeStorageSync() {
    useEffect(() => {
        const sync = (event: StorageEvent) => {
            if (event.key === key || event.key === directoryPreferencesKey(key) || event.key === null) communityThemes.refresh();
        };
        window.addEventListener('storage', sync);
        return () => window.removeEventListener('storage', sync);
    }, []);
}

function useMediaMatch(query: string): boolean {
    const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
    useEffect(() => {
        const media = window.matchMedia(query);
        const refresh = () => setMatches(media.matches);
        media.addEventListener('change', refresh);
        refresh();
        return () => media.removeEventListener('change', refresh);
    }, [query]);
    return matches;
}

export function communityThemeStyle(pair: ThemePair, mode: 'light' | 'dark') {
    return { colorScheme: mode, ...Object.fromEntries(Object.entries(communityPaletteTokens(pair[mode]))
        .map(([name, color]) => [`--kx-${name}`, color])) };
}

// Only the verified official high-contrast pack can request opaque controls.
// These tokens stay on the workspace and never change the root palette.
const contrastTokens = {
    '--kx-divider': 'var(--kx-line)', '--kx-track': 'var(--kx-sub)',
    '--kx-glass-base': 'var(--kx-sub)', '--kx-glass-rim': 'var(--kx-line)',
    '--kx-glass-glint': 'transparent', '--kx-glass-reflection': 'transparent',
    '--kx-glass-tint-strength': '0%', '--kx-glass-shadow': 'none'
};

export function useWorkspaceTheme(official?: { id: string; pair: ThemePair }) {
    const community = useCommunityThemes();
    const pair = official?.pair ?? selectedTheme(community, RuntimeInfo.version);
    const { resolved } = useThemeMode();
    const forced = useMediaMatch('(forced-colors: active)');
    if (!pair || forced) return;
    const style = communityThemeStyle(pair, resolved);
    return official?.id === 'official.theme.contrast' ? { ...style, ...contrastTokens } : style;
}
