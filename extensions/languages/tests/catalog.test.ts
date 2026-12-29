import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { parseLanguagePack } from '../../../core/extension-contract/src/language-pack';
import { languages } from '../catalog';

test('each reviewed JSON pack is registered once and translates the same messages', () => {
    const dir = import.meta.dir + '/../packs';
    const files = readdirSync(dir).filter(name => name.endsWith('.json')).sort();
    const locales = languages.map(language => language.locale);
    expect(new Set(locales).size).toBe(locales.length);
    expect(locales).toContain('en-US');
    expect(locales).toContain('es-ES');
    expect(files).toEqual(locales.map(locale => locale + '.json').sort());
    let reference: string[] | undefined;
    for (const file of files) {
        const pack = parseLanguagePack(readFileSync(dir + '/' + file, 'utf8'));
        expect(pack.locale + '.json').toBe(file);
        const language = languages.find(item => item.locale === pack.locale)!;
        expect(language.name).toBe(pack.name);
        expect(language.messages).toEqual(pack.messages);
        const keys = Object.keys(pack.messages).sort();
        if (pack.locale === 'en-US') {
            expect(keys).toEqual([]);
            continue;
        }
        reference ??= keys;
        expect(keys, file).toEqual(reference);
    }
});
