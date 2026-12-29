import { coreThemeExtensions, createPaletteCatalog, type PaletteTones } from './palettes';
import { contrastRatio, mixHex, themeBoundary, type ThemeColors } from 'extension-contract/theme-pack';

export const { palettes, pairs: palettePairs } = createPaletteCatalog(coreThemeExtensions);
export type PaletteId = keyof typeof palettes;
export type PalettePair = keyof typeof palettePairs;
export type PaletteChoice = PaletteId | 'system';
const own = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);
export const paletteChoice = (value: string | null): PaletteChoice => value && own(palettes, value) ? value as PaletteId : 'system';
export const palettePair = (value: string | null): PalettePair => value && own(palettePairs, value) ? value as PalettePair : 'default';
function colorsToTokens({ bg, text, muted, accent, accentText, error }: ThemeColors, highContrast = false, tones?: PaletteTones) {
    const secondary = tones ?? {
        side: mixHex(bg, text, 0.025), sub: mixHex(bg, text, 0.045), line: mixHex(bg, text, highContrast ? 0.5 : 0.18),
        sel: mixHex(bg, accent, highContrast ? 0.08 : 0.13), ok: accent, warn: text
    };
    return { bg, text, muted, acc: accent, 'acc-text': accentText, error, ...secondary };
}

export function paletteTokens(id: PaletteId): Record<string, string> {
    const { colors, highContrast, tones } = palettes[id];
    const [bg, text, muted, accent, accentText, error] = colors;
    return colorsToTokens({ bg, text, muted, accent, accentText, error }, highContrast, tones);
}

export function communityPaletteTokens(colors: ThemeColors) {
    const tokens = colorsToTokens(colors);
    const link = [tokens.bg, tokens.side, tokens.sub, tokens.sel]
        .every(background => contrastRatio(tokens.acc, background) >= 4.5) ? tokens.acc : tokens.text;
    return { ...tokens, link, line: themeBoundary(colors) };
}

// Only retain identifiers for the retired palettes. Their colors come from
// signed packs, and never style unlock or permission prompts.
const formerPairs = [
    ['solarized', 'sd', 'sl'], ['blue', 'fb', 'bl'], ['brown', 'db', 'lb'],
    ['terminal', 'te', 'lt'], ['contrast', 'dc', 'hc']
] as const;

export function readPalettePreference(saved: string | null, pair: string | null, classic: string | null) {
    let auto = false;
    if (saved === null && classic) {
        try {
            const settings = JSON.parse(classic);
            saved = settings?.theme === 'macdark' ? 'dark' : settings?.theme === 'wh' ? 'light' : settings?.theme;
            auto = settings?.autoSwitchTheme === true;
        } catch { /* Leave damaged legacy settings untouched. */ }
    }
    const match = formerPairs.find(([name, dark, light]) =>
        saved === 'system' ? name === pair : saved === dark || saved === light);
    const choice: PaletteChoice = auto || saved === 'system' ? 'system' :
        match ? (match[1] === saved ? 'dark' : 'light') : paletteChoice(saved);
    return { choice, pack: match && 'official.theme.' + match[0] };
}

export function createPaletteController(key: string, pairKey: string, classicSettingsKey: string) {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const read = (name: string) => { try { return localStorage.getItem(name); } catch { return null; } };
    const persist = (name: string, value: string) => { try { localStorage.setItem(name, value); } catch { /* Session preference remains usable. */ } };
    const preference = () => readPalettePreference(read(key), read(pairKey), read(classicSettingsKey));
    let { choice, pack } = preference();
    const pair = 'default' as const;
    // Keep the old selection on disk during an offline upgrade. Normalize it
    // only after verification, an existing selection, or an explicit opt-out.
    const finishMigration = () => {
        if (!pack) return;
        pack = undefined;
        persist(pairKey, pair);
        persist(key, choice);
    };
    const listeners = new Set<() => void>();
    const state = () => {
        const id = choice === 'system' ? palettePairs[pair][media.matches ? 'dark' : 'light'] : choice;
        return { choice, pair, palette: id, resolved: palettes[id].mode };
    };
    const apply = () => {
        const current = state();
        document.documentElement.dataset.kxTheme = current.resolved;
        document.documentElement.dataset.kxPalette = current.palette;
        const rootStyle = document.documentElement.style;
        rootStyle.setProperty('--kx-core-scheme', current.resolved);
        const tokens = paletteTokens(current.palette);
        const browserColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
        if (browserColor) browserColor.content = tokens.side;
        for (const [name, color] of Object.entries(tokens)) {
            rootStyle.setProperty(`--kx-${name}`, color);
            rootStyle.setProperty(`--kx-core-${name}`, color);
        }
        for (const listener of listeners) listener();
    };
    const set = (value: PaletteChoice) => { choice = paletteChoice(value); persist(key, choice); apply(); };
    apply();
    media.addEventListener('change', () => { if (choice === 'system') apply(); });
    window.addEventListener('storage', event => {
        if (event.key === key || event.key === pairKey || event.key === null) {
            ({ choice, pack } = preference());
            apply();
        }
    });
    return { state, set,
        pendingPack: () => pack, finishMigration,
        toggle() {
            const current = state();
            const active = Object.values(palettePairs).find(value => value.dark === current.palette || value.light === current.palette)!;
            set(active[current.resolved === 'dark' ? 'light' : 'dark']);
        },
        subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
    };
}
