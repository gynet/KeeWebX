// Disposable loopback fixture. No public discovery, STUN, TURN, credentials,
// installed browser profile or persistent device enrollment are involved.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { singlePage } from './single-page';
import { betaOrigin, buildInstaller } from '../../extensions/connect/client/userscript/mesh/build';
import { DelegationLab } from './delegation-lab';
import { loopback } from './loopback';

const single = Bun.argv.includes('--single-page');
const [login, client, provider, member] = ['login.keewebx.test', 'client.keewebx.test', 'provider.keewebx.test', 'member.keewebx.test'];
const hosts = single ? [login, provider] : [login, client, provider, member];
type Filter = { kinds: number[]; '#x': string[] };
type Socket = Bun.ServerWebSocket<Map<string, Filter>>;
const listeners = new Set<Socket>();

function certificate() {
    const folder = mkdtempSync(join(tmpdir(), 'kwx-cert-'));
    try {
        execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
            '-keyout', 'key.pem', '-out', 'cert.pem', '-subj', '/CN=' + login,
            '-addext', 'subjectAltName=' + hosts.map(host => 'DNS:' + host).join(','), '-days', '1'],
            { cwd: folder, stdio: 'ignore' });
        return { key: readFileSync(join(folder, 'key.pem')), cert: readFileSync(join(folder, 'cert.pem')) };
    } finally { rmSync(folder, { recursive: true, force: true }); }
}

const styles = readFileSync(join(import.meta.dir, 'lab.css'), 'utf8');
const titles = { [login]: 'Demo login', [client]: 'Connect client', [provider]: 'App approval', [member]: 'Member approval' };
const comparison = `<section id="compare" hidden><p>Confirm only if both codes and sites match.</p>
    <code></code><button id="matches">Codes match</button><button id="reject">Cancel</button></section>`;
const joinPage = `<output>Paste the owner's invitation</output>
    <textarea aria-label="Invitation" maxlength="512" autocomplete="off"></textarea>
    <button id="join">Join for autofill</button>${comparison}
    <button id="receive" hidden>Receive grant</button>`;
const approval = `<section id="approval" hidden><p>Share this username and password once with <strong></strong>?</p>
    <p>Account <span></span></p><button id="allow">Allow once</button><button id="deny">Deny</button></section>`;
const invite = `<output>Opening KDBX</output>
    <p><button id="invite" disabled>Invite client</button><button id="revoke" disabled>Revoke</button></p>
    <textarea aria-label="Invitation" readonly hidden></textarea>${comparison}`;
const scanner = `<img id="owner-qr" alt="Temporary Owner invitation" hidden>
    <input type="file" id="image" accept="image/png" aria-label="Browser QR screenshot">
    <button id="scan" disabled>Scan browser QR</button>`;
const delegation = `${invite}
    <p>Open Member approval. After pairing, choose Receive grant in both the Member and Connect client tabs.</p>
    <p>Authorize the Member to approve one login through Headless within two minutes.
    You can then close this tab. To cancel the grant, revoke it here before leaving.</p>
    <button id="delegate" disabled>Authorize once via Headless</button><button id="lock">Lock</button>`;
const direct = `<label><input type="checkbox" id="autofill" checked> Autofill via Mesh</label>
    ${invite}${scanner}
    <p>Share matching titles, usernames and the vault name with this paired test browser.</p>
    <button id="lookup" disabled>Allow account lookup</button>
    ${approval}`;
const pages = {
    [login]: `<p>Pair the Connect client first. Leave both fields empty and approve the request on the selected device.</p>
        <form method="post"><label>Username<input autocomplete="username"></label>
        <label>Password<input type="password" autocomplete="current-password"></label></form>`,
    [client]: '<output>Checking request</output><p>Review the request on the selected device. Return to Demo login to check the fields.</p>',
    [member]: `<output>Opening KDBX</output>
        <p>Receive the signed grant from the owner. Keep this tab open to review one request via Headless.</p>
        <button id="receive" disabled>Receive grant</button>${approval}
        <hr><button id="lock">Lock</button><button id="edit">Edit login</button><button id="revoke">Revoke</button>`,
    [provider]: `${invite}${approval}
        <hr><p>Test controls</p><button id="listen" disabled>Listen again</button>
        <button id="lock">Lock</button><button id="edit">Edit login</button>
        <p><button id="leave">Simulate exit in another tab</button></p>`
};

function page(host: string, path: string): string {
    const title = path === '/delegate' ? 'Owner delegation' : titles[host];
    const content = path === '/direct' ? direct : path === '/delegate' ? delegation : path === '/join' ? joinPage : pages[host];
    const scope = host === login ? '' : `<p>Fill one approved login on <b id="site">${url(login)}</b>.
        No database sync or backups.</p>`;
    return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title} · KeeWebX</title>
    <link rel="stylesheet" href="/lab.css">
    ${host === client ? '<script defer src="/bundle.js"></script>' : ''}
    <body><main><header>KeeWebX Connect · Local lab</header><h1>${title}</h1>
    <small>Synthetic data only. Never enter a real password.</small>
    ${scope}${content}</main>${host === provider || host === member ? '<script src="/bundle.js"></script>' : ''}</body></html>`;
}

// Native endpoints and browsers share only local signaling. No application
// request or response is tunneled through the lab relay.
const native = await loopback();
const bridge = new BroadcastChannel(native.bus);
let lab: DelegationLab | undefined;
function announce(item: { kind: number; tags: string[][] }) {
    for (const peer of listeners) for (const [id, query] of peer.data) {
        if (query.kinds.includes(item.kind) && query['#x'].includes(item.tags[0][1])) {
            peer.send(JSON.stringify(['EVENT', id, item]));
        }
    }
}
bridge.onmessage = ({ data }) => announce(data);

let preview: Awaited<ReturnType<typeof singlePage>> | undefined;
const builds = new Map<string, string>();
const server = Bun.serve<Map<string, Filter>>({
    hostname: '127.0.0.1', port: 0, tls: certificate(), idleTimeout: 90, maxRequestBodySize: 8192,
    async fetch(request, server) {
        const { hostname: host, pathname: path, origin } = new URL(request.url);
        if (!hosts.includes(host) || request.headers.get('host') !== host + ':' + server.port) return new Response(null, { status: 403 });
        const response = (body: string, type = 'text/html') => new Response(body, { headers: {
            'Cache-Control': 'no-store', 'Content-Type': type + '; charset=utf-8',
            'Content-Security-Policy': "default-src 'none'; style-src 'self'; script-src 'self'" +
                (host === provider || host === member ? " 'wasm-unsafe-eval'" : "") +
                (single && host === provider && path === '/direct' ? "; img-src blob: data:" : "") + "; connect-src 'self' wss://" +
                host + ":" + server.port + "; frame-ancestors 'none'; form-action 'none'; base-uri 'none'"
        } });
        if (request.method === 'GET') {
            if (host === login && preview && path === preview.path) {
                // The packaged page supplies its own hash-based CSP.
                return new Response(preview.html, { headers: { 'Content-Type': 'text/html; charset=utf-8',
                    'Cache-Control': 'no-store', 'Content-Security-Policy': "frame-ancestors 'none'" } });
            }
            if ((path === '/' && (!single || host === login)) || (host === client && path === '/join') ||
                (host === provider && path === (single ? '/direct' : '/delegate'))) {
                return response(page(host, path));
            }
            if (host === member && path === '/stats' && lab) return response(JSON.stringify(lab.stats), 'application/json');
            if (path === '/lab.css') return response(styles, 'text/css');
            if (host === login && !preview && path === '/install') return response('<a href="/demo.user.js">Install lab</a>');
            if (host === login && path === (preview ? '/connect/keewebx-connect-mesh.user.js' : '/demo.user.js')) {
                return response(builds.get(login)!, 'application/javascript');
            }
            if (host !== login && path === '/bundle.js') return response(builds.get(host)!, 'application/javascript');
        }
        if ((host !== login || preview) && request.headers.get('origin') === origin) {
            if (path === '/relay' && server.upgrade(request, { data: new Map() })) return;
            if (!single && (host === provider || host === member) && path.startsWith('/fixture/') &&
                request.method === 'POST' && request.headers.get('content-type') === 'application/json') {
                try {
                    if (host === provider && path === '/fixture/start') {
                        lab?.close();
                        lab = await DelegationLab.create(native, await request.json());
                        return response(JSON.stringify(await lab.ownerPair()), 'application/json');
                    }
                    if (!lab) throw Error('Open owner first');
                    const result = await lab.fixture(host === provider ? 'owner' : 'member', path, request);
                    return response(JSON.stringify(result), 'application/json');
                } catch { return new Response(null, { status: 403 }); }
            }
        }
        return new Response(null, { status: 404 });
    },
    // Same limited Nostr discovery subset as e2e/core/loopback-relay.ts.
    // Only signaling goes through this socket. The data channel is real WebRTC.
    websocket: {
        open(ws) { listeners.add(ws); },
        close(ws) { listeners.delete(ws); },
        message(ws, raw) {
            try {
                const [type, item, filter] = JSON.parse(String(raw));
                if (type === 'REQ') {
                    ws.data.set(item, filter);
                    ws.send(JSON.stringify(['EOSE', item]));
                } else if (type === 'CLOSE') ws.data.delete(item);
                else if (type === 'EVENT') {
                    ws.send(JSON.stringify(['OK', item.id, true, '']));
                    announce(item);
                    bridge.postMessage(item);
                }
            } catch { ws.close(); }
        }
    }
});
const url = (host: string) => 'https://' + host + ':' + server.port;
if (single) preview = await singlePage(url(login), native.network.stun[0]);
builds.set(login, preview?.installer ?? await buildInstaller(url(login), url(client)));
for (const [host, entry] of [[client, 'client.ts'], [provider, 'provider.ts'], [member, 'member.ts']]) {
    if (!hosts.includes(host)) continue;
    const result = await Bun.build({
        target: 'browser', format: 'iife', entrypoints: [join(import.meta.dir, entry)],
        define: { __CONNECT_LAB_SINGLE_PAGE__: JSON.stringify(!!preview), __CONNECT_LAB_STUN__: JSON.stringify(native.network.stun[0]),
            __CONNECT_LAB_LOGIN__: JSON.stringify(url(login)), __CONNECT_LAB_COMPANION__: JSON.stringify(url(client)) }
    });
    if (!result.success) throw new AggregateError(result.logs, 'Failed to build lab');
    const script = await result.outputs[0].text();
    if (host === client && /demo-only-123|unrelated-demo-password|provider-only-demo-field|KdbxFillSource|openDemoVault/.test(script)) {
        throw Error('Unexpected vault code in client');
    }
    builds.set(host, preview ? script.replaceAll(betaOrigin, url(login)) : script);
}
console.log(JSON.stringify({ login: url(login), demo: preview && url(login) + preview.path, client: url(client), provider: url(provider), member: url(member), hosts }));
