import { defineCoreExtensions, type CoreExtension } from 'vault/extension-host/registry';

type Colors = readonly [
    background: string, text: string, muted: string, accent: string, accentText: string, error: string
];

const toneKeys = ['side', 'sub', 'line', 'sel', 'ok', 'warn'] as const;
const hex = /^#[0-9a-f]{6}$/i;
export type PaletteTones = Readonly<Record<typeof toneKeys[number], string>>;

interface ThemeVariant {
    readonly id: string;
    readonly name: string;
    readonly colors: Colors;
    /** Optional explicit surfaces and status colors for bundled palettes. */
    readonly tones?: PaletteTones;
}

interface ThemeExtension extends CoreExtension<'theme'> {
    readonly pairId: string;
    readonly dark: ThemeVariant;
    readonly light: ThemeVariant;
    readonly highContrast?: true;
}

export const coreThemeExtensions = defineCoreExtensions([
    {
        id: 'core.theme.default', kind: 'theme', name: 'Default', pairId: 'default',
        dark: {
            id: 'dark', name: 'Dark', colors: ['#191919', '#f2f2f2', '#ababab', '#91b8ed', '#141414', '#ff9299'],
            tones: { side: '#141414', sub: '#262626', line: '#393939', sel: '#303030', ok: '#64d6aa', warn: '#f1bb6e' }
        },
        light: {
            id: 'light', name: 'Light', colors: ['#ffffff', '#19263b', '#596d88', '#146ad8', '#ffffff', '#bd3943'],
            tones: { side: '#f7f9fc', sub: '#f0f4f8', line: '#dce4ef', sel: '#eaf3ff', ok: '#107659', warn: '#966000' }
        }
    }
] as const satisfies readonly ThemeExtension[]);

type Mode = 'dark' | 'light';
interface Palette extends Omit<ThemeVariant, 'id'> {
    readonly mode: Mode;
    readonly highContrast: boolean;
}
interface PalettePair {
    readonly name: string;
    readonly dark: string;
    readonly light: string;
}

export function createPaletteCatalog<const Pack extends ThemeExtension>(packs: readonly Pack[]) {
    const palettes = new Map<string, Palette>();
    const pairs = new Map<string, PalettePair>();
    for (const pack of packs) {
        if (pairs.has(pack.pairId)) throw new Error(`Duplicate palette pair: ${pack.pairId}`);
        pairs.set(pack.pairId, Object.freeze({ name: pack.name, dark: pack.dark.id, light: pack.light.id }));
        for (const mode of ['dark', 'light'] as const) {
            const { id, name, colors, tones } = pack[mode];
            if (id === 'system' || palettes.has(id)) throw new Error(`Reserved or duplicate palette ID: ${id}`);
            if (colors.length !== 6 || colors.some(color => !hex.test(color)) ||
                (tones && (Object.keys(tones).length !== toneKeys.length || toneKeys.some(key => !hex.test(tones[key]))))) {
                throw new Error(`Invalid colors in palette: ${id}`);
            }
            palettes.set(id, Object.freeze({
                name, mode, colors: Object.freeze([...colors] as [...Colors]),
                tones: tones && Object.freeze({ ...tones }), highContrast: pack.highContrast === true
            }));
        }
    }
    type PaletteId = Pack[Mode]['id'];
    return {
        palettes: Object.freeze(Object.fromEntries(palettes)) as Readonly<Record<PaletteId, Palette>>,
        pairs: Object.freeze(Object.fromEntries(pairs)) as Readonly<Record<Pack['pairId'], PalettePair & Record<Mode, PaletteId>>>
    };
}
