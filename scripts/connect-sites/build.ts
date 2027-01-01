import { createHash } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultNetwork } from '../../extensions/keewebx-mesh/services';
import { validateNetwork, type Network } from '../../shared/p2p/src/transport';
import { connectSources } from '../connect-beta/build';
import { connectionControls } from '../connect-beta/pages';
import { sitesVersion } from './version';
import { relayProvider } from '../connect-beta/relay-provider';

type Lab = { companion: string; login: string; otherLogin?: string; network: Network };
const root = import.meta.dir;
const beta = 'https://beta.keewebx.app';
const hash = (text: string) => "'sha256-" + createHash('sha256').update(text).digest('base64') + "'";

export async function buildSites(lab?: Lab) {
    const host = lab?.companion ?? beta;
    const network = lab?.network ?? defaultNetwork();
    if (lab) {
        const port = new URL(host).port;
        if (!port || host !== 'https://client.keewebx.test:' + port ||
            lab.login !== 'https://login.keewebx.test:' + port ||
            (lab.otherLogin !== undefined && lab.otherLogin !== 'https://other.keewebx.test:' + port) ||
            network.relays.some(url => url !== 'wss://client.keewebx.test:' + port + '/relay') ||
            network.stun.some(url => !/^stun:127\.0\.0\.1:\d+$/.test(url))) throw Error('Only loopback fixtures are supported');
    }
    validateNetwork(network);
    async function bundle(entry: string, trusted: boolean) {
        const result = await Bun.build({
            entrypoints: [join(root, entry)], format: 'iife', target: 'browser', minify: trusted,
            define: { __FILL_HOST__: JSON.stringify(host), __SITES_RELAY__: String(!lab && !!relayProvider),
                __LOGIN_ORIGINS__: JSON.stringify(lab ? [lab.login, lab.otherLogin].filter(Boolean) : []),
                __CONNECT_NETWORK__: JSON.stringify({
                relays: network.relays, stun: network.stun
            }) }
        });
        if (!result.success || result.outputs.length !== 1) throw new AggregateError(result.logs, 'Connect build failed');
        return (await result.outputs[0].text()).replace(/\r\n?/g, '\n').replace(/<\/(?=script)/gi, '<\\/');
    }
    const [page, content, template, styles, extra] = await Promise.all([
        bundle('entry.ts', true), bundle('adapter.ts', false),
        Bun.file(join(root, 'popup.html')).text(), Bun.file(join(root, '../connect-beta/styles.css')).text(),
        Bun.file(join(root, 'popup.css')).text()
    ]);
    if (/indexedDB|generateIdentity|requestMeshFill|connect\.(fill\.v2|lookup\.v1)|unsafeWindow|KdbxFillSource/.test(content)) {
        throw Error('Privileged code in form adapter');
    }
    const scope = lab ? ['https://login.keewebx.test/*', ...(lab.otherLogin ? ['https://other.keewebx.test/*'] : []),
        'https://client.keewebx.test/connect/fill.html'] : ['https://*/*'];
    const script = [
        '// ==UserScript==', '// @name         KeeWebX Connect for Sites (Beta)',
        '// @namespace    https://beta.keewebx.app/connect/sites/', '// @version      ' + sitesVersion,
        '// @description  Choose one approved login on an HTTPS sign-in page. Firefox and Violentmonkey preview.',
        ...scope.map(url => '// @match        ' + url), '// @noframes', '// @run-at       document-idle',
        '// @inject-into  content', '// @grant        GM_info', '// @grant        GM.getValue',
        '// @grant        GM.setValue', '// @grant        GM.deleteValue',
        '// @downloadURL  none', '// @updateURL    none', '// ==/UserScript==', content
    ].join('\n');
    const css = (styles + '\n' + extra).replace(/\r\n?/g, '\n');
    const csp = ["default-src 'none'", "base-uri 'none'", "form-action 'none'", "img-src data:",
        'style-src ' + hash(css), 'script-src ' + hash(page),
        'connect-src ' + (lab ? network.relays.join(' ') : connectSources(relayProvider?.path))].join('; ');
    const html = template.replace('<!--policy-->', () => '<meta http-equiv="Content-Security-Policy" content="' + csp + '">')
        .replace('<!--styles-->', () => '<style>' + css + '</style>')
        .replace('<!--connection-->', () => connectionControls)
        .replace('<!--client-->', () => '<script>' + page + '</script>');
    return { html, script };
}

if (import.meta.main) {
    const dir = Bun.argv[2];
    if (!dir || Bun.argv.length !== 3) throw Error('Choose an empty output directory.');
    await mkdir(dir, { recursive: true });
    if ((await readdir(dir)).length) throw Error('Expected an empty directory');
    const { html, script } = await buildSites();
    await writeFile(join(dir, 'fill.html'), html, { flag: 'wx' });
    await writeFile(join(dir, 'keewebx-connect-sites.user.js'), script, { flag: 'wx' });
}
