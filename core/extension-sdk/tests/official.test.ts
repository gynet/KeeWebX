import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { verifyOfficialCatalog, verifyOfficialPack } from '../../extension-contract/src/official';

test('offline CLI stages only valid official packs and can sign an independent update and withdrawal', async () => {
    const work = await mkdtemp(join(tmpdir(), 'keewebx-official-'));
    try {
        const cli = (...args: string[]) => Bun.spawnSync(['node', resolve(import.meta.dir, '../dist/cli.js'), ...args], { cwd: work });
        function run(...args: string[]) {
            const result = cli(...args);
            expect(result.exitCode, result.stderr.toString()).toBe(0);
            return result.stdout.toString().trim();
        }
        const language = run('pack-official', resolve(import.meta.dir, '../examples/official-language.json'), '--host-version', '0.4.16');
        const theme = run('pack-official', resolve(import.meta.dir, '../examples/official-theme.json'));
        expect(language).toBe('official.language.it-it-1.0.1.kwx.json');
        expect(theme).toBe('official.theme.tide-1.0.0.kwx.json');

        const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        await writeFile(join(work, 'key.pem'), privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
        const keyMap = run('sign-official', 'key.pem', 'release', '1', language, theme);
        const roots = new Map<string, string>(Object.entries(JSON.parse(keyMap)));
        const text = await readFile(join(work, 'release/catalog.json'), 'utf8');
        const catalog = await verifyOfficialCatalog(text, roots);
        expect(catalog.entries.map(entry => entry.kind)).toEqual(['language', 'theme']);
        expect((await readdir(join(work, 'release'))).sort()).toEqual(['catalog.json', 'packages']);
        for (const entry of catalog.entries) {
            const bytes = new Uint8Array(await readFile(join(work, 'release/packages', entry.sha256 + '.kwx.json')));
            expect((await verifyOfficialPack(bytes, entry, catalog)).id).toBe(entry.id);
        }
        const original = JSON.parse(await readFile(join(work, language), 'utf8'));
        await writeFile(join(work, 'change.json'), JSON.stringify({ ...original, notes: 'More translations' }));
        expect(cli('pack-official', 'change.json').stderr.toString()).toContain('Bump the pack version');
        const change = { ...original, version: '1.1.0', minHostVersion: '0.5.0', notes: 'More translations' };
        await writeFile(join(work, 'change.json'), JSON.stringify(change));
        expect(cli('pack-official', 'change.json', '--host-version', '0.4.16').exitCode).not.toBe(0);
        const update = run('pack-official', 'change.json');
        const digest = catalog.entries[1].sha256;
        expect(run('sign-official', 'key.pem', 'next', '2', update, '--withdraw', digest)).toBe(keyMap);
        const next = await verifyOfficialCatalog(await readFile(join(work, 'next/catalog.json'), 'utf8'), roots, catalog);
        expect(next.entries[0].version).toBe('1.1.0');
        expect(next.withdrawn).toEqual([digest]);
        expect(await readdir(join(work, 'next/packages'))).toEqual([next.entries[0].sha256 + '.kwx.json']);
        await expect(verifyOfficialCatalog(text, roots, next)).rejects.toThrow('older');

        expect(cli('sign-official', 'key.pem', 'next', '3', update).exitCode).not.toBe(0);
        expect(cli('sign-official', 'key.pem', 'bad', '3', update, language).exitCode).not.toBe(0);
        await writeFile(join(work, 'invalid.json'), JSON.stringify({ ...original, permissions: ['network'] }));
        expect(cli('sign-official', 'key.pem', 'bad', '3', 'invalid.json').exitCode).not.toBe(0);
        await expect(access(join(work, 'bad'))).rejects.toThrow();
    } finally {
        await rm(work, { recursive: true, force: true });
    }
}, 20000);
