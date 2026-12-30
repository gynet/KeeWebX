// Independent from the Legacy installer. Only these two public test origins or
// the isolated HTTPS loopback pair can be compiled into this preview.
export const betaLogin = 'https://login-beta.keewebx.app';
export const betaCompanion = 'https://connect-beta.keewebx.app';
export const betaVersion = '0.1.0-beta.1';

export async function buildInstaller(site = betaLogin, client = betaCompanion): Promise<string> {
    const port = /^https:\/\/login\.keewebx\.test:([1-9]\d{0,4})$/.exec(site)?.[1];
    const local = port && Number(port) <= 65535 && String(Number(port)) === port &&
        site === new URL(site).origin && client === 'https://client.keewebx.test:' + port;
    if (!local && (site !== betaLogin || client !== betaCompanion)) throw Error('Unapproved installer scope');
    const result = await Bun.build({
        entrypoints: [import.meta.dir + '/index.ts'], target: 'browser', format: 'iife',
        define: { __CONNECT_LAB_LOGIN__: JSON.stringify(site), __CONNECT_LAB_COMPANION__: JSON.stringify(client) }
    });
    if (!result.success || result.outputs.length !== 1) throw Error('Cannot build the restricted installer');
    const script = await result.outputs[0].text();
    if (/demo-only-123|generateIdentity|requestMeshFill|sign\.detached|indexedDB|connect\.fill\.v2|openDemoVault|KdbxFillSource|unsafeWindow/.test(script)) {
        throw Error('Unexpected privileged code in the installer');
    }
    return `// ==UserScript==
// @name         KeeWebX Connect Mesh Beta${local ? ' (local lab)' : ''}
// @namespace    https://connect-beta.keewebx.app/
// @version      ${betaVersion}
// @description  Request a single approved demo login. Firefox and Violentmonkey only. Never use a real password.
// @match        https://${new URL(site).hostname}/
// @match        https://${new URL(client).hostname}/
// @noframes
// @run-at       document-idle
// @inject-into  content
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.deleteValue
// @downloadURL  none
// @updateURL    none
// ==/UserScript==
${script}`;
}
