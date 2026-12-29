import { ExtensionDataError, objectFields, parseExtensionJson } from './strict-json';
import { extensionApiVersion } from './versions.js';

export const languagePackLimit = 512 * 1024;
export const languagePackSchemaVersion = 1;

/** Reviewed, data-only UI translations. English source text is the lookup key. */
export interface LanguagePack {
    readonly schemaVersion: typeof languagePackSchemaVersion;
    readonly apiVersion: typeof extensionApiVersion;
    readonly locale: string;
    readonly name: string;
    readonly messages: Readonly<Record<string, string>>;
}

const controls = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
function placeholders(text: string): string {
    const tokens = /\{[a-zA-Z0-9_]*\}/g;
    if (/[{}]/.test(text.replace(tokens, ''))) {
        throw new ExtensionDataError('schema', 'Malformed translation placeholder.');
    }
    return (text.match(tokens) ?? []).join('');
}

export function languageLocale(locale: unknown): asserts locale is string {
    if (typeof locale !== 'string' || !/^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-[A-Z]{2}|-\d{3})?$/.test(locale)) {
        throw new ExtensionDataError('schema', 'Use a language tag such as es-ES.');
    }
}

/** Validate a data-only translation dictionary. */
export function parseLanguagePack(text: string): LanguagePack {
    const fields = objectFields(parseExtensionJson(text, languagePackLimit),
        ['schemaVersion', 'apiVersion', 'locale', 'name', 'messages']);
    if (fields.schemaVersion !== languagePackSchemaVersion || fields.apiVersion !== extensionApiVersion) {
        throw new ExtensionDataError('version', 'Unsupported language pack version.');
    }
    const { locale, name, messages } = fields;
    languageLocale(locale);
    if (typeof name !== 'string' || !name || name !== name.trim() || name.length > 64 || controls.test(name) || /[\t\n]/.test(name)) {
        throw new ExtensionDataError('schema', 'Invalid language name.');
    }
    if (!messages || typeof messages !== 'object' || Array.isArray(messages)) {
        throw new ExtensionDataError('schema', 'Provide a translation dictionary.');
    }
    // The default pack uses the original English lookup keys verbatim.
    const empty = Object.keys(messages).length === 0;
    if (empty !== (locale === 'en-US')) {
        throw new ExtensionDataError('schema', 'Use an empty dictionary for en-US and provide translations for every other locale.');
    }
    const dictionary: Record<string, string> = Object.create(null);
    for (const [key, value] of Object.entries(messages)) {
        if (!key.trim() || ['__proto__', 'constructor', 'prototype'].includes(key) || controls.test(key) ||
            typeof value !== 'string' || !value.trim() || controls.test(value) || placeholders(value) !== placeholders(key)) {
            throw new ExtensionDataError('schema', 'Invalid translation or mismatched placeholders for ' + key.slice(0, 80));
        }
        dictionary[key] = value;
    }
    return Object.freeze({ schemaVersion: languagePackSchemaVersion, apiVersion: extensionApiVersion,
        locale, name, messages: Object.freeze(dictionary) });
}
