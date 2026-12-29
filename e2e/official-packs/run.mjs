import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Sign local fixtures offline. Keep this test build out of the app's dist/.
const work = mkdtempSync(join(tmpdir(), 'keewebx-packs-'));
try {
    const env = { ...process.env, KEEWEBX_STORAGE_NAMESPACE: '', KEEWEBX_PACK_FIXTURES: join(work, 'fixtures'),
        KEEWEBX_PACK_TEST_DIST: join(work, 'dist') };
    const run = (...args) => execFileSync('bun', args, { stdio: 'inherit', env });
    run('run', '--filter', '@keewebx/sdk', 'build');
    env.KEEWEBX_OFFICIAL_PACK_KEYS = execFileSync(process.execPath, ['e2e/official-packs/fixtures.mjs', env.KEEWEBX_PACK_FIXTURES],
        { encoding: 'utf8' });
    run('run', '--filter', '@keewebx/db', 'build');
    run('run', '--filter', '@keewebx/ui', 'build', '--output-path', env.KEEWEBX_PACK_TEST_DIST);
    run('x', '--no-install', 'playwright', 'test', '-c', 'e2e/official-packs/playwright.config.ts', ...process.argv.slice(2));
} finally {
    rmSync(work, { recursive: true, force: true });
}
