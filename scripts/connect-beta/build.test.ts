import { expiredStatus, groupChoices, lookupStatus } from './picker';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { betaDemo, betaOrigin, betaVersion, buildInstaller } from '../../extensions/connect/client/userscript/mesh/build';
import { defaultDiscoveryRelays } from '../../shared/p2p/src/transport';
import { generateIdentity, identity, nonce } from '../../shared/crypto/src';
import { pairingRecord } from './pairing-store';
import { LookupPresence, ProviderSelection } from './provider-selection';
import { buildBeta, connectSources } from './build';
import { ConnectConnection, relayAllowed } from './connection';
import type { Network } from '../../shared/p2p/src/transport';
import type { RelayProvider } from './relay-provider';
import { betaDemo as appDemo } from '../../extensions/connect/app/mesh/beta';

let temp: string;
let output: string;
let html: string;
const installer = `keewebx-connect-mesh-${betaVersion}.user.js`;

beforeAll(async () => {
    temp = await mkdtemp(join(tmpdir(), 'connect-beta-'));
    output = join(temp, 'package');
    // Exercise the actual CLI in a clean Bun process, including the browser
    // resolver for nested workspace dependencies.
    execFileSync(process.execPath, ['run', join(import.meta.dir, 'build.ts'), output]);
    html = await Bun.file(join(output, 'connect/demo.html')).text();
}, 30_000);
afterAll(async () => { if (temp) await rm(temp, { recursive: true, force: true }); });

test('the package contains only the single-page demo and the exact-URL installer', async () => {
    expect(await readdir(temp)).toEqual(['package']);
    expect((await readdir(output)).sort()).toEqual(['connect', installer]);
    expect(await readdir(join(output, 'connect'))).toEqual(['demo.html']);
    expect(betaOrigin).toBe('https://beta.keewebx.app');
    expect(betaDemo).toBe(betaOrigin + '/connect/demo.html');
    expect(betaDemo).toBe(appDemo);
    const script = await Bun.file(join(output, installer)).text();
    expect(script).toBe(await buildInstaller());
    expect(script.match(/^\/\/ @match\s+.*$/gm)?.map(line => line.split(/\s+/).at(-1))).toEqual([betaDemo]);
    const grants = [...script.matchAll(/^\/\/ @grant\s+(\S+)/gm)].map(match => match[1]);
    expect(grants.filter(name => name !== 'GM_info')).toEqual([]);
    expect(script).not.toMatch(/\.keewebx\.test|unsafeWindow|indexedDB|connect\.(fill\.v2|lookup\.v1)|GM\.(get|set|delete)Value/);
    expect(script).not.toMatch(/localStorage|sessionStorage|matchToken|queryId|privateKey|console\.|WebSocket|fetch\(/);
    expect(html + script).not.toMatch(/(?:login|connect)-beta\.keewebx\.app|__CONNECT_LAB_/);
});

test('nested frames, opener windows, insecure contexts and changed sites never acquire the demo bridge', async () => {
    const script = await Bun.file(join(output, installer)).text();
    for (const variant of ['frame', 'opener', 'insecure', 'port', 'origin', 'query']) {
        const location = { href: variant === 'port' ? betaDemo.replace('.app/', '.app:8443/') :
            variant === 'origin' ? betaDemo.replace('beta.', 'other.') : variant === 'query' ? betaDemo + '?site' : betaDemo };
        const window = { isSecureContext: variant !== 'insecure', opener: variant === 'opener' ? {} : null };
        Object.assign(window, { top: variant === 'frame' ? {} : window });
        const document = { readyState: 'complete', getElementById() { throw Error('Unexpected bridge'); } };
        runInNewContext(script, { document, window, location, GM_info: { injectInto: 'content' } });
    }
});

test('the installer waits for the form and rechecks the exact URL before attaching', async () => {
    const script = await Bun.file(join(output, installer)).text();
    for (const navigate of [false, true]) {
        const location = { href: betaDemo };
        const notice = { hidden: false };
        const window = { isSecureContext: true };
        Object.assign(window, { top: window });
        let ready!: () => void;
        let attached = 0;
        const document = {
            readyState: 'loading',
            addEventListener(event: string, callback: () => void, options: { once: boolean }) {
                expect(event).toBe('DOMContentLoaded');
                expect(options.once).toBe(true);
                ready = callback;
            },
            getElementById: () => notice,
            querySelector: () => ({ addEventListener: () => attached++ })
        };
        runInNewContext(script, { document, window, location, GM_info: { injectInto: 'content' } });
        expect(attached).toBe(0);
        expect(notice.hidden).toBe(false);
        if (navigate) location.href += '#changed';
        ready();
        expect(attached).toBe(navigate ? 0 : 1);
        expect(notice.hidden).toBe(!navigate);
    }
});

test('missing or page-world injection metadata reports a blocked script without attaching', async () => {
    const script = await Bun.file(join(output, installer)).text();
    for (const manager of [{}, { GM_info: {} }, { GM_info: { injectInto: 'page' } }]) {
        const window = { isSecureContext: true };
        Object.assign(window, { top: window });
        const flags: string[] = [];
        const notice = { hidden: false, setAttribute: (key: string) => flags.push(key) };
        const document = { readyState: 'complete', getElementById: () => notice };
        runInNewContext(script, { document, window, location: { href: betaDemo }, ...manager });
        expect(flags).toEqual(['data-connect-blocked']);
        expect(notice.hidden).toBe(false);
    }
});

test('an existing package or symlink cannot be overwritten', async () => {
    const path = join(temp, 'redirect');
    await symlink(output, path, 'dir');
    try {
        await expect(buildBeta(path)).rejects.toThrow('empty output directory');
    } finally {
        await unlink(path);
    }
    await expect(buildBeta(output)).rejects.toThrow('empty output directory');
    await expect(buildBeta('')).rejects.toThrow('Usage');
});

test('the demo has no remote assets and authorizes only the exact inline script and style', () => {
    const policy = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1];
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
    const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/gi)];
    expect(scripts).toHaveLength(1);
    expect(styles).toHaveLength(1);
    expect(html.match(/<script\b/gi)).toHaveLength(1);
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    const hash = (text: string) => createHash('sha256').update(text).digest('base64');
    expect(policy?.split('; ').sort()).toEqual([
        "default-src 'none'", "base-uri 'none'", "form-action 'none'", 'img-src data:',
        `style-src 'sha256-${hash(styles[0][1])}'`, `script-src 'sha256-${hash(scripts[0][1])}'`,
        'connect-src ' + defaultDiscoveryRelays().join(' ')
    ].sort());
    expect(styles[0][1]).not.toMatch(/@import|url\(|@font-face/i);
    const markup = html.replace(/<script>[\s\S]*?<\/script>/gi, '');
    expect(markup).not.toMatch(/(?:src|href)="(?!data:image\/svg\+xml;base64,|\/connect\/keewebx-connect-mesh\.user\.js")|\son\w+=|\sstyle=/i);
    expect(scripts[0][1]).not.toMatch(/turns?:[a-z0-9.-]+:\d+|demo-only-123|KdbxFillSource|openDemoVault|sourceMappingURL=/i);
});

test('paired browsers show reachability and the login picker before setup help', () => {
    const body = html.split('<script>')[0];
    const login = body.match(/<section id="login" hidden>([\s\S]*?)<\/section>/)?.[1] ?? '';
    expect(body.indexOf('<section id="login"')).toBeLessThan(body.indexOf('<section id="direct"'));
    expect(login).toContain('<span id="online-summary" aria-live="polite">');
    expect(login).toContain('<ul id="online-devices"></ul>');
    expect(login).toContain('<button type="button" id="retry-online"');
    expect(login.indexOf('id="online-summary"')).toBeLessThan(login.indexOf('<form'));
    expect(login.indexOf('id="fill"')).toBeLessThan(login.indexOf('id="choices"'));
    expect(login.indexOf('id="choices"')).toBeLessThan(login.indexOf('id="legacy-mode"'));
    expect(login).toContain('approve it in KeeWebX');
});

test('the browser ID and exact URL stay visible with authorization and troubleshooting collapsed', () => {
    const body = html.split('<script>')[0];
    const direct = body.match(/<section id="direct" hidden>([\s\S]*?)<\/section>/)?.[1] ?? '';
    const visible = direct.split('<details')[0];
    expect(visible).not.toContain('hidden');
    expect(visible).toContain('id="browser-key"');
    expect(visible).toContain(`<bdi id="entry-url">${betaDemo}</bdi>`);
    const guide = direct.match(/<details id="authorize-help">([\s\S]*?)<\/details>/)?.[1];
    expect(guide).toContain('How to allow autofill for this browser');
    expect(guide).toContain('vault owner’s device');
    expect(guide).toContain('Original owner');
    expect(guide).toContain('Mesh → Devices → Mesh members');
    expect(guide).toContain('Allow account suggestions');
    expect(guide).toContain('Manage autofill access');
    expect(guide).toContain('select the open vault');
    expect(guide).toContain('Mesh → Vaults → Open vaults');
    expect(guide).not.toContain('expand it');
    expect(guide).toContain('Allow Autofill');
    expect(guide).toContain('each test entry');
    expect(guide).not.toContain('<details');
    expect(guide).toContain('The path is required');
    expect(guide).toContain('trailing slash, query string or fragment');
    expect(body.match(/id="browser-key"/g)).toHaveLength(1);
    const help = direct.match(/<details id="fill-help">([\s\S]*?)<\/details>/)?.[1];
    expect(help).toContain('Check that Autofill via Mesh is on');
    expect(help).toContain('Check the exact URL');
    expect(help).toContain('Older fill-only access');
    expect(help).toContain('Auto-Type');
});

test('the picker has an explicit cancel and compatibility mode never replaces an empty search', () => {
    const body = html.split('<script>')[0];
    expect(body).toContain('id="cancel-fill"');
    expect(body).toContain('<div id="choices"></div>');
    expect(body).toContain('id="legacy-mode"');
    expect(body).not.toContain('Request from');
    expect(html).toContain('connect.lookup.v1');
});

test('a search, a choice and a pending approval never share the same timeout message', () => {
    expect(expiredStatus('lookup')).toContain('No approval was requested');
    expect(expiredStatus('choose')).toContain('Choose a login');
    expect(expiredStatus('approval')).toContain('No approval received');
    expect(expiredStatus('fill')).toContain('Check the fields');
});

test('only an authenticated response can report an empty match, without identifying a vault', () => {
    const source = { provider: { id: 'private-key-id', name: 'Private provider' }, matches: [] };
    const empty = { checking: false, sources: [], accounts: [] };
    expect(lookupStatus({ ...empty, checking: true })).toMatch(/Checking/);
    const waiting = lookupStatus({ ...empty, checking: true, sources: [
        { ...source, status: 'ready' }, { ...source, status: 'pending' }
    ] });
    expect(waiting).toContain('1 ready · 1 waiting');
    expect(waiting).not.toMatch(/Private provider|private-key-id|No matching login/);
    expect(lookupStatus(empty)).toMatch(/No device available/);
    const partial = lookupStatus({ ...empty, sources: [
        { ...source, status: 'ready' }, { ...source, status: 'timeout' }
    ] });
    expect(partial).toMatch(/No matching login.*full test URL.*timed out/);
    expect(partial).not.toMatch(/private|denied|locked vault/i);
    expect(lookupStatus({ ...empty, sources: [{ ...source, status: 'unavailable' }] }))
        .not.toMatch(/No matching login|private|denied|locked vault/i);
});

test('device list refresh is optional and requires no action in the owner app', () => {
    const direct = html.match(/<section id="direct" hidden>([\s\S]*?)<\/section>/)?.[1] ?? '';
    const recovery = direct.match(/<details id="device-recovery">([\s\S]*?)<\/details>/)?.[1];
    expect(recovery).toContain('<summary>Missing a device?</summary>');
    expect(recovery).toContain('Pairing sends the device list automatically');
    expect(recovery).toContain('You can search the paired device while the list loads');
    expect(recovery).toContain('Keep KeeWebX open on the network owner’s device');
    expect(recovery).toContain('id="refresh-providers">Refresh devices</button>');
    expect(direct).not.toContain('Send device list');
});

test('the direct-only demo excludes one-time controls, grant delivery and delegated login requests', () => {
    const [body, script] = html.split('<script>');
    expect(body).not.toMatch(/Headless|one-time|other-mode|data-once|data-direct|Other connection options/i);
    expect(script).not.toMatch(/Waiting for Member approval|Receive one request|kwx\/connect-live\/1|fill-once|Unexpected grant/);
    expect(script).toContain('kwx/connect-directory/1');
    expect(script).toContain('connect.fill.v2');
});

test('the invitation, comparison and reset controls are independent of the test form', () => {
    const body = html.split('<script>')[0];
    expect(body).toContain('Use synthetic data only');
    expect(body).toContain(`<bdi id="site">${betaDemo}</bdi>`);
    expect(body).toContain('<div id="setup" hidden>');
    expect(body).toContain('<div id="missing">');
    expect(body).toContain('<a id="install" href="/connect/keewebx-connect-mesh.user.js" target="_blank" rel="noopener noreferrer">Install the test userscript</a>');
    expect(body).toContain('id="recheck">Reload and check</button>');
    expect(body).toContain('<output id="output" aria-live="polite">Checking for the test userscript…</output>');
    expect(body).toContain('id="reset" hidden');
    const pair = body.match(/<section id="pair" hidden>([\s\S]*?)<\/section>/)?.[1];
    expect(pair).toContain('<textarea id="invitation"');
    expect(pair).toContain('id="join"');
    expect(pair).toContain('id="show-qr"');
    expect(pair).toContain('id="scan-qr"');
    expect(pair).toContain('<input type="checkbox" autocomplete="off" id="remember"> Remember this browser');
    expect(body).toContain('<section id="direct" hidden>');
    expect(body).toContain('<select id="provider" autocomplete="off">');
    expect(body).toContain('<div id="switch-device" hidden>');
    expect(body).toContain('Use older fill-only access');
    expect(body).toContain('id="check-devices" hidden>Check again</button>');
    expect(pair).toContain('Mesh → Devices → Add device');
    expect(pair).toContain('Show the QR code on either screen');
    expect(pair).toContain('Add device → Show QR code');
    expect(pair).toContain('Private invitation code');
    expect(body).toContain('Add device → Scan QR code');
    expect(body).not.toContain('Show Connect QR instead');
    const camera = body.match(/<section id="camera" hidden>([\s\S]*?)<\/section>/)?.[1];
    expect(camera).toContain('Add device → Show QR code');
    expect(pair).toContain('Autofill via Mesh');
    expect(pair).toContain('Extensions → KeeWebX Connect');
    expect(pair).toContain('Allow browser extension connections');
    expect(body).toContain('id="clear" class="secondary" hidden>Clear fields</button>');
    expect(body).toContain('<section id="camera" hidden>');
    expect(body).toContain('id="cancel-scan"');
    expect(pair).toContain('<details id="manual">');
    expect(body).toContain('<section id="scan" hidden>');
    expect(body).toContain('<img id="browser-qr" alt="Temporary Connect pairing code" draggable="false" hidden>');
    const compare = body.match(/<section id="compare" hidden>([\s\S]*?)<\/section>/)?.[1];
    expect(compare).toContain('<strong>autofill requests only</strong> with no vault access');
    expect(compare).toContain('<bdi id="owner-details" hidden></bdi>');
    expect(compare).toContain('<code></code>');
    expect(compare).toContain('id="matches"');
    expect(compare).toContain('id="reject"');
    expect(body.match(/<a\b/gi)).toHaveLength(1);
    expect(body).not.toMatch(/companion/i);
});

test('exactly two empty fields are hidden until pairing and the fill button cannot submit', () => {
    const body = html.split('<script>')[0];
    const login = body.match(/<section id="login" hidden>([\s\S]*?)<\/section>/)?.[1] ?? '';
    expect(body.match(/<form /g)).toHaveLength(1);
    expect(login.match(/<input /g)).toHaveLength(2);
    const form = login.match(/<form method="post" action="\/connect\/demo.html" autocomplete="off">([\s\S]*?)<\/form>/)?.[1];
    expect(form).toContain('id="username" type="text" autocomplete="off"');
    expect(form).toContain('id="password" type="password" autocomplete="off"');
    expect(form).not.toMatch(/<button|value=|formtarget=|formaction=|name=|type="submit"/i);
    expect(login).toContain('<button type="button" id="fill" disabled>Find logins</button>');
});

test('remembering a direct pairing projects only the exact-site profile and pinned keys', async () => {
    const keys = await generateIdentity();
    const ownerKey = (await identity(await generateIdentity())).publicKey;
    const clientKey = (await identity(keys)).publicKey;
    const link = { ownerKey, clientKey, networkId: nonce(), admission: nonce(), secret: nonce(), origin: betaOrigin };
    const providers = [ownerKey];
    const profile = { link: { ...link, password: 'fixture-only' }, keys };
    const pairing = { profile, providers, username: 'synthetic', password: 'fixture-only' };
    const saved = pairingRecord(pairing);
    expect(saved).toEqual({ profile: { keys, link }, providers });
    expect(saved.profile.keys.privateKey.extractable).toBe(false);
    expect(saved.providers).not.toBe(providers);
    expect(pairingRecord({ profile, providers: [], awaitingDirectory: true }))
        .toEqual({ profile: saved.profile, providers: [], awaitingDirectory: true });
    expect(pairingRecord({ profile, providers: [] })).toEqual({ profile: saved.profile, providers: [] });
    expect(() => pairingRecord({ profile, providers, awaitingDirectory: true })).toThrow();
    for (const delegated of [
        { ...pairing, grant: 'one-time' },
        { ...pairing, profile: { ...profile, grant: 'one-time' } },
        { ...pairing, profile: { keys, link: { ...link, grant: 'one-time' } } }
    ]) expect(() => pairingRecord(delegated)).toThrow();
    expect(() => pairingRecord({ profile, providers: [clientKey] })).toThrow();
    expect(() => pairingRecord({ profile, providers: [ownerKey, ownerKey] })).toThrow();
    expect(() => pairingRecord({ profile, providers: ['unknown'] })).toThrow();
    expect(() => pairingRecord({ profile: { keys, link: { ...link, origin: betaOrigin + '/' } }, providers })).toThrow();
    const exportable = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    expect(() => pairingRecord({ profile: { keys: exportable, link }, providers })).toThrow();
    const unsupported = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, false, ['sign', 'verify']);
    expect(() => pairingRecord({ profile: { keys: unsupported, link }, providers })).toThrow();
});

test('presence is a short per-pairing scheduling hint, expired by time, clock rollback or retry', () => {
    let now = 100;
    const hints = new LookupPresence(() => now);
    hints.answered('a');
    hints.silent('b');
    now += 9999;
    expect(hints.connection('a')).toBe('online');
    expect(hints.connection('b')).toBe('cooldown');
    expect(new LookupPresence().connection('a')).toBe('unknown');
    now++;
    expect(hints.connection('a')).toBe('unknown');
    expect(hints.connection('b')).toBe('unknown');
    hints.answered('a');
    now--;
    expect(hints.connection('a')).toBe('unknown');
    hints.silent('a');
    hints.clear();
    expect(hints.connection('a')).toBe('unknown');
});

test('first responding paired device wins while an explicit choice survives directory reordering', async () => {
    const selection = new ProviderSelection();
    const controller = new AbortController();
    selection.refresh(['owner', 'member', 'another'], 'owner');
    const visited: string[] = [];
    const run = () => selection.check(controller.signal, async key => {
        visited.push(key);
        if (key === 'owner') throw Error('not reachable');
    }, () => {});
    await run();
    expect(visited).toEqual(['owner', 'member', 'another']);
    expect(selection.current).toBe('member');
    expect(selection.status('owner')).toBe('Unconfirmed');
    expect(selection.status('member')).toBe('Online');
    expect(selection.connection('owner')).toBe('unknown');
    expect(selection.connection('member')).toBe('online');
    selection.choose(2);
    selection.refresh(['member', 'another', 'owner'], 'owner');
    await run();
    expect(selection.current).toBe('another');
    expect(selection.index).toBe(1);
    selection.filled('another');
    selection.refresh(['owner', 'member', 'another'], 'owner');
    await run();
    expect(selection.current).toBe('another');
    selection.expire();
    expect(selection.connection('member')).toBe('unknown');
    expect(selection.status('another')).toBe('Unconfirmed');
    expect(selection.current).toBe('another');
    selection.refresh(['owner', 'member'], 'owner');
    await run();
    expect(selection.current).toBe('member');
    selection.choose(2);
    expect(selection.current).toBe('member');
    selection.refresh([], 'owner');
    expect(selection.current).toBeUndefined();
});

test('starting a fill stops unfinished probes without expiring the confirmed target', async () => {
    const selection = new ProviderSelection();
    selection.refresh(['owner', 'member'], 'owner');
    const controller = new AbortController();
    let finish!: () => void;
    const late = new Promise<void>(resolve => { finish = resolve; });
    const checking = selection.check(controller.signal, async key => {
        if (key === 'owner') await late;
    }, () => {});
    expect(selection.ready).toBeUndefined();
    await Promise.resolve();
    expect(selection.ready).toBe('member');
    controller.abort();
    selection.stopProbes();
    finish();
    await checking;
    expect(selection.checking).toBe(false);
    expect(selection.status('owner')).toBe('Unconfirmed');
    expect(selection.status('member')).toBe('Online');
    expect(selection.ready).toBe('member');
    selection.expire();
    expect(selection.status('member')).toBe('Unconfirmed');
    expect(selection.ready).toBe('member');
});

test('filling from a manually selected older device keeps it selected while another is online', async () => {
    const selection = new ProviderSelection();
    selection.refresh(['owner', 'older'], 'owner');
    await selection.check(new AbortController().signal, async key => {
        if (key === 'older') throw Error('unsupported');
    }, () => {});
    expect(selection.ready).toBe('owner');
    selection.choose(1);
    selection.filled('older');
    expect(selection.ready).toBe('older');
    expect(selection.status('older')).toBe('Unconfirmed');
});

test('discard late replies after cancellation without losing a manual selection or probing removed keys', async () => {
    const selection = new ProviderSelection();
    const controller = new AbortController();
    selection.refresh(['a', 'b', 'c', 'd', 'e'], 'a');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const seen: string[] = [];
    const run = selection.check(controller.signal, async key => {
        seen.push(key);
        await gate;
    }, () => {});
    expect(seen).toEqual(['a', 'b', 'c', 'd']);
    selection.choose(1);
    controller.abort();
    selection.refresh(['b', 'z'], 'z');
    release();
    await run;
    expect(selection.current).toBe('b');
    expect(selection.status('b')).toBe('Unconfirmed');
    expect(seen).not.toContain('e');
    expect(selection.checking).toBe(false);
});

test('the hosted relay can add one exact same-origin endpoint to the discovery policy', () => {
    const direct = defaultDiscoveryRelays().join(' ');
    expect(connectSources()).toBe(direct);
    expect(connectSources('/test/grant')).toBe(direct + ' ' + betaOrigin + '/test/grant');
    for (const path of ['/', '//other.host', '/test/grant https:', '/test/grant; script-src *', '/test/..', '/test/grant?']) {
        expect(() => connectSources(path)).toThrow();
    }
    expect(html).toContain('<details id="connection" hidden>');
    expect(html.match(/type="radio" name="connection-mode"/g)).toHaveLength(3);
    expect(html).toContain('id="direct-only" autocomplete="off" checked>Direct only');
    expect(html).toContain('id="allow-relay" autocomplete="off">Use relay if direct connection fails');
    expect(html).toContain('id="relay-only" autocomplete="off">Relay only');
});

test('relay permission is lazy, scoped to this tab and unavailable to a stale channel', async () => {
    const original = new Map(['window', 'document', 'location', 'localStorage'].map(key =>
        [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const));
    const location = { href: betaDemo };
    const document = { hidden: false };
    const window = { isSecureContext: true, get top() { return this; } };
    let stored = 'false';
    const localStorage = { getItem: () => stored };
    for (const [key, value] of Object.entries({ window, document, location, localStorage })) {
        Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    const session = new AbortController();
    try {
        let closed = 0, requests = 0, label = '';
        const network: Network = { relays: [], stun: [] };
        const provider: RelayProvider = {
            path: '/test/grant',
            create(available) {
                return {
                    state: 'idle',
                    async request() {
                        if (!available()) throw Error('unavailable');
                        requests++;
                        throw Error('synthetic request');
                    },
                    close() { closed++; }
                };
            }
        };
        const connection = new ConnectConnection(network, provider, session.signal, text => { label = text; });
        connection.configure(relayAllowed());
        expect(network.requestRelay).toBeUndefined();
        expect(label).toBe('Direct only');
        stored = 'true';
        connection.configure(relayAllowed());
        expect(label).toBe('Relay allowed');
        expect(requests).toBe(0);
        const request = network.requestRelay!;
        const active = new AbortController().signal;
        document.hidden = true;
        await expect(request(active)).rejects.toThrow('unavailable');
        document.hidden = false;
        location.href = betaDemo + '#changed';
        await expect(request(active)).rejects.toThrow('unavailable');
        location.href = betaDemo;
        expect(requests).toBe(0);
        await expect(request(active)).rejects.toThrow('synthetic request');
        expect(requests).toBe(1);
        connection.observed('relay');
        expect(label).toContain('Last connection: Relay');
        connection.configure(false);
        expect(network.requestRelay).toBeUndefined();
        expect(closed).toBe(1);
        connection.configure(true);
        await expect(request(active)).rejects.toThrow('unavailable');
        connection.observed('direct');
        expect(label).toContain('Last connection: Direct');
        session.abort();
        expect(closed).toBe(2);
        expect(network.requestRelay).toBeUndefined();
        connection.configure(true);
        expect(connection.enabled).toBe(false);
    } finally {
        session.abort();
        for (const [name, descriptor] of original) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor);
            else Reflect.deleteProperty(globalThis, name);
        }
    }
});

test('only ready devices count as responses while other sources expire, wait or skip a retry', () => {
    const row = {
        provider: { id: 'private-key', name: 'Private device' }, username: 'Private user',
        title: 'Private login', vaultName: 'Private vault', vaultRef: 'vault', versionRef: 'version', entryRef: 'entry'
    };
    const [ready, timeout, unavailable, skipped, pending] =
        (['ready', 'timeout', 'unavailable', 'skipped', 'pending'] as const).map(status => ({
            status, provider: row.provider, matches: status === 'ready' ? [row] : []
        }));
    const account = { ...row, sources: [row], status: 'checking' as const };
    const waiting = lookupStatus({ checking: true, sources: [ready, timeout, unavailable, skipped, pending], accounts: [account] });
    expect(waiting).toContain('1 ready · 1 timed out · 1 did not respond · 1 skipped · 1 waiting');
    expect(waiting).not.toMatch(/checked|private|Choose a login/i);
    const unconfirmed = { ...pending, status: 'unconfirmed' as const };
    const online = { ...account, status: 'current' as const, recommended: row };
    for (const sources of [[ready], [ready, timeout, unavailable, skipped, unconfirmed]]) {
        expect(lookupStatus({ checking: false, sources, accounts: [online] })).toBe('Choose a login.');
    }
    const empty = lookupStatus({ checking: false, sources: [skipped, unconfirmed], accounts: [] });
    expect(empty).toContain('1 not queried · 1 skipped');
    expect(empty).toContain('Refresh devices');
    expect(empty).not.toMatch(/timed out|private/i);
});

test('the picker groups uncertain versions once and preserves each original choice and conflict', () => {
    const row = {
        provider: { id: 'a', name: 'Member' }, username: 'synthetic',
        title: 'Login', vaultName: 'Lab', vaultRef: 'vault', versionRef: 'v', entryRef: 'entry'
    };
    const account = { ...row, sources: [row], status: 'current' as const, recommended: row };
    const first = { ...row, sources: [row], status: 'unknown' as const };
    const second = { ...first, entryRef: 'another-entry' };
    const conflict = { ...first, status: 'conflict' as const };
    const groups = groupChoices([account, first, conflict, second]);
    expect([...groups.keys()]).toEqual(['current', 'unknown', 'conflict']);
    expect(groups.get('current')![0].recommended).toBe(row);
    expect(groups.get('unknown')![0]).toBe(first);
    expect(groups.get('unknown')![1]).toBe(second);
    expect(groups.get('conflict')![0]).toBe(conflict);
    expect(groups.get('unknown')!.every(choice => !choice.recommended)).toBe(true);
});

test('a pending directory remains visible when all known devices have replied', () => {
    const ready = { status: 'ready' as const, provider: { id: 'key', name: 'Device' }, matches: [] };
    expect(lookupStatus({ checking: true, sources: [ready], accounts: [] }))
        .toBe('Checking the device list… 1 ready.');
});
