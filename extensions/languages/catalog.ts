import type { LanguagePack } from 'extension-contract/language-pack';
import german from './packs/de-DE.json';
import french from './packs/fr-FR.json';
import spanish from './packs/es-ES.json';

// Keep this entry point free of UI imports. The translator is needed before any panel mounts.
// Validate the original JSON in the package tests, including duplicate keys lost on import.
type Language = Pick<LanguagePack, 'locale' | 'name' | 'messages'>;
export const languages: readonly Language[] = [
    { locale: 'en-US', name: 'English', messages: {} },
    german, french, spanish
];
