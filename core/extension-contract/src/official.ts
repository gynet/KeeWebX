import { languageLocale, languagePackLimit, parseLanguagePack, type LanguagePack } from './language-pack.js';
import {
    digestString, DirectoryError, positiveInteger, sha256Hex, signedBytes, verifySignedDirectory,
    type DirectoryCheckpoint, type VerifiedDirectory
} from './signed-directory.js';
import { ExtensionDataError, objectFields, parseExtensionJson } from './strict-json.js';
import { parseThemePack, shortText, type ThemePack } from './theme-pack.js';
import { compareExtensionVersions, extensionApiVersion, versionString } from './versions.js';

export { DirectoryError as OfficialCatalogError, directoryLimit as officialCatalogLimit } from './signed-directory.js';
export const officialCatalogContext = 'KeeWebX official pack catalog v1\n';
export const officialPackLimit = languagePackLimit + 4096;
const metadataFields = ['kind', 'id', 'name', 'version', 'notes'];
const utf8 = new TextDecoder('utf-8', { fatal: true });

interface OfficialMetadata {
    readonly id: string;
    readonly kind: 'language' | 'theme';
    readonly name: string;
    readonly version: string;
    readonly minHostVersion?: string;
    readonly notes: string;
}

export interface OfficialEntry extends OfficialMetadata {
    readonly sha256: string;
    readonly bytes: number;
    readonly locale?: string;
}

export type VerifiedCatalog = VerifiedDirectory<OfficialEntry>;

// A deserialized catalog must pass signature verification again before use.
const verifiedCatalogs = new WeakSet<VerifiedCatalog>();

export type OfficialPack = OfficialMetadata & {
    readonly schemaVersion: 1;
    readonly apiVersion: typeof extensionApiVersion;
    readonly permissions: readonly [];
} & (
    { readonly kind: 'language'; readonly data: LanguagePack } |
    { readonly kind: 'theme'; readonly data: ThemePack }
);

function metadata(fields: Record<string, unknown>): OfficialMetadata {
    const id = shortText(fields.id, 96), kind = fields.kind;
    if ((kind !== 'language' && kind !== 'theme') || !id.startsWith('official.' + kind + '.') ||
        !/^official\.(language|theme)\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)) {
        throw new ExtensionDataError('schema', 'Use a matching official language or theme ID.');
    }
    const version = versionString(fields.version);
    if (version.split('+')[0].includes('-')) {
        throw new ExtensionDataError('version', 'Official packs require a stable release version.');
    }
    const value: OfficialMetadata = {
        id, kind, name: shortText(fields.name, 64), version, notes: shortText(fields.notes, 512)
    };
    return 'minHostVersion' in fields ? { ...value, minHostVersion: versionString(fields.minHostVersion) } : value;
}

function officialLocale(value: unknown): string {
    languageLocale(value);
    if (Intl.getCanonicalLocales(value)[0] !== value) {
        throw new ExtensionDataError('schema', 'Use a canonical language tag.');
    }
    return value;
}

/** Structural validation only. Downloads must also pass verifyOfficialPack. */
export function parseOfficialPack(text: string, hostVersion?: string): OfficialPack {
    const fields = objectFields(parseExtensionJson(text, officialPackLimit),
        [...metadataFields, 'schemaVersion', 'apiVersion', 'permissions', 'data'], ['minHostVersion']);
    if (fields.schemaVersion !== 1 || fields.apiVersion !== extensionApiVersion) {
        throw new ExtensionDataError('version', 'Unsupported official pack format.');
    }
    if (!Array.isArray(fields.permissions) || fields.permissions.length) {
        throw new ExtensionDataError('schema', 'Official packs cannot request permissions.');
    }
    const info = metadata(fields);
    if (hostVersion !== undefined) {
        versionString(hostVersion);
        if (info.minHostVersion && compareExtensionVersions(hostVersion, info.minHostVersion) < 0) {
            throw new ExtensionDataError('version', 'This pack requires a newer app version.');
        }
    }
    const manifest = { ...info, schemaVersion: 1, apiVersion: extensionApiVersion, permissions: [] } as const;
    const inner = JSON.stringify(fields.data);
    if (info.kind === 'language') {
        const data = parseLanguagePack(inner);
        officialLocale(data.locale);
        if (data.name !== info.name) throw new ExtensionDataError('schema', 'Language names must match.');
        return { ...manifest, kind: 'language', data };
    }
    const data = parseThemePack(inner);
    if (data.contributes.length !== 1) {
        throw new ExtensionDataError('schema', 'Provide exactly one official theme pair.');
    }
    if (data.name !== info.name || data.version !== info.version || data.minHostVersion !== info.minHostVersion) {
        throw new ExtensionDataError('schema', 'Theme name and versions must match the official manifest.');
    }
    return { ...manifest, kind: 'theme', data };
}

function validateEntry(value: unknown): OfficialEntry {
    const fields = objectFields(value, [...metadataFields, 'sha256', 'bytes'], ['minHostVersion', 'locale']);
    const entry = { ...metadata(fields), sha256: digestString(fields.sha256), bytes: positiveInteger(fields.bytes, officialPackLimit) };
    if (entry.kind === 'language') {
        return { ...entry, locale: officialLocale(fields.locale) };
    }
    if ('locale' in fields) throw new ExtensionDataError('schema', 'Only languages can declare a locale.');
    return entry;
}

export function signedOfficialBytes(payload: Uint8Array): Uint8Array<ArrayBuffer> {
    return signedBytes(officialCatalogContext, payload);
}

export async function verifyOfficialCatalog(text: string, roots: ReadonlyMap<string, string>,
    checkpoint?: DirectoryCheckpoint, now = Date.now()): Promise<VerifiedCatalog> {
    const catalog = await verifySignedDirectory(officialCatalogContext, validateEntry, text, roots, checkpoint, now);
    const locales = catalog.entries.filter(entry => entry.kind === 'language').map(entry => entry.locale);
    if (new Set(locales).size !== locales.length) throw new ExtensionDataError('schema', 'Duplicate language locale.');
    verifiedCatalogs.add(catalog);
    return catalog;
}

export async function verifyOfficialPack(data: Uint8Array<ArrayBuffer>, entry: OfficialEntry,
    catalog: VerifiedCatalog, hostVersion?: string, now = Date.now()): Promise<OfficialPack> {
    if (!verifiedCatalogs.has(catalog)) throw new DirectoryError('signature', 'Verify the official catalog before use.');
    if (catalog.expiresAt <= now) throw new DirectoryError('expired', 'Refresh the catalog before installation.');
    if (catalog.withdrawn.includes(entry.sha256)) throw new DirectoryError('withdrawn', 'The pack was withdrawn.');
    if (!catalog.entries.includes(entry) || data.length !== entry.bytes) {
        throw new DirectoryError('integrity', 'The pack does not match the verified catalog.');
    }
    // Keep a private snapshot across the asynchronous digest check.
    const bytes = new Uint8Array(data);
    if (await sha256Hex(bytes) !== entry.sha256) {
        throw new DirectoryError('integrity', 'The pack digest does not match the verified catalog.');
    }
    const pack = parseOfficialPack(utf8.decode(bytes), hostVersion);
    if (pack.kind !== entry.kind || pack.id !== entry.id || pack.version !== entry.version || pack.name !== entry.name ||
        pack.minHostVersion !== entry.minHostVersion || pack.notes !== entry.notes ||
        (pack.kind === 'language' && pack.data.locale !== entry.locale)) {
        throw new DirectoryError('integrity', 'The pack manifest does not match the verified catalog.');
    }
    return pack;
}
