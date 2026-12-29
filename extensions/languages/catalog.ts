import type { LanguagePack } from 'extension-contract/language-pack';
import english from './packs/en-US.json';

// Needed before panels and pack storage are ready. Other locales are signed
// downloads and must never be pulled into the app by a JSON glob.
type Language = Pick<LanguagePack, 'locale' | 'name' | 'messages'>;
export const languages: readonly Language[] = [english];
