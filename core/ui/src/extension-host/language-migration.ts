import type { InstalledPack } from './official-registry';

// Only these locales used to ship in the app. Do not download an unrelated
// language just because it happens to match the browser's preferences.
const previous = ['en-US', 'de-DE', 'es-ES', 'fr-FR'];

export function formerLanguage(preference: string | null, browser: readonly string[], installed: readonly InstalledPack[]) {
    const present = installed.flatMap(({ pack, enabled }) =>
        enabled && pack.kind === 'language' ? [pack.data.locale] : []);
    for (const language of preference === null ? browser : [preference]) {
        if (!language || typeof language !== 'string') continue;
        const code = language.split('-')[0].toLowerCase();
        const legacy = previous.find(tag => tag.startsWith(code + '-'));
        if (legacy === 'en-US' || present.some(tag => tag.toLowerCase() === language.toLowerCase())) return;
        if (legacy) return legacy;
        if (present.some(tag => tag.startsWith(code + '-'))) return;
    }
}
