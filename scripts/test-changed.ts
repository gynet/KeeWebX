import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');

// Bundled extensions run inside the editor. Keep host tests even for adapters
// without their own suite. The standalone Connect package has its own browser jobs.
const workspaces = {
    'keewebx-mesh': ['mesh-extension', 'headless'],
    'linked-local-file': ['mesh-extension'],
    languages: ['languages'],
    themes: ['themes'],
    webdav: ['webdav', 'browser-auth'],
    connect: ['connect-sdk', 'connect', 'diagnostics', 'client-extension']
};

export function testPlan(files: string[]) {
    const tests = new Set<string>();
    let web = false, client = false, headless = false;
    const full = { web: true, client: true, connect: true, core: true, tests: ['*'] };
    if (!files.length) return full;
    for (const file of files) {
        if (/^(README|ARCHITECTURE|(?:core\/ui\/)?docs\/[^\n]+)\.md$/.test(file) ||
            /^screenshots\/[a-z0-9-]+\.png$/.test(file)) continue;
        // Unknown extensions, package manifests, build settings and shared
        // libraries may affect consumers anywhere in the workspace.
        const languagePack = /^extensions\/languages\/packs\/[a-zA-Z0-9-]+\.json$/.test(file);
        if ((!languagePack && !/\.(?:tsx?|css)$/.test(file)) || /(?:^|\/)[^/]*\.config\.ts$/.test(file)) return full;
        if (/^companions\/headless\/(?:src|tests)\//.test(file)) {
            headless = true;
            tests.add('headless');
            // Mesh's member exchange tests import the Headless store directly.
            tests.add('mesh-extension');
            continue;
        }
        // The Connect SDK and shared autofill helpers feed both the bundled
        // userscript and the standalone browser extension.
        const name = /^shared\/connect\/(?:src|tests)\//.test(file)
            ? 'connect' : /^extensions\/([^/]+)\//.exec(file)?.[1];
        if (!name || !Object.hasOwn(workspaces, name)) return full;
        if (name === 'connect') client = true;
        // The userscript installer is bundled into the web build.
        if (!/^extensions\/connect\/client\/(?:src|tests|e2e)\//.test(file)) web = true;
        for (const test of workspaces[name as keyof typeof workspaces]) tests.add(test);
        tests.add('ui');
        tests.add('vault');
    }
    // next-queue-sqlite and next-presentation-help use Headless and Connect.
    const connect = web || client;
    return { web, client, connect, core: connect || headless, tests: [...tests] };
}

export function changedFiles(base: string, ci: boolean, cwd = root): string[] {
    function git(...args: string[]) {
        return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    }
    try {
        if (!base || base.startsWith('-') || (ci && !/^[0-9a-f]{40}$/.test(base))) return [];
        // CI compares the actual previous tree with the checkout (including the
        // PR merge commit). Locally also cover staged, unstaged and untracked files.
        const from = ci ? base : git('merge-base', base, 'HEAD').trim();
        const diff = ['diff', '--no-renames', '--name-only', '-z'];
        const names = ci ? git(...diff, from, 'HEAD', '--') :
            git(...diff, '--cached', from, '--') + git(...diff, '--') + git('ls-files', '--others', '--exclude-standard', '-z');
        return [...new Set(names.split('\0').filter(Boolean))];
    } catch {
        // A shallow checkout, force push or missing base must never skip tests.
        return [];
    }
}

export function commands(tests: string[]) {
    if (tests.includes('*')) return [['test']];
    if (!tests.length) return [['check:boundaries']];
    return [
        ['--filter', '@keewebx/db', 'build'],
        ['check:boundaries'],
        ['--sequential', ...tests.flatMap(name => ['--filter', '@keewebx/' + name]), 'test']
    ];
}

if (import.meta.main) {
    const args = process.argv.slice(2);
    const ci = args[0] === '--ci';
    const preview = args[0] === '--plan';
    if (ci || preview) args.shift();
    if (args.length > (ci ? 0 : 1) || args[0]?.startsWith('-')) {
        console.error('Usage: bun run test:changed [--plan] [base-ref]');
        process.exit(1);
    }
    const base = ci ? process.env.CI_BASE || '' : args[0] || 'origin/master';
    const files = changedFiles(base, ci);
    const { tests, ...browsers } = testPlan(files);
    if (!files.length) console.log('Empty or unavailable diff. Running all checks.');
    console.log('Browser CI:', browsers);
    if (ci) {
        for (const [key, value] of Object.entries(browsers)) appendFileSync(process.env.GITHUB_OUTPUT!, key + '=' + value + '\n');
    } else {
        for (const args of commands(tests)) {
            console.log('bun run ' + args.join(' '));
            if (!preview) {
                const result = Bun.spawnSync([process.execPath, 'run', ...args], { cwd: root, stdout: 'inherit', stderr: 'inherit' });
                if (!result.success) process.exit(result.exitCode || 1);
            }
        }
    }
}
