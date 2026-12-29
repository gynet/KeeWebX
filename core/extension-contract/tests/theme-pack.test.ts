import { expect, test } from 'bun:test';
import { parseExtensionJson } from '../src/strict-json';
import { parseThemePack, summarizeThemePack, themePackLimit, validateThemePack } from '../src/theme-pack';
import { compareExtensionVersions } from '../src/versions';
import { fixturePack } from './fixture';

test('the package is plain data and normalizes named colors for stable serialization', () => {
    const parsed = parseThemePack(JSON.stringify(fixturePack()), '0.4.16');
    expect(parsed.contributes[0].dark.bg).toBe('#10212b');
    expect(parseThemePack(JSON.stringify(parsed), '0.4.16')).toEqual(parsed);
});

test('JSON rejects duplicate keys even when spelled with escapes and enforces byte and depth limits', () => {
    expect(() => parseExtensionJson('{"list":[{"id":"sample","\\u0069d":"another"}]}', themePackLimit)).toThrow('duplicate key');
    expect(() => parseExtensionJson('['.repeat(14) + '0' + ']'.repeat(14), themePackLimit)).toThrow('too deeply');
    expect(() => parseExtensionJson(JSON.stringify('雪'.repeat(themePackLimit / 2)), themePackLimit)).toThrow('size limit');
    expect(parseExtensionJson('{"a":[{"id":"escaped \\"[{,}]"}],"b":{"id":"same key in a different object"}}', themePackLimit))
        .toEqual({ a: [{ id: 'escaped "[{,}]' }], b: { id: 'same key in a different object' } });
});

test('unsupported contribution kinds, extra fields and reserved extension namespaces are refused', () => {
    expect(() => validateThemePack({ ...fixturePack(), connects: [] })).toThrow('unsupported fields');
    expect(() => validateThemePack(fixturePack({ id: 'core.fake' }))).toThrow('unreserved');
    expect(() => validateThemePack({ ...fixturePack(), contributes: [{ ...fixturePack().contributes[0], kind: 'storage.preset' }] }))
        .toThrow('Only theme pairs');
    const pair = fixturePack().contributes[0];
    expect(() => validateThemePack(fixturePack({ contributes: [pair, pair] }))).toThrow('must be unique');
});

test('the host rejects incompatible versions and values outside the color grammar', () => {
    expect(() => validateThemePack(fixturePack({ minHostVersion: '1.0.0' }), '0.4.16')).toThrow('newer app version');
    expect(() => validateThemePack(fixturePack({ version: '1.0.0\n' }))).toThrow('semantic version');
    expect(() => validateThemePack({ ...fixturePack(), apiVersion: 2 })).toThrow('newer extension format');
    const pair = fixturePack().contributes[0];
    for (const bg of ['var(--background)', '#10212b\n']) {
        expect(() => validateThemePack(fixturePack({ contributes: [{ ...pair, dark: { ...pair.dark, bg } }] })))
            .toThrow('six-digit hex');
    }
    expect(() => validateThemePack(fixturePack({ contributes: [{ ...pair, dark: { ...pair.dark, text: '#333333' } }] })))
        .toThrow('stronger contrast');
});

test('versions compare releases, prerelease numbers and equivalent build metadata', () => {
    expect(compareExtensionVersions('1.0.0-alpha.10', '1.0.0-alpha.2')).toBe(1);
    expect(compareExtensionVersions('1.0.0-rc.1', '1.0.0')).toBe(-1);
    expect(compareExtensionVersions('2.0.0+author.1', '2.0.0+author.2')).toBe(0);
});

test('preview describes contributions and separates host compatibility from package updates', () => {
    const pack = fixturePack({ minHostVersion: '0.5.0' });
    const preview = summarizeThemePack(pack, '0.5.0-beta.1');
    expect(preview).toEqual({
        id: pack.id, name: pack.name, author: pack.author, license: pack.license, version: pack.version,
        minHostVersion: '0.5.0', compatible: false, installedVersion: undefined, change: 'install',
        contributes: [{ kind: 'theme.pair', id: 'harbor', name: 'Harbor' }]
    });
    const compare = (version: string) => summarizeThemePack(pack, '0.5.0', { id: pack.id, version });
    expect(compare('1.0.0-rc.2')).toMatchObject({ compatible: true, change: 'update', installedVersion: '1.0.0-rc.2' });
    expect(compare('1.0.0+build')).toMatchObject({ change: 'same-version' });
    expect(compare('1.0.1')).toMatchObject({ change: 'downgrade' });
    expect(() => compare('broken')).toThrow('semantic version');
    expect(() => summarizeThemePack(pack, '0.5.0', { id: 'other.theme', version: '0.1.0' })).toThrow('same theme package');
});

test('preview rejects undeclared permissions and executable contributions before showing metadata', () => {
    for (const field of ['permissions', 'script', 'worker']) {
        const pack = { ...fixturePack(), [field]: 'unsupported' };
        expect(() => summarizeThemePack(pack, '0.5.0')).toThrow('unsupported fields');
    }
    const pack = fixturePack();
    const withWorker = { ...pack.contributes[0], worker: 'code.js' };
    expect(() => summarizeThemePack({ ...pack, contributes: [withWorker] }, '0.5.0')).toThrow('unsupported fields');
});
