import { CONNECT_VERSION } from './src/version';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Keep the reviewed installer readable. The optional compact build uses
// the same entry, metadata, libraries and permissions.
const compact = Bun.argv.includes('--compact');
// Bun labels bundled modules relative to the working directory.
process.chdir(path.resolve(import.meta.dir, '../../../..'));
const result = await Bun.build({
    entrypoints: [path.join(import.meta.dir, 'src/simple-connect.ts')],
    target: 'browser', format: 'iife', minify: compact, sourcemap: 'none',
    define: { 'process.env.NODE_ENV': '"production"', __FILL_HOST__: '"https://beta.keewebx.app"', __LOGIN_ORIGINS__: '[]' },
    plugins: [{ name: 'browser-crypto-only', setup(build) {
        // Match the extension webpack browser build: TweetNaCl uses the secure
        // browser CSPRNG, never a large Node crypto/browserify fallback.
        build.onResolve({ filter: /^(node:)?crypto$/ }, () => ({ path: 'crypto', namespace: 'browser-only' }));
        build.onLoad({ filter: /.*/, namespace: 'browser-only' }, () => ({ contents: 'export default {};', loader: 'js' }));
    } }]
});
if (!result.success) throw new AggregateError(result.logs, 'Userscripts Connect build failed');
const license = await readFile(path.join(import.meta.dir, '../../../..', 'LICENSE'), 'utf8');
const preactLicense = await readFile(path.join(import.meta.dir, '../node_modules/preact/LICENSE'), 'utf8');
const icon = await readFile(path.join(import.meta.dir, '../../../../core/ui/assets/icons/favicon-32x32.png'));
const metadata = `// ==UserScript==
// @name         KeeWebX Connect (experimental)
// @namespace    https://keewebx.app/
// @version      ${CONNECT_VERSION}
// @description  Fill from an authorized KeeWebX Web Tab or opt in to Mesh (Beta) in Firefox with Violentmonkey.
// @icon         data:image/png;base64,${icon.toString('base64')}
// @match        https://*/*
// @noframes
// @run-at       document-idle
// @inject-into  content
// @grant        GM_info
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.deleteValue
// @grant        GM.listValues
// @grant        GM.getTab
// @grant        GM.saveTab
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// ==/UserScript==

// Source and build instructions: https://github.com/gynet/KeeWebX/tree/master/extensions/connect/client/userscript
// Start at src/simple-connect.ts for website actions and src/app-authorization.ts for App permissions.
// src/native-connect.ts handles signed requests. ../autofill/form-targets.ts checks the target before filling.
/*! KeeWebX license:\n${license}\nPreact license:\n${preactLicense}\n*/
`;
const directory = compact
    ? path.resolve(import.meta.dir, 'dist/compact')
    : import.meta.dir;
let script = (await result.outputs[0].text()).trimEnd();
// A symlinked Bun store otherwise puts its machine-specific path in module headings.
const store = await realpath('node_modules/.bun').catch(() => undefined);
if (store) {
    const prefix = path.relative(process.cwd(), store).split(path.sep).join('/');
    script = script.replaceAll(`// ${prefix}/`, '// node_modules/.bun/');
}
const output = `${metadata}\n${script}\n`;
await mkdir(directory, { recursive: true });
const file = path.join(directory, 'keewebx-connect.user.js');
await writeFile(file, output);
console.log(`Built ${path.relative(process.cwd(), file)} (${Buffer.byteLength(output)} bytes)`);
