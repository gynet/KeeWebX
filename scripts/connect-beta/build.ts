import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { betaCompanion, betaLogin, betaVersion, buildInstaller } from '../../extensions/connect/client/userscript/mesh/build';
import { defaultDiscoveryRelays } from '../../shared/p2p/src/transport';
import { page } from './pages';

const installerName = `keewebx-connect-mesh-${betaVersion}.user.js`;

async function clientBundle() {
    const result = await Bun.build({
        entrypoints: [join(import.meta.dir, 'client.ts')],
        target: 'browser', format: 'iife', minify: true,
        define: {
            __CONNECT_LAB_LOGIN__: JSON.stringify(betaLogin),
            __CONNECT_LAB_COMPANION__: JSON.stringify(betaCompanion)
        }
    });
    if (!result.success || result.outputs.length !== 1) {
        throw new AggregateError(result.logs, 'Cannot build the Connect companion');
    }
    return result.outputs[0].text();
}

function policy(companion: boolean) {
    return [
        "default-src 'none'", "base-uri 'none'", "form-action 'none'", "style-src 'self'", "img-src 'self'",
        companion ? "script-src 'self'" : "script-src 'none'",
        companion ? 'connect-src ' + defaultDiscoveryRelays().join(' ') : "connect-src 'none'"
    ].join('; ');
}

// frame-ancestors requires an actual response header. Both origins must retain
// their cross-origin opener for the isolated, one-use MessagePort handoff.
function headers(csp: string) {
    return `/*
  Content-Security-Policy: ${csp}; frame-ancestors 'none'
  Cross-Origin-Opener-Policy: unsafe-none
  Cross-Origin-Resource-Policy: same-origin
  Cache-Control: no-store
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()
`;
}

export async function buildBeta(directory: string) {
    if (!directory?.trim()) throw Error('Usage: bun run scripts/connect-beta/build.ts <output-directory>');
    const output = resolve(directory);
    await mkdir(output, { recursive: true });
    if (!(await lstat(output)).isDirectory() || (await readdir(output)).length) {
        throw Error('Choose an empty output directory for the Connect Beta package.');
    }
    const [script, installer, styles, icon] = await Promise.all([
        clientBundle(), buildInstaller(), Bun.file(join(import.meta.dir, 'styles.css')).text(),
        Bun.file(join(import.meta.dir, 'icon.svg')).text()
    ]);
    const integrity = 'sha384-' + createHash('sha384').update(script).digest('base64');
    const write = (path: string, content: string) => writeFile(join(output, path), content, { flag: 'wx' });
    await mkdir(join(output, 'sites'));
    for (const site of ['login', 'companion'] as const) {
        const root = 'sites/' + site;
        const csp = policy(site === 'companion');
        await mkdir(join(output, root));
        await write(root + '/_headers', headers(csp));
        await write(root + '/styles.css', styles);
        await write(root + '/icon.svg', icon);
        await write(root + '/index.html', page(site, csp, integrity));
        if (site === 'companion') {
            // Serve join.html as /join. A redirect to /join/ invalidates the pin.
            await write(root + '/join.html', page('join', csp, integrity));
            await write(root + '/client.js', script);
        }
    }
    await write(installerName, installer);
}

if (import.meta.main) {
    if (Bun.argv.length !== 3) throw Error('Usage: bun run scripts/connect-beta/build.ts <output-directory>');
    await buildBeta(Bun.argv[2]);
    console.log('Built Connect Mesh Beta ' + betaVersion + ' in ' + resolve(Bun.argv[2]));
}
