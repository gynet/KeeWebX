import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { signedDirectoryBytes, themeDirectoryLimit, verifyDirectoryTheme, verifyThemeDirectory } from '../../extension-contract/src/theme-directory';
import {
    officialPackLimit, parseOfficialPack, signedOfficialBytes, verifyOfficialCatalog, verifyOfficialPack, type OfficialEntry
} from '../../extension-contract/src/official';
import { parseExtensionJson } from '../../extension-contract/src/strict-json';
import { parseThemePack, shortText, themePackLimit } from '../../extension-contract/src/theme-pack';

async function readLimited(path: string, limit: number) {
    const info = await stat(path);
    if (!info.isFile()) throw new Error('Choose a regular file.');
    if (info.size > limit) throw new Error('The input exceeds the size limit.');
    const bytes = await readFile(path);
    if (bytes.length > limit) throw new Error('The input exceeds the size limit.');
    return bytes;
}

export async function directoryEntry(path: string, publisher: string) {
    const bytes = await readLimited(path, themePackLimit);
    const { id, version, author, name, minHostVersion } = parseThemePack(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return {
        id, version, author, name, publisher: shortText(publisher, 80),
        sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.byteLength, minHostVersion
    };
}

async function signEnvelope(payload: Buffer, keyPath: string, signingBytes: typeof signedDirectoryBytes) {
    const privateKey = createPrivateKey(await readLimited(keyPath, 16 * 1024));
    if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
        throw new Error('Use a P-256 private key to sign the directory.');
    }
    const key = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
    const spki = key.toString('base64url');
    const keyId = createHash('sha256').update(key).digest('hex').slice(0, 24);
    const signature = sign('sha256', signingBytes(payload), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    const envelope = JSON.stringify({ keyId, payload: payload.toString('base64url'), signature: signature.toString('base64url') });
    return { envelope: envelope + '\n', roots: new Map([[keyId, spki]]) };
}

export async function signDirectory(path: string, keyPath: string, output: string) {
    const payload = await readLimited(path, themeDirectoryLimit);
    const { envelope, roots } = await signEnvelope(payload, keyPath, signedDirectoryBytes);
    await verifyThemeDirectory(envelope, roots);
    await writeFile(output, envelope, { flag: 'wx' });
    return Object.fromEntries(roots);
}

export async function readOfficial(path: string, hostVersion?: string) {
    const data = new Uint8Array(await readLimited(path, officialPackLimit));
    const pack = parseOfficialPack(new TextDecoder('utf-8', { fatal: true }).decode(data), hostVersion);
    return { data, pack };
}

/** Prepare a fresh, offline release. No package code or network is involved. */
export async function signOfficial(keyPath: string, output: string, sequence: number,
    paths: readonly string[], withdrawn: readonly string[] = []) {
    if (paths.length > 250 || withdrawn.length > 500 || (!paths.length && !withdrawn.length)) {
        throw new Error('Supply up to 250 official packages or 500 withdrawn digests.');
    }
    const entries: OfficialEntry[] = [];
    const files = new Map<string, Uint8Array<ArrayBuffer>>();
    for (const path of paths) {
        const { data, pack } = await readOfficial(path);
        const { id, kind, name, version, minHostVersion, notes } = pack;
        const sha256 = createHash('sha256').update(data).digest('hex');
        entries.push({ id, kind, name, version, minHostVersion, notes, sha256, bytes: data.byteLength,
            locale: pack.kind === 'language' ? pack.data.locale : undefined });
        if (!withdrawn.includes(sha256)) files.set(sha256 + '.kwx.json', data);
    }
    const publishedAt = Date.now();
    const payload = Buffer.from(JSON.stringify({
        schemaVersion: 1, sequence, publishedAt, expiresAt: publishedAt + 30 * 86400000, entries, withdrawn
    }));
    const { envelope, roots } = await signEnvelope(payload, keyPath, signedOfficialBytes);
    const catalog = await verifyOfficialCatalog(envelope, roots);
    for (const entry of catalog.entries) {
        if (catalog.withdrawn.includes(entry.sha256)) continue;
        await verifyOfficialPack(files.get(entry.sha256 + '.kwx.json')!, entry, catalog);
    }
    await writeDirectory(output, envelope, files);
    return Object.fromEntries(roots);
}

async function readTrustedKeys(path: string) {
    const limit = 16 * 1024;
    const data = await readLimited(path, limit);
    const value = parseExtensionJson(new TextDecoder('utf-8', { fatal: true }).decode(data), limit);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Provide an object of trusted public P-256 keys.');
    }
    const keys = new Map<string, string>();
    for (const [id, spki] of Object.entries(value)) {
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id) || typeof spki !== 'string' ||
            spki.length > 250 || !/^[a-zA-Z0-9_-]+$/.test(spki)) {
            throw new Error('Use public P-256 keys in base64url SPKI form.');
        }
        const key = createPublicKey({ key: Buffer.from(spki, 'base64url'), format: 'der', type: 'spki' });
        if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
            throw new Error('Use public P-256 keys in base64url SPKI form.');
        }
        keys.set(id, spki);
    }
    if (!keys.size) throw new Error('Provide at least one trusted public key.');
    return keys;
}

export async function stageDirectory(catalog: string, keysPath: string, packages: string, output: string) {
    const catalogBytes = await readLimited(catalog, themeDirectoryLimit);
    const roots = await readTrustedKeys(keysPath);
    const envelope = new TextDecoder('utf-8', { fatal: true }).decode(catalogBytes);
    const directory = await verifyThemeDirectory(envelope, roots);
    const withdrawn = new Set(directory.withdrawn);
    const files = new Map<string, Uint8Array<ArrayBuffer>>();
    for (const entry of directory.entries) {
        if (withdrawn.has(entry.sha256)) continue;
        const name = entry.sha256 + '.kwx.json';
        const data = new Uint8Array(await readLimited(join(packages, name), entry.bytes));
        await verifyDirectoryTheme(data, entry, directory);
        files.set(name, data);
    }

    await writeDirectory(output, catalogBytes, files);
    return Object.fromEntries(roots);
}

async function writeDirectory(output: string, catalogBytes: string | Uint8Array, files: ReadonlyMap<string, Uint8Array>) {
    // Claim a new directory so repeat runs cannot overwrite an existing stage.
    await mkdir(output);
    try {
        const destination = join(output, 'packages');
        await mkdir(destination);
        for (const [name, data] of files) {
            await writeFile(join(destination, name), data, { flag: 'wx' });
        }
        const pending = join(output, '.catalog.json');
        await writeFile(pending, catalogBytes, { flag: 'wx' });
        await rename(pending, join(output, 'catalog.json'));
    } catch (error) {
        await rm(output, { recursive: true, force: true });
        throw error;
    }
}
