import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { parseLanguagePack } from '../../../core/extension-contract/src/language-pack';
import { parseOfficialPack } from '../../../core/extension-contract/src/official';
import { languages } from '../catalog';

test('only English ships in the app and complete translations are standalone official packs', () => {
    const dir = import.meta.dir + '/../packs/';
    expect(languages).toEqual([parseLanguagePack(readFileSync(dir + 'en-US.json', 'utf8'))]);
    expect(languages[0].messages).toEqual({});
    const files = readdirSync(dir).filter(name => name.endsWith('.json') && name !== 'en-US.json').sort();
    const names = new Map([
        ['de-DE', 'Deutsch'],
        ['es-ES', 'Español (España)'],
        ['fr-FR', 'Français'],
        ['vi-VN', 'Tiếng Việt'],
        ['zh-CN', '简体中文']
    ]);
    expect(files).toEqual([...names.keys()].map(locale => locale + '.json').sort());
    let reference: string[] | undefined;
    for (const file of files) {
        const pack = parseOfficialPack(readFileSync(dir + file, 'utf8'));
        if (pack.kind !== 'language') throw Error('Expected a language pack');
        expect(pack.data.locale + '.json').toBe(file);
        expect(pack.id).toBe('official.language.' + pack.data.locale.toLowerCase());
        expect(pack.name).toBe(names.get(pack.data.locale));
        expect(pack.data.name).toBe(pack.name);
        const keys = Object.keys(pack.data.messages).sort();
        reference ??= keys;
        expect(keys, file).toEqual(reference);
        const tokens = (text: string) => (text.match(/\{\w*\}|\n/g) ?? []).join('|');
        const mismatches = keys.filter(key => tokens(key) !== tokens(pack.data.messages[key]));
        expect(mismatches, file).toEqual([]);
    }
});
