import { objectFields } from './strict-json';
import { parseThemePack, shortText, themePackId, themePackLimit, type ThemePack } from './theme-pack';
import { versionString } from './versions';
import {
    digestString, DirectoryError as ThemeDirectoryError, positiveInteger, sha256Hex, signedBytes,
    verifySignedDirectory, type DirectoryCheckpoint, type VerifiedDirectory
} from './signed-directory';

export { DirectoryError as ThemeDirectoryError, directoryLimit as themeDirectoryLimit, sha256Hex,
    type DirectoryCheckpoint } from './signed-directory';

export const themeDirectoryContext = 'KeeWebX theme directory v1\n';
const utf8 = new TextDecoder('utf-8', { fatal: true });

export interface ThemeDirectoryEntry {
    readonly id: string;
    readonly version: string;
    readonly name: string;
    readonly author: string;
    readonly publisher: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly minHostVersion?: string;
}

export type VerifiedThemeDirectory = VerifiedDirectory<ThemeDirectoryEntry>;

export function signedDirectoryBytes(payload: Uint8Array): Uint8Array<ArrayBuffer> {
    return signedBytes(themeDirectoryContext, payload);
}

export function validateDirectoryEntry(value: unknown): ThemeDirectoryEntry {
    const entry = objectFields(value, ['id', 'version', 'name', 'author', 'publisher', 'sha256', 'bytes'], ['minHostVersion']);
    const result = {
        id: themePackId(entry.id), version: versionString(entry.version), name: shortText(entry.name, 60),
        author: shortText(entry.author, 60), publisher: shortText(entry.publisher, 80), sha256: digestString(entry.sha256),
        bytes: positiveInteger(entry.bytes, themePackLimit)
    };
    return 'minHostVersion' in entry ? { ...result, minHostVersion: versionString(entry.minHostVersion) } : result;
}

export async function verifyThemeDirectory(text: string, roots: ReadonlyMap<string, string>,
    checkpoint?: DirectoryCheckpoint, now = Date.now()): Promise<VerifiedThemeDirectory> {
    return verifySignedDirectory(themeDirectoryContext, validateDirectoryEntry, text, roots, checkpoint, now);
}

export async function verifyDirectoryTheme(data: Uint8Array<ArrayBuffer>, entry: ThemeDirectoryEntry,
    directory: VerifiedThemeDirectory, hostVersion?: string, now = Date.now()): Promise<ThemePack> {
    if (directory.expiresAt <= now) throw new ThemeDirectoryError('expired', 'Refresh the directory to install a theme.');
    if (directory.withdrawn.includes(entry.sha256)) throw new ThemeDirectoryError('withdrawn', 'The theme was withdrawn.');
    if (!directory.entries.includes(entry) || data.length !== entry.bytes || await sha256Hex(data) !== entry.sha256) {
        throw new ThemeDirectoryError('integrity', 'The theme bytes do not match the verified directory.');
    }
    const pack = parseThemePack(utf8.decode(data), hostVersion);
    if (pack.id !== entry.id || pack.version !== entry.version || pack.name !== entry.name || pack.author !== entry.author ||
        pack.minHostVersion !== entry.minHostVersion) {
        throw new ThemeDirectoryError('integrity', 'The theme manifest does not match the verified directory.');
    }
    return pack;
}
