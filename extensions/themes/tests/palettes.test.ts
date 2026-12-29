import { test, expect } from 'bun:test';
import { fixturePack } from '../../../core/extension-contract/tests/fixture';
import { readFileSync } from 'node:fs';
import { parseOfficialPack } from 'extension-contract/official';
import { readPalettePreference, communityPaletteTokens, palettes, palettePairs, paletteTokens, paletteChoice, palettePair } from '../palette-controller';
import { coreThemeExtensions, createPaletteCatalog } from '../palettes';

const defaultTheme = coreThemeExtensions.find(theme => theme.pairId === 'default')!;
const luminance = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a: string, b: string) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);
test('all named palettes keep readable text, muted text, actions and error messages', () => {
    expect(Object.keys(palettes)).toHaveLength(2);
    for (const id of Object.keys(palettes) as (keyof typeof palettes)[]) {
        const c = paletteTokens(id);
        for (const background of ['bg', 'side', 'sub', 'sel']) {
            for (const foreground of ['text', 'muted', 'error']) expect(contrast(c[foreground], c[background]), `${id} ${foreground}/${background}`).toBeGreaterThanOrEqual(4.5);
        }
        expect(contrast(c['acc-text'], c.acc), id).toBeGreaterThanOrEqual(4.5);
    }
});
test('pairs cover every palette and stored unknown values have a safe fallback', () => {
    expect(new Set(Object.values(palettePairs).flatMap(p => [p.dark, p.light])).size).toBe(2);
    expect(paletteChoice('__proto__')).toBe('system'); expect(palettePair('constructor')).toBe('default');
    for (const id of Object.keys(palettes)) expect(paletteChoice(id)).toBe(id as keyof typeof palettes);
});

test('default surfaces use the declared colors and keep links and status text legible', () => {
    expect(palettePairs.default).toEqual({ name: 'Default', light: 'light', dark: 'dark' });
    for (const id of ['light', 'dark'] as const) {
        const tokens = paletteTokens(id);
        expect(tokens).toMatchObject(defaultTheme[id].tones);
        expect(Object.isFrozen(palettes[id].tones)).toBe(true);
        for (const bg of ['bg', 'side', 'sub', 'sel']) {
            for (const fg of ['acc', 'ok', 'warn']) {
                expect(contrast(tokens[fg], tokens[bg]), `${id} ${fg}/${bg}`).toBeGreaterThanOrEqual(4.5);
            }
        }
    }
});

test('default dark keeps neutral surfaces and a lighter workspace than the sidebar', () => {
    const tokens = paletteTokens('dark');
    const layers = ['side', 'bg', 'sub', 'sel', 'line'];
    for (const key of [...layers, 'text', 'muted', 'acc-text']) {
        const color = tokens[key];
        expect(color, key).toBe('#' + color.slice(1, 3).repeat(3));
    }
    for (let i = 1; i < layers.length; i++) {
        expect(luminance(tokens[layers[i]]), layers[i]).toBeGreaterThan(luminance(tokens[layers[i - 1]]));
    }
});

test('bundled palettes reject invalid or unexpected surface tokens', () => {
    const { light } = defaultTheme;
    for (const tones of [{ ...light.tones, ok: '#abc' }, { ...light.tones, text: '#ffffff' }]) {
        expect(() => createPaletteCatalog([{ ...defaultTheme, light: { ...light, tones } }])).toThrow('Invalid colors');
    }
});

test('former built-in pairs verify as official packs and preserve mode during migration', () => {
    for (const [name, dark, light] of [
        ['solarized', 'sd', 'sl'], ['blue', 'fb', 'bl'], ['brown', 'db', 'lb'],
        ['terminal', 'te', 'lt'], ['contrast', 'dc', 'hc']
    ]) {
        const pack = parseOfficialPack(readFileSync(new URL('../packs/' + name + '.json', import.meta.url), 'utf8'));
        expect(pack.id).toBe('official.theme.' + name);
        if (pack.kind !== 'theme') throw Error('Expected theme');
        const pair = pack.data.contributes[0];
        expect(pair.id).toBe(name);
        for (const [old, choice] of [[dark, 'dark'], [light, 'light']] as const) {
            expect(readPalettePreference(old, 'default', null)).toEqual({ choice, pack: pack.id });
            expect(readPalettePreference(null, null, JSON.stringify({ theme: old, autoSwitchTheme: true })))
                .toEqual({ choice: 'system', pack: pack.id });
            const tokens = communityPaletteTokens(pair[choice]);
            expect(tokens.ok).toBe(tokens.acc);
            expect(tokens.warn).toBe(tokens.text);
        }
        expect(readPalettePreference('system', name, null)).toEqual({ choice: 'system', pack: pack.id });
    }
    expect(readPalettePreference('dark', 'blue', null).pack).toBeUndefined();
    expect(readPalettePreference('system', '__proto__', null).pack).toBeUndefined();
    expect(readPalettePreference(null, null, '{"theme":"wh"}').choice).toBe('light');
    expect(readPalettePreference(null, null, '{"theme":"macdark"}').choice).toBe('dark');
    expect(readPalettePreference(null, null, 'bad').choice).toBe('system');
});

test('community themes retain the accent when it is readable as text', () => {
    const [pair] = fixturePack().contributes;
    expect(communityPaletteTokens(pair.light).link).toBe(pair.light.accent);
    expect(communityPaletteTokens(pair.dark).link).toBe(pair.dark.accent);
});
