import manifest from '../package.json';
import { validateThemePack, validateThemePair, type ThemePack, type ThemePair } from '../../extension-contract/src/theme-pack.js';

export const sdkVersion: string = manifest.version;
export { extensionApiVersion } from '../../extension-contract/src/versions.js';
export { parseThemePack, summarizeThemePack, themePackSchemaVersion } from '../../extension-contract/src/theme-pack.js';
export type { ThemeColors, ThemePack, ThemePackSummary, ThemePair } from '../../extension-contract/src/theme-pack.js';

export function defineExtension(pack: ThemePack, hostVersion?: string): ThemePack {
    return validateThemePack(pack, hostVersion);
}

export function themePair(pair: Omit<ThemePair, 'kind'>): ThemePair {
    return validateThemePair({ ...pair, kind: 'theme.pair' });
}

export function serializeExtension(pack: ThemePack, hostVersion?: string): string {
    return JSON.stringify(validateThemePack(pack, hostVersion), null, 2) + '\n';
}

export { languagePackSchemaVersion, parseLanguagePack } from '../../extension-contract/src/language-pack.js';
export type { LanguagePack } from '../../extension-contract/src/language-pack.js';

export { parseOfficialPack, verifyOfficialCatalog, verifyOfficialPack } from '../../extension-contract/src/official.js';
export type { OfficialEntry, OfficialPack, VerifiedCatalog } from '../../extension-contract/src/official.js';

export { dependencyMetadata, resolveDependencies } from '../../extension-contract/src/dependencies.js';
export type {
    DependencyResolution, DependencyStatus, ExtensionDependencies, ExtensionDescriptor
} from '../../extension-contract/src/dependencies.js';
