import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changedFiles, commands, testPlan } from '../test-changed';

test('empty and unknown diffs run everything, including mixed and shared changes', () => {
    const full = { tests: ['*'], web: true, client: true, connect: true, core: true };
    expect(testPlan([])).toEqual(full);
    expect(changedFiles('0'.repeat(40), true)).toEqual([]);
    expect(changedFiles('', true)).toEqual([]);
    for (const path of ['bun.lock', 'package.json', 'scripts/check-boundaries.ts', 'shared/mesh/src/index.ts',
        'core/ui/src/unlock.tsx', '.github/workflows/ci.yml', 'extensions/tsconfig.json', 'extensions/new/index.ts',
        'extensions/webdav/package.json', 'extensions/connect/client/webpack.config.ts', 'docs/build.ts']) {
        expect(testPlan(['README.md', 'extensions/themes/index.ts', path]), path).toEqual(full);
    }
    expect(commands(full.tests)).toEqual([['test']]);
});

test('CI compares commits, local plans include renames, deletions, staged and untracked edits', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keewebx-changes-'));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Tests', '-c',
        'user.email=tests@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
    try {
        git('init', '-q');
        for (const file of ['README.md', 'old.ts', 'removed.ts']) writeFileSync(join(cwd, file), file);
        git('add', '.');
        git('commit', '-qm', 'base');
        const base = git('rev-parse', 'HEAD');
        git('mv', 'old.ts', 'renamed.ts');
        git('commit', '-qm', 'rename');
        git('rm', 'removed.ts');
        writeFileSync(join(cwd, 'README.md'), 'changed');
        writeFileSync(join(cwd, 'new.ts'), 'new');
        expect(changedFiles(base, true, cwd).sort()).toEqual(['old.ts', 'renamed.ts']);
        expect(changedFiles(base, false, cwd).sort()).toEqual([
            'README.md', 'new.ts', 'old.ts', 'removed.ts', 'renamed.ts'
        ]);
    } finally {
        rmSync(cwd, { recursive: true, force: true });
    }
});

test('documentation skips browsers, Headless still exercises core SQLite exchange', () => {
    const docs = testPlan(['README.md', 'docs/self-host.md', 'ARCHITECTURE.md', 'core/ui/docs/single-app.md',
        'screenshots/mesh-sharing.png']);
    expect(docs).toEqual({ tests: [], web: false, client: false, connect: false, core: false });
    expect(commands(docs.tests)).toEqual([['check:boundaries']]);
    expect(testPlan(['docs/setup.md', 'companions/headless/src/cli.ts'])).toEqual({
        tests: ['headless', 'mesh-extension'], web: false, client: false, connect: false, core: true
    });
});

test('bundled adapters keep the host and their consumers without building the database twice', () => {
    const changes = ['extensions/keewebx-mesh/settings.tsx', 'extensions/linked-local-file/contract.ts',
        'extensions/themes/theme.ts', 'extensions/webdav/browser-auth/index.ts', 'extensions/keewebx-mesh/backup/index.ts'];
    const plan = testPlan(changes);
    expect(plan).toEqual({
        web: true, core: true, connect: true, client: false,
        tests: ['mesh-extension', 'headless', 'ui', 'vault', 'themes', 'webdav', 'browser-auth']
    });
    const steps = commands(plan.tests);
    expect(steps.slice(0, 2)).toEqual([['--filter', '@keewebx/db', 'build'], ['check:boundaries']]);
    expect(steps[2]).toEqual(['--sequential', ...plan.tests.flatMap(name => ['--filter', '@keewebx/' + name]), 'test']);
});

test('the standalone Connect client keeps browser integration but its bundled userscript also needs web tests', () => {
    const paths = ['extensions/connect/client/src/background/identity.ts'];
    expect(testPlan(paths)).toEqual({
        tests: ['connect-sdk', 'connect', 'diagnostics', 'client-extension', 'ui', 'vault'],
        web: false, core: true, connect: true, client: true
    });
    for (const path of ['extensions/connect/client/userscript/src/settings.ts', 'extensions/webdav/address.ts']) {
        expect(testPlan([...paths, path])).toMatchObject({ web: true, core: true, connect: true, client: true });
    }
});

test('Connect SDK, app, shared autofill and userscript changes select both consumers', () => {
    for (const file of ['shared/connect/src/legacy/contract.ts', 'shared/connect/src/mesh/client.ts',
        'shared/connect/tests/approval.test.ts', 'extensions/connect/app/mesh/approval.ts',
        'extensions/connect/client/autofill/form-fill.ts', 'extensions/connect/client/userscript/mesh/index.ts']) {
        expect(testPlan([file]), file).toEqual({
            tests: ['connect-sdk', 'connect', 'diagnostics', 'client-extension', 'ui', 'vault'],
            web: true, core: true, connect: true, client: true
        });
    }
    expect(testPlan(['shared/connect/package.json']).tests).toEqual(['*']);
});

test('CI keeps required checks unconditional and reads only known browser flags', () => {
    const yaml = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const { jobs } = Bun.YAML.parse(yaml) as { jobs: Record<string, {
        needs?: string; if?: string; outputs?: Record<string, string>; steps: { run?: string }[]
    }> };
    expect(jobs.typecheck.if).toBeUndefined();
    expect(jobs.test.if).toBeUndefined();
    expect(jobs.test.steps.map(s => s.run)).toContain('bun run test');
    expect(jobs['e2e-new-interface-core'].if).toBe("needs.typecheck.outputs.core != 'false'");
    for (const [name, job] of Object.entries(jobs)) {
        if (!name.startsWith('e2e-')) continue;
        expect(job.needs, name).toBe('typecheck');
        const flag = job.if?.match(/^needs\.typecheck\.outputs\.(web|connect|client|core) != 'false'$/)?.[1];
        expect(flag, name).toBeDefined();
        expect(jobs.typecheck.outputs?.[flag!]).toBe('${{ steps.scope.outputs.' + flag + ' }}');
    }
});

test('language catalogs exercise the extension and editor without unrelated companion builds', () => {
    expect(testPlan(['extensions/languages/packs/es-ES.json'])).toEqual({
        web: true, client: false, connect: true, core: true, tests: ['languages', 'ui', 'vault']
    });
    expect(testPlan(['extensions/languages/package.json']).tests).toEqual(['*']);
});
