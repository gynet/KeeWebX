import { expect, test } from 'bun:test';
import {
    officialCatalogLimit, officialPackLimit, parseOfficialPack, signedOfficialBytes, verifyOfficialCatalog, verifyOfficialPack
} from '../src/official';
import { sha256Hex, signedDirectoryBytes, verifyThemeDirectory } from '../src/theme-directory';
import { fixturePack } from './fixture';

const now = Date.UTC(2026, 10, 1);
const encoder = new TextEncoder();
const language = {
    schemaVersion: 1, apiVersion: 1, kind: 'language', id: 'official.language.it-it', name: 'Italiano',
    version: '1.0.0', minHostVersion: '0.4.16', notes: 'New translations', permissions: [],
    data: { schemaVersion: 1, apiVersion: 1, name: 'Italiano', locale: 'it-IT', messages: { 'Save {}': 'Salva {}' } }
};
const theme = {
    ...language, id: 'official.theme.harbor', kind: 'theme', name: 'Harbor', notes: 'New colors',
    data: fixturePack({ minHostVersion: language.minHostVersion })
};
const parse = (value: unknown, host?: string) => parseOfficialPack(JSON.stringify(value), host);

test('official packs allow a dictionary or one theme pair with no permissions', () => {
    expect(parse(language, '0.4.16')).toEqual(language);
    expect(parse(theme).kind).toBe('theme');
    for (const changes of [
        { kind: 'worker' }, { id: 'official.theme.it-it' }, { id: 'official.language.it/it' }, { id: 'community.locale' },
        { version: '01.0.0' }, { version: '1.0.0-rc.1' }, { minHostVersion: '0.4' }, { name: 'Different' },
        { notes: 'Unsafe\u202e' }, { schemaVersion: 2 }, { apiVersion: 0 }, { permissions: ['vault'] },
        { permissions: undefined }, { permissions: {} }, { scripts: [] }, { url: '/other' }, { data: theme.data },
        { data: { ...language.data, locale: 'iw-IL' } }, { data: { ...language.data, messages: { 'Save {}': 'Salva' } } },
        { data: { ...language.data, worker: 'worker.js' } }
    ]) expect(() => parse({ ...language, ...changes })).toThrow();
    for (const changes of [
        { version: '2.0.0' }, { minHostVersion: undefined }, { name: 'Other' },
        { data: { ...theme.data, contributes: [...theme.data.contributes, { ...theme.data.contributes[0], id: 'other' }] } },
        { data: { ...theme.data, permissions: [] } }
    ]) expect(() => parse({ ...theme, ...changes })).toThrow();
    expect(() => parseOfficialPack(JSON.stringify(language).replace('"Save {}"', '"Save {}":"x","Save {}"'))).toThrow('duplicate');
    expect(() => parseOfficialPack(' '.repeat(officialPackLimit + 1))).toThrow('size limit');
    expect(() => parse(theme, '0.4.16-rc.1')).toThrow('newer app');
});

async function fixture() {
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const spki = Buffer.from(await crypto.subtle.exportKey('spki', keys.publicKey)).toString('base64url');
    const roots = new Map([['example', spki]]);
    const data = encoder.encode(JSON.stringify(language));
    const { id, kind, name, version, minHostVersion, notes } = language;
    const entry = { id, kind, name, version, minHostVersion, notes, locale: language.data.locale,
        sha256: await sha256Hex(data), bytes: data.byteLength };
    async function sign(overrides: object = {}, signingBytes = signedOfficialBytes) {
        const payload = encoder.encode(JSON.stringify({ schemaVersion: 1, sequence: 3, publishedAt: now, expiresAt: now + 1000,
            entries: [entry], withdrawn: [], ...overrides }));
        const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, signingBytes(payload));
        return JSON.stringify({ keyId: 'example', payload: Buffer.from(payload).toString('base64url'),
            signature: Buffer.from(signature).toString('base64url') });
    }
    return { roots, data, entry, sign };
}

test('official catalogs require independent trust, context, bounded validity and monotonic checkpoints', async () => {
    const { roots, sign } = await fixture();
    const text = await sign();
    const catalog = await verifyOfficialCatalog(text, roots, undefined, now);
    expect(await verifyOfficialCatalog(text, roots, catalog, now)).toEqual(catalog);
    await expect(verifyOfficialCatalog(text, new Map(), undefined, now)).rejects.toThrow('not trusted');
    await expect(verifyThemeDirectory(text, roots, undefined, now)).rejects.toThrow('signature');
    await expect(verifyOfficialCatalog(await sign({}, signedDirectoryBytes), roots, undefined, now)).rejects.toThrow('signature');
    await expect(verifyOfficialCatalog(' '.repeat(officialCatalogLimit + 1), roots)).rejects.toThrow('size limit');
    for (const changes of [{ sequence: 2 }, { entries: [] }]) {
        await expect(verifyOfficialCatalog(await sign(changes), roots, catalog, now)).rejects.toThrow('older');
    }
    for (const expiresAt of [now, now + 31 * 86400000]) {
        await expect(verifyOfficialCatalog(await sign({ expiresAt }), roots, undefined, now)).rejects.toThrow('validity');
    }
});

test('signed entries reject extra fields, duplicate locales and invalid package metadata', async () => {
    const { entry, roots, sign } = await fixture();
    for (const entries of [
        [entry, { ...entry, id: 'official.language.other' }], [{ ...entry, locale: undefined }],
        [{ ...entry, bytes: officialPackLimit + 1 }], [{ ...entry, sha256: 'bad' }], [{ ...entry, url: '/custom' }],
        [{ ...entry, kind: 'theme', id: 'official.theme.harbor' }], [{ ...entry, version: '2.0.0-beta' }]
    ]) await expect(verifyOfficialCatalog(await sign({ entries }), roots, undefined, now)).rejects.toThrow();
});

test('pack verification binds exact bytes and manifest to an active, unexpired catalog entry', async () => {
    const { data, entry, roots, sign } = await fixture();
    const catalog = await verifyOfficialCatalog(await sign(), roots, undefined, now);
    const item = catalog.entries[0];
    expect(await verifyOfficialPack(data, item, catalog, '0.4.16', now)).toEqual(language);
    await expect(verifyOfficialPack(data, item, catalog, '0.4.15', now)).rejects.toThrow('newer app');
    await expect(verifyOfficialPack(data, item, catalog, undefined, catalog.expiresAt)).rejects.toThrow('Refresh');
    await expect(verifyOfficialPack(data, item, { ...catalog }, undefined, now)).rejects.toThrow('Verify');
    expect(Object.isFrozen(item)).toBe(true);
    await expect(verifyOfficialPack(data, { ...item }, catalog, undefined, now)).rejects.toThrow('does not match');
    await expect(verifyOfficialPack(data.slice(1), item, catalog, undefined, now)).rejects.toThrow('does not match');
    const modified = data.slice();
    modified[0] ^= 1;
    await expect(verifyOfficialPack(modified, item, catalog, undefined, now)).rejects.toThrow('digest');
    for (const changes of [{ locale: 'it-CH' }, { notes: 'Other notes' }, { version: '2.0.0' }, { minHostVersion: undefined }]) {
        const other = await verifyOfficialCatalog(await sign({ entries: [{ ...entry, ...changes }] }), roots, undefined, now);
        await expect(verifyOfficialPack(data, other.entries[0], other, undefined, now)).rejects.toThrow('manifest');
    }
    const closed = await verifyOfficialCatalog(await sign({ withdrawn: [entry.sha256] }), roots, undefined, now);
    await expect(verifyOfficialPack(data, closed.entries[0], closed, undefined, now)).rejects.toThrow('withdrawn');
});
