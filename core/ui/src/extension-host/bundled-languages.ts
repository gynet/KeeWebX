import { languages } from '@keewebx/languages/catalog';

const exact = new Map<string, string>();
const defaults = new Map<string, string>();
export const uiDictionaries: Record<string, Readonly<Record<string, string>>> = Object.create(null);
for (const { locale, messages } of languages) {
    const key = locale.toLowerCase();
    const language = key.split('-')[0];
    exact.set(key, locale);
    if (!defaults.has(language)) defaults.set(language, locale);
    uiDictionaries[locale] = messages;
}

/** The first pack per language is its regional fallback. Explicit settings take priority. */
export function resolveUiLocale(value: string | null | undefined, browser: readonly string[] = []): string {
    for (const language of value ? [value] : browser) {
        if (typeof language !== 'string') continue;
        const key = language.toLowerCase();
        const match = exact.get(key) ?? defaults.get(key.split('-')[0]);
        if (match) return match;
    }
    return 'en-US';
}

/** Values are inserted once, literally; dollar patterns and braces stay data. */
export function interpolate(text: string, values: readonly string[]): string {
    let index = 0;
    return text.replace(/\{\}/g, () => index < values.length ? values[index++] : '{}');
}
