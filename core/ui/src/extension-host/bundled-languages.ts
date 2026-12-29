import { languages } from '@keewebx/languages/catalog';

const exact = new Map<string, string>();
const defaults = new Map<string, string>();
export const uiDictionaries: Record<string, Readonly<Record<string, string>>> = Object.create(null);
type Language = (typeof languages)[number];
let choices = languages;
export const availableLanguages = () => choices;

/** Rebuild both selectors and the lookup table from one validated snapshot. */
export function replaceInstalledLanguages(installed: readonly Language[]) {
    const next = [...languages, ...installed];
    const removed = choices.filter(item => !next.some(entry => item.locale === entry.locale));
    for (const item of removed) delete uiDictionaries[item.locale];
    choices = next;
    exact.clear();
    defaults.clear();
    for (const { locale, messages } of choices) {
        const key = locale.toLowerCase();
        const language = key.split('-')[0];
        exact.set(key, locale);
        if (!defaults.has(language)) defaults.set(language, locale);
        uiDictionaries[locale] = messages;
    }
    return removed.map(item => item.locale);
}
replaceInstalledLanguages([]);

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
