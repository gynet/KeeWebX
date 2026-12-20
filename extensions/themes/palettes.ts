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
    },
    {
        id: 'core.theme.solarized', kind: 'theme', name: 'Solarized', pairId: 'solarized',
        dark: { id: 'sd', name: 'Solarized dark', colors: ['#002b36', '#c4d1d2', '#a0aeae', '#b5c44b', '#002b36', '#ff8d82'] },
        light: { id: 'sl', name: 'Solarized light', colors: ['#fdf6e3', '#324b50', '#4d6469', '#506600', '#ffffff', '#a72426'] }
    },
    {
        id: 'core.theme.blue', kind: 'theme', name: 'Blue', pairId: 'blue',
        dark: { id: 'fb', name: 'Flat blue', colors: ['#282c34', '#d7dae0', '#abb2bf', '#8ab2ff', '#101927', '#ff8a80'] },
        light: { id: 'bl', name: 'Light blue', colors: ['#f3f7ff', '#162b4d', '#496283', '#225dbe', '#ffffff', '#b32626'] }
    },
    {
        id: 'core.theme.brown', kind: 'theme', name: 'Brown', pairId: 'brown',
        dark: { id: 'db', name: 'Dark brown', colors: ['#342f2e', '#ffeae9', '#d6b8b5', '#83d6a2', '#14281b', '#ff9990'] },
        light: { id: 'lb', name: 'Light brown', colors: ['#faf4ef', '#3d2924', '#725c51', '#75502e', '#ffffff', '#ab2828'] }
    },
    {
        id: 'core.theme.terminal', kind: 'theme', name: 'Terminal', pairId: 'terminal',
        dark: { id: 'te', name: 'Terminal', colors: ['#151b17', '#d9f7e2', '#9ec5ab', '#64dc90', '#102718', '#ff9690'] },
        light: { id: 'lt', name: 'Light terminal', colors: ['#f1faf3', '#173b24', '#486651', '#236c3b', '#ffffff', '#a72426'] }
    },
    {
        id: 'core.theme.contrast', kind: 'theme', name: 'High contrast', pairId: 'contrast', highContrast: true,
        dark: { id: 'dc', name: 'Dark high contrast', colors: ['#000000', '#ffffff', '#dddddd', '#ffff00', '#000000', '#ffaaaa'] },
        light: { id: 'hc', name: 'Light high contrast', colors: ['#ffffff', '#000000', '#333333', '#000080', '#ffffff', '#990000'] }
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
