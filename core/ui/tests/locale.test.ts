import { test, expect, beforeAll, afterAll } from 'bun:test';
import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { replaceInstalledLanguages, resolveUiLocale, uiDictionaries, interpolate } from '../src/extension-host/bundled-languages';
import base from '../../vault/src/locales/base.json';
import { keyboardShortcuts } from '../src/keyboard-shortcuts';
import { palettes, palettePairs } from '../../../extensions/themes/palette-controller';

beforeAll(() => {
    expect(Object.keys(uiDictionaries)).toEqual(['en-US']);
    expect(resolveUiLocale('es-ES')).toBe('en-US');
    expect(resolveUiLocale('vi-VN')).toBe('en-US');
    expect(resolveUiLocale('zh-CN')).toBe('en-US');
    const packs = ['de-DE', 'es-ES', 'fr-FR', 'vi-VN', 'zh-CN'].map(locale =>
        JSON.parse(readFileSync(import.meta.dir + '/../../../extensions/languages/packs/' + locale + '.json', 'utf8')).data);
    replaceInstalledLanguages(packs);
});
afterAll(() => { replaceInstalledLanguages([]); });

test('locale choice respects explicit settings, browser order and unsupported fallback', () => {
    expect(resolveUiLocale('en-US', ['de-DE'])).toBe('en-US');
    expect(resolveUiLocale('fr-CA', ['de-DE'])).toBe('fr-FR');
    expect(resolveUiLocale('de', ['en'])).toBe('de-DE');
    expect(resolveUiLocale(null, ['it-IT', 'fr-CA', 'de-DE'])).toBe('fr-FR');
    expect(resolveUiLocale('es-ES', ['de-DE'])).toBe('es-ES');
    expect(resolveUiLocale('es', [])).toBe('es-ES');
    expect(resolveUiLocale(null, ['es-MX', 'fr-CA'])).toBe('es-ES');
    expect(resolveUiLocale(null, ['ES-419'])).toBe('es-ES');
    expect(resolveUiLocale('vi-VN', ['zh-CN'])).toBe('vi-VN');
    expect(resolveUiLocale('zh-CN', ['vi-VN'])).toBe('zh-CN');
    expect(resolveUiLocale(null, ['ja-JP', 'vi', 'zh-CN'])).toBe('vi-VN');
    expect(resolveUiLocale(null, ['zh-Hans-CN', 'vi'])).toBe('zh-CN');
    expect(resolveUiLocale('est', ['es-ES'])).toBe('en-US');
    expect(resolveUiLocale('__proto__', [])).toBe('en-US');
    expect(resolveUiLocale(undefined, ['en-GB', 'de-DE'])).toBe('en-US');
    expect(resolveUiLocale('unsupported', ['fr-FR'])).toBe('en-US');
    expect(resolveUiLocale(null, [])).toBe('en-US');
    expect(resolveUiLocale(null, undefined)).toBe('en-US');
});
test('interpolation preserves values literally without treating them as templates', () => {
    expect(interpolate('{} / {}', ['$& {} <script>', 'Password'])).toBe('$& {} <script> / Password');
    expect(interpolate('{} {} {}', ['x', ''])).toBe('x  {}');
    expect(interpolate('plain', ['ignored'])).toBe('plain');
});
test('visible literal UI strings, preference labels and palette names have translations', () => {
    // Include the shared resource strings and the panel title looked up via metadata.
    const keys = new Set<string>(['Languages']);
    for (const value of Object.values(base)) if (typeof value === 'string') keys.add(value);
    const collect = (node: ts.Node) => {
        if (ts.isStringLiteralLike(node)) keys.add(node.text);
        else if (ts.isConditionalExpression(node)) { collect(node.whenTrue); collect(node.whenFalse); }
        else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) collect(node.right);
    };
    const sources = new Bun.Glob('**/*.{ts,tsx}');
    const roots = [import.meta.dir + '/../src', import.meta.dir + '/../../../extensions'];
    for (const cwd of roots) for (const name of sources.scanSync({ cwd })) {
        if (name.split(/[\\/]/).some(part => part === 'tests' || part === 'node_modules')) continue;
        // The installed browser client has its own message catalogs and translation keys.
        if (name.replaceAll('\\', '/').startsWith('connect/client/')) continue;
        const source = ts.createSourceFile(name, readFileSync(cwd + '/' + name, 'utf8'), ts.ScriptTarget.Latest, true);
        const walk = (node: ts.Node) => {
            if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 't' && node.arguments[0]) collect(node.arguments[0]);
            if (ts.isJsxAttribute(node) && ['label', 'confirmLabel'].includes(node.name.getText(source)) && node.initializer && ts.isStringLiteral(node.initializer)) collect(node.initializer);
            // Preference options carry untranslated English in tuple position 2.
            if (ts.isJsxAttribute(node) && node.name.getText(source) === 'options' && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression && ts.isArrayLiteralExpression(node.initializer.expression)) {
                for (const option of node.initializer.expression.elements) if (ts.isArrayLiteralExpression(option) && option.elements[1]) collect(option.elements[1]);
            }
            ts.forEachChild(node, walk);
        }; walk(source);
    }
    Object.values(palettes).forEach(palette => keys.add(palette.name));
    Object.values(palettePairs).forEach(pair => keys.add(pair.name));
    keyboardShortcuts.forEach(shortcut => { keys.add(shortcut.label); keys.add(shortcut.when); });
    // Database details select these labels dynamically from synchronization state.
    ['No pending changes', 'Unsaved changes', 'Saving…', 'Remote save pending', 'Save failed'].forEach(key => keys.add(key));
    keys.add('Ignore password issues for this entry'); keys.add('Resume password checks for this entry');
    for (const lang of Object.keys(uiDictionaries)) {
        if (lang === 'en-US') continue;
        const missing = [...keys].filter(key => !Object.prototype.hasOwnProperty.call(uiDictionaries[lang], key));
        expect(missing, lang).toEqual([]);
    }
}, 30_000); // Parsing all UI and bundled extension sources can exceed Bun’s default under load.
