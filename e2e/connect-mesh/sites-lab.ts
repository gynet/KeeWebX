// Disposable HTTPS origins for the real Violentmonkey site script, companion
// and synthetic Mesh owner. Only local WebRTC signaling passes through Bun.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSites } from '../../scripts/connect-sites/build';
import { startLoopbackStun } from '../core/loopback-stun';

const unified = Bun.argv.includes('--unified');
const hosts = ['login.keewebx.test', 'other.keewebx.test', 'client.keewebx.test', 'provider.keewebx.test'];
const [login, otherLogin, client, provider] = hosts;

function certificate() {
    const folder = mkdtempSync(join(tmpdir(), 'kwx-sites-cert-'));
    try {
        execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
            '-keyout', 'key.pem', '-out', 'cert.pem', '-subj', '/CN=' + login,
            '-addext', 'subjectAltName=' + hosts.map(host => 'DNS:' + host).join(','), '-days', '1'],
            { cwd: folder, stdio: 'ignore' });
        return { key: readFileSync(join(folder, 'key.pem')), cert: readFileSync(join(folder, 'cert.pem')) };
    } finally { rmSync(folder, { recursive: true, force: true }); }
}

const styles = readFileSync(join(import.meta.dir, 'lab.css'), 'utf8');
const signIn = `<form id="login" method="post" action="/session">
    <label>Username<input id="username" name="username" autocomplete="username"></label>
    <label>Password<input id="password" name="password" type="password" autocomplete="current-password"></label>
</form>`;
// Plain POST with explicit labels and no autocomplete hints. The inactive
// registration form must never be filled or block this site's login.
const plainSignIn = `<form hidden><input name="account"><input type="password"></form>
    <form name="login" id="login" action="/authenticate" method="post">
        <div><label for="username">Username</label><input type="text" name="username" id="username"></div>
        <div><label for="password">Password</label><input type="password" name="password" id="password"></div>
        <button type="submit">Login</button>
    </form>`;
// A separate search box precedes a script-driven sign-in panel without a form.
const signInPanel = `<input id="search" type="text" placeholder="搜索">
    <div id="panel">
        <div><label for="username">用户名</label><input type="text" id="username" placeholder="用户名"></div>
        <div><label for="password">密码</label><input type="password" id="password" placeholder="密码"></div>
        <div><button>登录</button></div>
        <div><button type="button" role="checkbox" aria-checked="true"></button>
            <input type="checkbox" checked aria-hidden="true" tabindex="-1"></div>
    </div>`;
const owner = `<output id="status">Waiting for QR</output>
    <section id="pairing" hidden><code id="compare"></code>
        <button id="accept">Codes match</button><button id="reject">Reject</button></section>
    <section id="approval" hidden><p id="account"></p>
        <button id="approve">Allow once</button><button id="deny">Deny</button></section>
    <button id="revoke" disabled>Revoke</button><script src="/owner.js"></script>`;

function page(title: string, content: string) {
    return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title>
        <link rel="stylesheet" href="/lab.css"><body><h1>${title}</h1>
        <small>Local test only. Never enter a real password.</small>${content}</body></html>`;
}

type Filter = { kinds: number[]; '#x': string[] };
const listeners = new Set<Bun.ServerWebSocket<Map<string, Filter>>>();
let built: { html: string; script: string } | undefined;
let preview = '';
let ownerScript = '';
const stun = await startLoopbackStun();
let interrupt = false;
let dropped = 0;
const server = Bun.serve<Map<string, Filter>>({
    hostname: '127.0.0.1', port: 0, tls: certificate(), idleTimeout: 90, maxRequestBodySize: 8192,
    fetch(request, server) {
        const { hostname: host, pathname: path, origin } = new URL(request.url);
        if (!built || !ownerScript || !hosts.includes(host) || request.headers.get('host') !== host + ':' + server.port ||
            request.method !== 'GET') return new Response(null, { status: 403 });
        const response = (body: string, type = 'text/html') => new Response(body, { headers: {
            'Cache-Control': 'no-store', 'Content-Type': type + '; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
            // The companion supplies its own hash-based policy.
            'Content-Security-Policy': host === client ? "frame-ancestors 'none'" :
                "default-src 'none'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" +
                (host === provider ? "; script-src 'self' 'wasm-unsafe-eval'; img-src data:; connect-src wss://" +
                    host + ':' + server.port : '')
        } });
        if (host === login) {
            if (path === '/panel') return response(page('Sign in', signInPanel));
            if (path === '/install') return response(page('Install Connect',
                '<a id="install" href="/demo.user.js">Install lab</a>' +
                (preview ? '<a id="preview" href="/preview.user.js">Install Sites</a>' : '')));
            if (preview && path === '/preview.user.js') return response(preview, 'application/javascript');
            if (path === '/demo.user.js') return response(built.script, 'application/javascript');
        }
        if ((host === login || host === otherLogin) && (path === '/' || path === '/signin')) {
            return response(host === login ? page('Demo login', signIn) : page('Other site', plainSignIn));
        }
        if (path === '/lab.css' && host !== client) return response(styles, 'text/css');
        if (unified && host === client && path === '/app') {
            return response(page('Connect settings', `
                <meta name="keewebx-connect-settings" content="inline-v1">
                <div id="keewebx-connect-userscript-settings"></div>`));
        }
        if (host === client && path === '/connect/fill.html') return response(built.html);
        if (host === provider && path === '/') {
            return response(page('Lab owner', '<p id="site"></p>' + owner));
        }
        if (host === provider && path === '/owner.js') return response(ownerScript, 'application/javascript');
        if ((host === client || host === provider) && path === '/relay' && request.headers.get('origin') === origin &&
            server.upgrade(request, { data: new Map() })) return;
        return new Response(null, { status: 404 });
    },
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
                    if (interrupt) {
                        if (++dropped === 1) setTimeout(() => {
                            interrupt = false;
                            console.log('dropped ' + dropped);
                        }, 6100);
                        return;
                    }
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
function url(host: string): string { return 'https://' + host + ':' + server.port; }
const network = { relays: ['wss://' + client + ':' + server.port + '/relay'], stun: [stun.url] };
const bundle = await Bun.build({
    target: 'browser', format: 'iife', entrypoints: [join(import.meta.dir, 'sites-owner.ts')],
    define: { __CONNECT_LAB_LOGIN__: JSON.stringify(url(login)), __CONNECT_LAB_OTHER__: JSON.stringify(url(otherLogin)),
        __CONNECT_LAB_STUN__: JSON.stringify(stun.url) }
});
if (!bundle.success) throw new AggregateError(bundle.logs, 'Failed to build the test owner');
ownerScript = await bundle.outputs[0].text();
const sites = { login: url(login), otherLogin: url(otherLogin) };
built = await buildSites({ companion: url(client), network, ...sites });
if (unified) {
    // Exercise the distributed installer. Only its Beta origin and the manager's
    // injection scope change. No test hooks in the picker or the userscript.
    const installer = readFileSync(join(import.meta.dir, '../../extensions/connect/client/userscript/keewebx-connect.user.js'), 'utf8');
    const scope = [login, otherLogin, client].map(host => '// @match        https://' + host + '/*').join('\n');
    const adapted = installer.replace('// @match        https://*/*', scope)
        .replaceAll('https://beta.keewebx.app', url(client));
    if (!adapted.includes(scope) || !adapted.includes(url(client))) throw Error('Expected a local unified installer');
    preview = built.script;
    built.script = adapted;
}
if (/demo-only-123|other-only-456|provider-only-demo-field|unrelated-demo-password|openDemoSnapshot/.test(built.script + built.html + preview)) {
    throw Error('Unexpected provider material outside the owner');
}
console.log(JSON.stringify({ ...sites, client: url(client), provider: url(provider), hosts }));

// Only the parent test process can interrupt this loopback relay.
for await (const command of console) {
    if (command !== 'interrupt' || dropped) throw Error('Invalid lab command');
    interrupt = true;
    console.log('armed');
}
