import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBeta } from '../../scripts/connect-beta/build';
import { betaOrigin, betaDemo, betaVersion } from '../../extensions/connect/client/userscript/mesh/build';
import { defaultDiscoveryRelays } from '../../shared/p2p/src/transport';

const hash = (script: string) => 'sha256-' + createHash('sha256').update(script).digest('base64');

// Use a fresh build and change only addresses in memory. Keep the deployed
// script and host allowlist untouched. Fail if the packaged network changes.
export async function singlePage(login: string, stun: string) {
    const address = new URL(login);
    if (address.hostname !== 'login.keewebx.test' || !/^stun:127\.0\.0\.1:\d+$/.test(stun)) throw Error('Local lab only');
    const folder = await mkdtemp(join(tmpdir(), 'connect-page-'));
    try {
        await buildBeta(folder);
        const path = new URL(betaDemo).pathname;
        const html = await readFile(join(folder, path), 'utf8');
        const source = await readFile(join(folder, 'keewebx-connect-mesh-' + betaVersion + '.user.js'), 'utf8');
        const original = html.match(/<script>([\s\S]+)<\/script>/)?.[1];
        const relays = defaultDiscoveryRelays();
        const servers = ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'];
        if (!original || !original.includes(JSON.stringify(relays)) || !original.includes(JSON.stringify(servers)) ||
            !html.includes(hash(original)) || !html.includes('connect-src ' + relays.join(' '))) {
            throw Error('Unexpected Connect preview network or CSP');
        }
        const relay = 'wss://' + address.host + '/relay';
        const script = original.replaceAll(betaOrigin, login)
            .replace(JSON.stringify(relays), JSON.stringify([relay]))
            .replace(JSON.stringify(servers), JSON.stringify([stun]));
        // Manager match patterns omit the port. The runtime checks the exact URL.
        const installer = source.replaceAll(betaOrigin, login)
            .replace(/^(\/\/ @match\s+).+$/m, '$1https://' + address.hostname + path);
        return { installer, path, html: html.replace(original, () => script)
            .replace(hash(original), hash(script)).replace(relays.join(' '), relay).replaceAll(betaOrigin, login) };
    } finally { await rm(folder, { recursive: true, force: true }); }
}
