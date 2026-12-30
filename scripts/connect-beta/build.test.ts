import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { betaCompanion, betaLogin, betaVersion, buildInstaller } from '../../extensions/connect/client/userscript/mesh/build';
import { defaultDiscoveryRelays } from '../../shared/p2p/src/transport';
import { buildBeta } from './build';

let temp: string;
let output: string;
const installer = `keewebx-connect-mesh-${betaVersion}.user.js`;
const read = (file: string) => Bun.file(join(output, file)).text();

beforeAll(async () => {
    temp = await mkdtemp(join(tmpdir(), 'connect-beta-'));
    output = join(temp, 'package');
    // Exercise the actual CLI in a clean Bun process, including the browser
    // resolver for nested workspace dependencies.
    execFileSync(process.execPath, ['run', join(import.meta.dir, 'build.ts'), output]);
}, 30_000);
afterAll(async () => { if (temp) await rm(temp, { recursive: true, force: true }); });

test('only the pinned userscript and two independent site roots ship', async () => {
    expect(await readdir(temp)).toEqual(['package']);
    expect((await readdir(output)).sort()).toEqual([installer, 'sites']);
    expect((await readdir(join(output, 'sites'))).sort()).toEqual(['companion', 'login']);
    expect((await readdir(join(output, 'sites/login'))).sort())
        .toEqual(['_headers', 'icon.svg', 'index.html', 'styles.css']);
    expect((await readdir(join(output, 'sites/companion'))).sort())
        .toEqual(['_headers', 'client.js', 'icon.svg', 'index.html', 'join.html', 'styles.css']);
    const script = await read(installer);
    expect(script).toBe(await buildInstaller());
    expect(script.match(/^\/\/ @match\s+.*$/gm)?.map(line => line.split(/\s+/).at(-1)))
        .toEqual([betaLogin + '/', betaCompanion + '/']);
    expect(script).not.toMatch(/\.keewebx\.test|unsafeWindow|indexedDB|connect\.fill\.v2/);
});

test('a nonempty directory or symlink cannot overwrite an existing build', async () => {
    const path = join(temp, 'redirect');
    await symlink(output, path, 'dir');
    try {
        await expect(buildBeta(path)).rejects.toThrow('empty output directory');
    } finally {
        await unlink(path);
    }
    await expect(buildBeta(output)).rejects.toThrow('empty output directory');
    await expect(buildBeta('')).rejects.toThrow('Usage');
});

test('the login page has no script or submit button and only two empty fields', async () => {
    const page = await read('sites/login/index.html');
    expect(page).toContain('Use synthetic data only');
    expect(page).toContain('<form action="/" method="post"');
    expect(page.match(/<input /g)).toHaveLength(2);
    expect(page).toContain('type="password"');
    expect(page).toContain(`href="${betaCompanion}/join" target="_blank" rel="noopener noreferrer"`);
    expect(page).not.toMatch(/<script|<button|value=|on\w+=["']javascript:|formtarget=|formaction=/i);
});

test('only the companion loads the pinned local client and it supports explicit comparison, cancellation and removal', async () => {
    const client = await read('sites/companion/client.js');
    const integrity = createHash('sha384').update(client).digest('base64');
    expect(client).toContain(betaCompanion);
    expect(client).toContain(betaLogin);
    expect(client).toContain('stun:stun.l.google.com:19302');
    expect(client).toContain('stun:stun.cloudflare.com:3478');
    expect(client).not.toMatch(/turns?:[a-z0-9.-]+:\d+|demo-only-123|KdbxFillSource|openDemoVault|sourceMappingURL=/i);
    for (const name of ['join', 'index']) {
        const page = await read('sites/companion/' + name + '.html');
        expect(page).toContain('Use synthetic data only');
        expect(page).toContain(betaLogin);
        expect(page.match(/<script .*?><\/script>/g))
            .toEqual([`<script defer src="/client.js" integrity="sha384-${integrity}"></script>`]);
        const ids = name === 'join' ? ['join', 'compare', 'matches', 'reject', 'forget', 'receive'] : ['cancel'];
        for (const id of ids) expect(page).toContain(`id="${id}"`);
        if (name === 'join') {
            expect(page).toContain('id="receive" hidden');
            expect(page).toContain('id="compare" hidden');
            expect(page).toContain('autocomplete="off"');
        }
    }
});

test('policy is closed by default and both origins allow only the necessary popup handoff', async () => {
    for (const site of ['login', 'companion']) {
        const headers = await read('sites/' + site + '/_headers');
        const page = await read('sites/' + site + '/index.html');
        const csp = page.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1];
        expect(headers).toContain(`Content-Security-Policy: ${csp}; frame-ancestors 'none'`);
        expect(headers).toContain('Cross-Origin-Opener-Policy: unsafe-none');
        expect(headers).toContain('Cache-Control: no-store');
        expect(headers).toContain('Referrer-Policy: no-referrer');
        expect(csp).toContain("default-src 'none'");
        expect(csp).toContain("form-action 'none'");
        expect(csp).not.toMatch(/unsafe-inline|unsafe-eval|\*/);
        expect(csp?.split('; ').find(value => value.startsWith('connect-src'))).toBe(site === 'login'
            ? "connect-src 'none'" : 'connect-src ' + defaultDiscoveryRelays().join(' '));
    }
});
