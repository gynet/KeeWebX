import { betaDemo } from './demo-contract';
export { betaDemo, betaOrigin } from './demo-contract';
export const betaVersion = '0.1.0-beta.6';

// An exact URL for the public preview. Only our disposable cross-origin
// Firefox lab can build a second variant that uses manager storage.
export async function buildInstaller(site?: string, client?: string): Promise<string> {
    const port = site && /^https:\/\/login\.keewebx\.test:([1-9]\d{0,4})$/.exec(site)?.[1];
    const local = port && Number(port) <= 65535 && site === new URL(site!).origin &&
        client === 'https://client.keewebx.test:' + port;
    if (!local && (site !== undefined || client !== undefined)) throw Error('Unapproved installer scope');
    const result = await Bun.build({
        entrypoints: [import.meta.dir + (local ? '/index.ts' : '/demo.ts')], target: 'browser', format: 'iife',
        define: local ? { __CONNECT_LAB_LOGIN__: JSON.stringify(site), __CONNECT_LAB_COMPANION__: JSON.stringify(client) } : {}
    });
    if (!result.success || result.outputs.length !== 1) throw Error('Cannot build the restricted installer');
    const script = await result.outputs[0].text();
    if (/demo-only-123|generateIdentity|requestMeshFill|sign\.detached|indexedDB|connect\.(fill\.v2|lookup\.v1)|openDemoVault|KdbxFillSource|unsafeWindow/.test(script)) {
        throw Error('Unexpected privileged code in the installer');
    }
    return `// ==UserScript==
// @name         KeeWebX Connect Mesh Beta${local ? ' (local lab)' : ''}
// @namespace    https://beta.keewebx.app/connect/
// @version      ${betaVersion}
// @description  Request a single approved demo login. Firefox and Violentmonkey only. Never use a real password.
${(local ? [site!, client!].map(origin => 'https://' + new URL(origin).hostname + '/') : [betaDemo])
    .map(url => '// @match        ' + url).join('\n')}
// @noframes
// @run-at       document-idle
// @inject-into  content
${(local ? ['GM.getValue', 'GM.setValue', 'GM.deleteValue'] : ['GM_info'])
    .map(name => '// @grant        ' + name).join('\n')}
// @downloadURL  none
// @updateURL    none
// ==/UserScript==
${script}`;
}
