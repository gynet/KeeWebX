import { expect, test } from 'bun:test';
import { APP_ICONS, ENTRY_ICONS } from '../../core/vault/src/const/icon-registry';
import { ENTRY_ICON_MAP, UI_ICON_MAP, entryIconName, uiIconName } from '../../core/ui-kit/src/icon-map';
import { iconAssets } from '../../core/ui-kit/src/icon-assets';

test('every persisted icon has an explicit alias and the same artwork in the picker and navigation', () => {
    for (const name of ENTRY_ICONS) {
        expect(Object.hasOwn(ENTRY_ICON_MAP, name)).toBe(true);
        const entry = entryIconName(name);
        expect(uiIconName(name) ?? entry).toBe(entry);
        expect(Object.hasOwn(iconAssets, entry)).toBe(true);
    }
});

test('the app registry and toolbar aliases resolve to bundled glyphs', () => {
    const declared = new Set([...Object.keys(ENTRY_ICON_MAP), ...Object.keys(UI_ICON_MAP)]);
    expect(APP_ICONS.filter(name => !declared.has(name))).toEqual([]);
    const glyphs = new Set([...Object.values(ENTRY_ICON_MAP), ...Object.values(UI_ICON_MAP)]);
    expect(Object.keys(iconAssets).sort()).toEqual([...glyphs].sort());
});

test('unknown icon names fall back without resolving inherited object properties', () => {
    for (const name of ['', 'missing-icon', 'constructor', 'toString', '__proto__']) {
        expect(uiIconName(name)).toBeNull();
        expect(entryIconName(name)).toBe(ENTRY_ICON_MAP.key);
    }
});
