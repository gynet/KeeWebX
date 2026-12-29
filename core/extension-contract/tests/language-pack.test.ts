import { expect, test } from 'bun:test';
import { languagePackLimit, parseLanguagePack } from '../src/language-pack';

const pack = {
    schemaVersion: 1, apiVersion: 1, locale: 'es-ES', name: 'Español (España)',
    messages: { 'Save {}': 'Guardar {}', 'Backup {date}': 'Copia de seguridad {date}' }
};
const parse = (fields: object) => parseLanguagePack(JSON.stringify({ ...pack, ...fields }));

test('the English fallback uses source text and cannot override it', () => {
    expect(parse({ locale: 'en-US', name: 'English', messages: {} }).messages).toEqual({});
    expect(() => parse({ locale: 'en-US', name: 'English' })).toThrow('empty dictionary');
    expect(() => parse({ messages: {} })).toThrow('empty dictionary');
});

test('language packs are versioned plain text data with literal substitutions', () => {
    const parsed = parse({});
    expect(parsed.locale).toBe('es-ES');
    expect(parsed.messages['Save {}']).toBe('Guardar {}');
    expect(Object.isFrozen(parsed.messages)).toBe(true);
    expect(Object.getPrototypeOf(parsed.messages)).toBeNull();
    expect(parseLanguagePack(JSON.stringify(parsed))).toEqual(parsed);
});

test('invalid language metadata, script contributions and ambiguous JSON are rejected', () => {
    for (const fields of [
        { locale: '../es' }, { locale: 'es_es' }, { name: 'Bad\u202eName' }, { name: '' },
        { schemaVersion: 2 }, { apiVersion: 0 }, { scripts: ['plugin.js'] }, { permissions: ['vault'] }
    ]) expect(() => parse(fields)).toThrow();
    expect(() => parseLanguagePack(JSON.stringify(pack).replace('"Save {}":', '"Save {}":"","Save {}":'))).toThrow('duplicate key');
    expect(() => parse({ messages: { Key: 'ñ'.repeat(languagePackLimit / 2) } })).toThrow('size limit');
});

test('rejects empty values, malformed and mismatched translations', () => {
    for (const messages of [
        null, [], {}, { '': 'Texto' }, { Password: false }, { Password: ' ' }, { Password: { nested: true } },
        { ['__proto__']: 'other' }, { constructor: 'other' }, { Delete: 'Delete\u202e' },
        { 'Save {}': 'Guardar {{}}' }, { 'Save {}': 'Guardar {} }' }, { Password: 'Texto\u200f' },
        { 'Save {}': 'Guardar' }, { 'Save {}': 'Guardar {} {}' }, { 'Backup {date}': 'Copia {fecha}' }
    ]) expect(() => parse({ messages })).toThrow();
});
