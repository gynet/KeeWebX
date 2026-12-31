import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { betaOrigin, betaVersion, buildInstaller } from '../../extensions/connect/client/userscript/mesh/build';
import { relayProvider } from './relay-provider';
import { defaultNetwork } from '../../extensions/keewebx-mesh/services';
import { page } from './pages';

async function clientBundle() {
    const result = await Bun.build({
        entrypoints: [join(import.meta.dir, 'client.ts')],
        target: 'browser', format: 'iife', minify: true,
        define: { __CONNECT_STUN__: JSON.stringify(defaultNetwork().stun) }
    });
    if (!result.success || result.outputs.length !== 1) {
        throw new AggregateError(result.logs, 'Cannot build the Connect demo');
    }
    const code = await result.outputs[0].text();
    // Escape only script end tags. A vendor diagnostic contains a literal
    // "</styles.css>" which has no effect in an HTML script element.
    return inline(code).replace(/<\/(?=script)/gi, '<\\/');
}

// Inline only local build artifacts. HTML parsers normalize line endings before
// checking CSP, so hash the exact normalized text inside each element.
function inline(text: string) {
    return text.replace(/\r\n?/g, '\n');
}

const hash = (text: string) => "'sha256-" + createHash('sha256').update(text).digest('base64') + "'";

export function connectSources(path?: string) {
    const sources = defaultNetwork().relays;
    if (path === undefined) return sources.join(' ');
    if (!/^\/[a-z0-9-]+\/[a-z0-9-]+$/.test(path)) throw Error('Invalid same-site relay endpoint');
    return [...sources, betaOrigin + path].join(' ');
}

export async function buildBeta(directory: string) {
    if (!directory?.trim()) throw Error('Usage: bun run scripts/connect-beta/build.ts <output-directory>');
    const output = resolve(directory);
    await mkdir(output, { recursive: true });
    if (!(await lstat(output)).isDirectory() || (await readdir(output)).length) {
        throw Error('Choose an empty output directory for the Connect Beta package.');
    }
    const [script, installer, styles, icon] = await Promise.all([
        clientBundle(), buildInstaller(), Bun.file(join(import.meta.dir, 'styles.css')).text().then(inline),
        Bun.file(join(import.meta.dir, 'icon.svg')).arrayBuffer()
    ]);
    if (/<\/style/i.test(styles)) throw Error('Unexpected HTML terminator in demo stylesheet');
    const policy = [
        "default-src 'none'", "base-uri 'none'", "form-action 'none'", 'img-src data:',
        'style-src ' + hash(styles), 'script-src ' + hash(script), 'connect-src ' + connectSources(relayProvider?.path)
    ].join('; ');
    const html = page(policy, script, styles, 'data:image/svg+xml;base64,' + Buffer.from(icon).toString('base64'));
    await mkdir(join(output, 'connect'));
    await writeFile(join(output, 'connect/demo.html'), html, { flag: 'wx' });
    await writeFile(join(output, `keewebx-connect-mesh-${betaVersion}.user.js`), installer, { flag: 'wx' });
}

if (import.meta.main) {
    if (Bun.argv.length !== 3) throw Error('Usage: bun run scripts/connect-beta/build.ts <output-directory>');
    await buildBeta(Bun.argv[2]);
    console.log('Built Connect Mesh Beta ' + betaVersion + ' in ' + resolve(Bun.argv[2]));
}
