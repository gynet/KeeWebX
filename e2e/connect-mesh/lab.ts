// Disposable loopback fixture. No public discovery, STUN, TURN, credentials,
// installed browser profile or persistent device enrollment are involved.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '../../shared/crypto/src';

const hosts = ['login.keewebx.test', 'client.keewebx.test', 'provider.keewebx.test'];
const [login, client, provider] = hosts;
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

const header = `// ==UserScript==
// @name         KeeWebX Connect Mesh (local synthetic lab)
// @namespace    https://keewebx.test/
// @version      0.1.0
// @match        https://${login}/*
// @match        https://${client}/*
// @noframes
// @run-at       document-idle
// @inject-into  content
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.deleteValue
// ==/UserScript==
`;

const styles = readFileSync(join(import.meta.dir, 'lab.css'), 'utf8');
const titles = { [login]: 'Demo login', [client]: 'Connect client', [provider]: 'App approval' };
const pages = {
    [login]: `<p>Leave both fields empty. Request the demo account and approve it in the App approval tab.</p>
        <form method="post"><label>Username<input autocomplete="username"></label>
        <label>Password<input type="password" autocomplete="current-password"></label></form>`,
    [client]: '<output>Checking request</output><p>Switch to App approval to review the request. Return to Demo login to check the fields.</p>',
    [provider]: `<output>Listening</output>
        <section hidden><p>Share this username and password once with <strong></strong>?</p>
        <p>Account <span></span></p><button id="allow">Allow once</button><button id="deny">Deny</button></section>
        <hr><p>Test controls</p><button id="lock">Lock</button><button id="edit">Change revision</button>`
};

function page(host: string) {
    return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${titles[host]} · KeeWebX</title>
    <link rel="stylesheet" href="/lab.css">
    <body><main><header>KeeWebX Connect · Local lab</header><h1>${titles[host]}</h1>
    <small>Synthetic data only. Never enter a real password.</small>
    ${pages[host]}</main>${host === login ? '' : '<script src="/bundle.js"></script>'}</body></html>`;
}

const builds = new Map<string, string>();
const waiting = new Map<string, { key: string; resolve(response: Response): void }>();
const server = Bun.serve<Map<string, Filter>>({
    hostname: '127.0.0.1', port: 0, tls: certificate(), idleTimeout: 90, maxRequestBodySize: 1024,
    async fetch(request, server) {
        const { hostname: host, pathname: path, origin } = new URL(request.url);
        if (!hosts.includes(host) || request.headers.get('host') !== host + ':' + server.port) return new Response(null, { status: 403 });
        const response = (body: string, type = 'text/html') => new Response(body, { headers: {
            'Cache-Control': 'no-store', 'Content-Type': type + '; charset=utf-8',
            'Content-Security-Policy': "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self' wss://" +
                host + ":" + server.port + "; frame-ancestors 'none'; form-action 'none'; base-uri 'none'"
        } });
        if (request.method === 'GET') {
            if (path === '/') return response(page(host));
            if (path === '/lab.css') return response(styles, 'text/css');
            if (host === login && path === '/install') return response('<a href="/demo.user.js">Install lab</a>');
            if (host === login && path === '/demo.user.js') return response(builds.get(login)!, 'application/javascript');
            if (host !== login && path === '/bundle.js') return response(builds.get(host)!, 'application/javascript');
        }
        if (host !== login && request.headers.get('origin') === origin) {
            if (path === '/relay' && server.upgrade(request, { data: new Map() })) return;
            if (path === '/enroll' && request.method === 'POST') {
                const key = await request.text();
                if (!/^04[a-f0-9]{128}$/.test(key)) return new Response(null, { status: 400 });
                const other = host === client ? provider : client;
                const pending = waiting.get(other);
                if (pending) {
                    waiting.delete(other);
                    const room = nonce(), secret = nonce();
                    pending.resolve(Response.json({ room, secret, peerKey: key }));
                    return Response.json({ room, secret, peerKey: pending.key });
                }
                return new Promise<Response>(resolve => {
                    waiting.get(host)?.resolve(new Response(null, { status: 409 }));
                    waiting.set(host, { key, resolve });
                    request.signal.addEventListener('abort', () => {
                        if (waiting.get(host)?.key === key) waiting.delete(host);
                    });
                });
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
                    for (const peer of listeners) for (const [id, query] of peer.data) {
                        if (query.kinds.includes(item.kind) && query['#x'].includes(item.tags[0][1])) {
                            peer.send(JSON.stringify(['EVENT', id, item]));
                        }
                    }
                }
            } catch { ws.close(); }
        }
    }
});
const url = (host: string) => 'https://' + host + ':' + server.port;
for (const [host, entry] of [
    [login, '../../extensions/connect/client/userscript/mesh/index.ts'], [client, 'client.ts'], [provider, 'provider.ts']
]) {
    const result = await Bun.build({
        target: 'browser', format: 'iife', entrypoints: [join(import.meta.dir, entry)],
        define: { __CONNECT_LAB_LOGIN__: JSON.stringify(url(login)), __CONNECT_LAB_COMPANION__: JSON.stringify(url(client)) }
    });
    if (!result.success) throw new AggregateError(result.logs, 'Failed to build lab');
    const script = await result.outputs[0].text();
    if (host === login && /demo-only-123|generateIdentity|requestMeshFill|sign\.detached|indexedDB|connect\.fill\.v2/.test(script)) {
        throw Error('Unexpected privileged code in lab userscript');
    }
    builds.set(host, (host === login ? header : '') + script);
}
console.log(JSON.stringify({ login: url(login), client: url(client), provider: url(provider), hosts }));
