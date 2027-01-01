import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkWebPackageFiles } from '../web-package-files.mjs';

test('only reviewed web assets enter a release archive', () => {
    const root = mkdtempSync(join(tmpdir(), 'web-files-'));
    try {
        mkdirSync(join(root, 'js'));
        mkdirSync(join(root, 'official-packs/packages'), { recursive: true });
        writeFileSync(join(root, 'js/next.js'), 'test');
        writeFileSync(join(root, 'official-packs/packages', 'a'.repeat(64) + '.kwx.json'), '{}');
        checkWebPackageFiles(root);
        for (const name of ['.env', 'js/next.js.map', 'js/debug.js', 'backup.kdbx', 'official-packs/test.key']) {
            writeFileSync(join(root, name), 'synthetic');
            expect(() => checkWebPackageFiles(root)).toThrow('Unexpected file');
            rmSync(join(root, name));
        }
        symlinkSync('next.js', join(root, 'js/mesh-qr.js'));
        expect(() => checkWebPackageFiles(root)).toThrow('Unexpected file');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
