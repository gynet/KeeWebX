import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { defaultDiscoveryRelays } from '../../shared/p2p/src/transport';
import type { Network } from '../../shared/p2p/src/transport';
import { onConnectRelayPage, onDemoPage } from '../../extensions/connect/client/userscript/mesh/demo-contract';
import { ConnectConnection, preference, sitesOnlyPreference, relaySettings } from '../connect-beta/connection';
import { relayProvider } from '../connect-beta/relay-provider';
import { buildSites } from './build';
import { sitesVersion } from './version';

const lab = {
    companion: 'https://client.keewebx.test:8443',
    login: 'https://login.keewebx.test:8443',
    network: { relays: ['wss://client.keewebx.test:8443/relay'], stun: ['stun:127.0.0.1:3478'] }
};

test('a saved Sites routing choice cannot grant access on its own', () => {
    const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const values = new Map<string, string>();
    try {
        Object.defineProperty(globalThis, 'localStorage', { configurable: true,
            value: { getItem: (key: string) => values.get(key) ?? null } });
        values.set(sitesOnlyPreference, 'true');
        expect(relaySettings()).toEqual({ allow: false, only: false });
        values.set(preference, 'true');
        expect(relaySettings()).toEqual({ allow: true, only: true });
        values.delete(sitesOnlyPreference);
        expect(relaySettings()).toEqual({ allow: true, only: false });
        Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw Error('Storage blocked'); } });
        expect(relaySettings()).toEqual({ allow: false, only: false });
    } finally {
        if (before) Object.defineProperty(globalThis, 'localStorage', before);
        else Reflect.deleteProperty(globalThis, 'localStorage');
    }
});

test('the popup may opt in to relay without enabling the demo bridge or retaining a stale request', async () => {
    const original = new Map(['window', 'document', 'location'].map(key =>
        [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const));
    const popup = 'https://beta.keewebx.app/connect/fill.html';
    const location = { href: popup };
    const window = { isSecureContext: true, get top() { return this; }, opener: { closed: false } };
    const session = new AbortController();
    const network: Network = { relays: [], stun: [] };
    try {
        for (const [key, value] of Object.entries({ window, document: { hidden: false }, location })) {
            Object.defineProperty(globalThis, key, { configurable: true, value });
        }
        let requests = 0, label = '';
        const connection = new ConnectConnection(network, {
            path: '/test/grant',
            create(available) {
                return { state: 'idle', close() {}, async request() {
                    if (!available()) throw Error('Unavailable');
                    requests++;
                    throw Error('Synthetic grant request');
                } };
            }
        }, session.signal, text => { label = text; }, onConnectRelayPage);
        expect(onDemoPage()).toBe(false);
        connection.configure(false, true);
        expect(network.requestRelay).toBeUndefined();
        expect(network.relayOnly).toBeUndefined();
        connection.configure(true, true);
        expect(label).toBe('Relay only');
        expect(network.relayOnly).toBe(true);
        expect(requests).toBe(0);
        const first = network.requestRelay!;
        const active = new AbortController().signal;
        connection.configure(true);
        expect(network.relayOnly).toBeUndefined();
        expect(label).toBe('Relay allowed');
        await expect(first(active)).rejects.toThrow('Unavailable');
        connection.configure(true, true);
        const request = network.requestRelay!;
        await expect(request(active)).rejects.toThrow('Synthetic grant request');
        expect(network.relayOnly).toBe(true);
        location.href += '#changed';
        await expect(request(active)).rejects.toThrow('Unavailable');
        location.href = popup;
        window.opener.closed = true;
        await expect(request(active)).rejects.toThrow('Unavailable');
        window.opener.closed = false;
        session.abort();
        await expect(request(active)).rejects.toThrow('Unavailable');
        expect(network.relayOnly).toBeUndefined();
        expect(network.requestRelay).toBeUndefined();
        expect(requests).toBe(1);
    } finally {
        session.abort();
        for (const [name, descriptor] of original) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor);
            else Reflect.deleteProperty(globalThis, name);
        }
    }
});

// Run the browser bundler outside bun:test so nested workspace imports use the normal resolver.
function bundle(options?: typeof lab): Awaited<ReturnType<typeof buildSites>> {
    const command = 'import { buildSites } from "./build.ts";' +
        'console.log(JSON.stringify(await buildSites(' + JSON.stringify(options) + ')))';
    return JSON.parse(execFileSync(process.execPath, ['-e', command], { cwd: import.meta.dir, encoding: 'utf8' }));
}

function checkAdapter(script: string, host: string, matches: string[]) {
    const [, header, content] = script.match(/^\/\/ ==UserScript==\n([\s\S]*?)\n\/\/ ==\/UserScript==\n([\s\S]+)$/)!;
    const directives = header.split('\n').map(line => line.replace(/^\/\/\s*@/, '').replace(/\s+/g, ' '));
    expect(directives.filter(item => !/^(name|description|namespace|version) /.test(item)).sort()).toEqual([
        ...matches.map(url => 'match ' + url), 'noframes', 'run-at document-idle', 'inject-into content',
        'grant GM_info', 'grant GM.getValue', 'grant GM.setValue', 'grant GM.deleteValue',
        'downloadURL none', 'updateURL none'
    ].sort());
    expect(directives).toContain('version ' + sitesVersion);
    expect(content).not.toMatch(/keewebx\.connect\.sites\.relay|turns:[a-z0-9.-]+:443|\/api\/turn/);
    expect(content).toContain(host);
    expect(content).toContain('/connect/fill.html');
    expect(content).toContain('MessageChannel');
    expect(script).not.toMatch(/unsafeWindow|indexedDB|localStorage|sessionStorage|WebSocket|RTCPeerConnection|XMLHttpRequest|GM\.xmlHttpRequest|GM_xmlhttpRequest/);
    expect(script).toContain('redirect: "error"');
    expect(script).toContain('credentials: "omit"');
    expect(script).not.toMatch(/privateKey|generateIdentity|Kdbx|connect\.(fill\.v2|lookup\.v1)|matchToken|queryId|wss:|stun:/);
}

function checkPopup(html: string, sources: string[]) {
    expect(html.match(/type="radio" name="connection-mode"/g)).toHaveLength(3);
    expect(html).toContain('id="direct-only" autocomplete="off" checked>Direct only');
    expect(html).toContain('id="allow-relay" autocomplete="off">Use relay if direct connection fails');
    expect(html).toContain('id="relay-only" autocomplete="off">Relay only');
    const policy = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)![1];
    expect(html.match(/<script\b/gi)).toHaveLength(1);
    expect(html.match(/<style\b/gi)).toHaveLength(1);
    const script = html.match(/<script>([\s\S]*?)<\/script>/i)![1];
    const style = html.match(/<style>([\s\S]*?)<\/style>/i)![1];
    const hash = (value: string) => "'sha256-" + createHash('sha256').update(value).digest('base64') + "'";
    expect(policy.split('; ').sort()).toEqual([
        "default-src 'none'", "base-uri 'none'", "form-action 'none'", 'img-src data:',
        'script-src ' + hash(script), 'style-src ' + hash(style), 'connect-src ' + sources.join(' ')
    ].sort());
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    expect(style).not.toMatch(/@import|url\(/i);
    expect(script).toContain('indexedDB');
    expect(script).toContain('connect.lookup.v1');
    expect(script).not.toMatch(/GM_info|GM\.(get|set|delete)Value|openDemoSnapshot|demo-only-123|sourceMappingURL=/);
}

test('Sites keeps Mesh and pairing storage in the trusted popup with exact inline hashes', () => {
    const { html, script } = bundle();
    checkAdapter(script, 'https://beta.keewebx.app', ['https://*/*']);
    expect(script + html).not.toMatch(/\.keewebx\.test|__FILL_HOST__|__LOGIN_ORIGINS__|__CONNECT_NETWORK__/);
    const sources = defaultDiscoveryRelays();
    if (relayProvider) sources.push('https://beta.keewebx.app' + relayProvider.path);
    else expect(html).not.toMatch(/turns:[a-z0-9.-]+:443|\/api\/turn/);
    checkPopup(html, sources);
});

test('lab installer and popup are pinned to the loopback fixture, including its port', () => {
    const { html, script } = bundle(lab);
    checkAdapter(script, lab.companion, ['https://login.keewebx.test/*', 'https://client.keewebx.test/connect/fill.html']);
    checkPopup(html, lab.network.relays);
    // @match does not pin the port. A wrong-port page must return before touching the DOM.
    const location = new URL('https://login.keewebx.test:9443/signin');
    const window = { origin: location.origin };
    runInNewContext(script, { window, top: window, location, URL, isSecureContext: true,
        GM_info: { injectInto: 'content' }, GM: { getValue() {}, setValue() {}, deleteValue() {} } });
});

test('lab build rejects mismatched origins, alternative relay paths and non-local services', async () => {
    for (const change of [
        { companion: 'https://beta.keewebx.app:8443' }, { login: 'https://login.keewebx.test:9443' },
        { otherLogin: 'https://other.keewebx.test:9443' }, { otherLogin: 'https://other.example:8443' },
        { network: { ...lab.network, relays: ['wss://client.keewebx.test:8443/other'] } },
        { network: { ...lab.network, relays: ['wss://example.test:8443/relay'] } },
        { network: { ...lab.network, stun: ['stun:example.test:3478'] } }
    ]) await expect(buildSites({ ...lab, ...change }).then(() => 'built')).rejects.toThrow('Only loopback fixtures');
});
