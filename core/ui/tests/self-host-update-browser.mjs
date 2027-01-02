// KEEWEBX_PREVIOUS_DIST=/path/to/extracted/0.5.2 node core/ui/tests/self-host-update-browser.mjs
// Serve two real Web packages on a non-official HTTPS host. Only the subsequent
// rollout changes the worker build timestamp, as in e2e/core/offline.spec.ts.
import { chromium, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';

if (!process.env.KEEWEBX_PREVIOUS_DIST) throw Error('Set KEEWEBX_PREVIOUS_DIST to the extracted pre-refresh release');
const previous = resolve(process.env.KEEWEBX_PREVIOUS_DIST);
const current = resolve(process.env.KEEWEBX_OFFLINE_DIST || 'dist');
const host = 'vault.localhost';
const prefix = '/tools/passwords/';
const worker = readFileSync(join(current, 'service-worker.js'), 'utf8');
const stamp = worker.match(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/)?.[0];
if (!stamp) throw Error('Missing worker build timestamp');
const revision = new Date(Date.parse(stamp) + 60000).toISOString();
const mime = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css',
    '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
function tls() {
    const temp = mkdtempSync(join(tmpdir(), 'self-host-update-'));
    try {
        const key = join(temp, 'key.pem'), cert = join(temp, 'cert.pem');
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
            '-subj', '/CN=' + host, '-addext', 'subjectAltName=DNS:' + host,
            '-keyout', key, '-out', cert], { stdio: 'ignore' });
        return { key: readFileSync(key), cert: readFileSync(cert) };
    } finally { rmSync(temp, { recursive: true, force: true }); }
}

let deployment = 'previous';
const identity = tls();
const publicKey = new X509Certificate(identity.cert).publicKey.export({ type: 'spki', format: 'der' });
const server = createServer(identity, (req, res) => {
    if (deployment === 'offline') return req.socket.destroy();
    const path = new URL(req.url, 'https://' + host).pathname;
    if (path === '/observer') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Observer</title>');
    if (!path.startsWith(prefix)) return res.writeHead(404).end();
    const root = deployment === 'previous' ? previous : current;
    const file = resolve(root, path.slice(prefix.length));
    if (!file.startsWith(root + sep)) return res.writeHead(404).end();
    try {
        const body = deployment === 'subsequent' && path === prefix + 'service-worker.js'
            ? worker.replaceAll(stamp, revision) : readFileSync(file);
        res.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream',
            'Cache-Control': 'no-store' }).end(body);
    } catch { res.writeHead(404).end(); }
});
const browser = await chromium.launch({ args: [
    '--ignore-certificate-errors-spki-list=' + createHash('sha256').update(publicKey).digest('base64'),
    '--host-resolver-rules=MAP ' + host + ' 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'
] });
try {
    await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
    const origin = 'https://' + host + ':' + server.address().port;
    const scope = origin + prefix;
    const url = scope + 'index.html';
    const context = await browser.newContext();
    const external = new Set();
    context.on('request', request => {
        const target = new URL(request.url());
        if (/^https?:$/.test(target.protocol) && target.origin !== origin) external.add(target.origin);
    });
    // Observe the worker from a page outside its scope. Never call update(),
    // unregister(), delete a cache or send an activation message in this test.
    const observer = await context.newPage();
    await observer.goto(origin + '/observer');
    const snapshot = () => observer.evaluate(async url => {
        const registration = await navigator.serviceWorker.getRegistration(url);
        return {
            waiting: registration?.waiting?.state,
            active: registration?.active?.state,
            caches: (await caches.keys()).filter(key => key.startsWith('keewebx-shell-'))
        };
    }, url);
    const ready = page => expect(page.locator('#open-file-input')).toBeAttached({ timeout: 15000 });
    const build = page => page.evaluate(() => window.__KEEWEBX_BUILD_TIME__);
    const old = await context.newPage();
    await old.goto(url);
    await ready(old);
    await expect.poll(snapshot).toMatchObject({ active: 'activated' });
    expect(await old.evaluate(async () => (await navigator.serviceWorker.ready).scope)).toBe(scope);
    expect((await old.reload()).fromServiceWorker()).toBe(true);
    await ready(old);
    const initial = await build(old);
    expect(initial).toBeTruthy();
    expect(initial).not.toBe(stamp);
    await old.evaluate(() => localStorage.setItem('self-host-test', 'preserved'));

    // A previous release can only rely on the browser's own update lifecycle.
    deployment = 'current';
    await old.reload();
    await ready(old);
    await expect.poll(snapshot, { timeout: 15000 }).toMatchObject({ waiting: 'installed' });
    expect(await build(old)).toBe(initial);
    await old.close();
    await expect.poll(async () => (await snapshot()).caches, { timeout: 15000 }).toEqual([expect.stringContaining(stamp)]);
    const app = await context.newPage();
    await app.goto(url);
    await ready(app);
    expect(await build(app)).toBe(stamp);
    console.log('PASS previous self-hosted worker upgraded after normal tab closure');

    // Keep the same app tab open. Startup must activate the next revision
    // without waiting for every window to close or asking for a hard reload.
    deployment = 'subsequent';
    await app.reload();
    await expect.poll(async () => (await snapshot()).caches, { timeout: 15000 }).toEqual([expect.stringContaining(revision)]);
    await ready(app);
    expect(app.url()).toBe(url);
    await app.close();
    deployment = 'offline';
    const offline = await context.newPage();
    expect((await offline.goto(url)).fromServiceWorker()).toBe(true);
    await ready(offline);
    expect(await build(offline)).toBe(stamp);
    expect(await offline.evaluate(() => localStorage.getItem('self-host-test'))).toBe('preserved');
    console.log('PASS nested HTTPS self-host refreshed on normal reload and restarted with the origin offline');

    // Simulate an administrator rolling back while the primary tab has a draft.
    // Another navigation lets the browser discover the change naturally.
    await offline.locator('#open-demo').click();
    await offline.locator('.entry-row[data-entry="GitHub"]').click();
    const notes = offline.getByRole('region', { name: 'Notes', exact: true });
    await notes.getByRole('button', { name: 'Edit notes', exact: true }).click();
    const draft = notes.getByRole('textbox', { name: 'Notes', exact: true });
    await draft.fill('Unsubmitted local changes');
    deployment = 'current';
    const second = await context.newPage();
    await second.goto(url, { waitUntil: 'commit' });
    await expect.poll(snapshot, { timeout: 15000 }).toMatchObject({ waiting: 'installed' });
    if (!second.isClosed()) await second.close();
    await offline.bringToFront();
    await expect(draft).toHaveValue('Unsubmitted local changes');
    await expect(offline.locator('#apply-app-update')).toHaveCount(0);
    expect((await snapshot()).waiting).toBe('installed');
    expect([...external]).toEqual([]);
    console.log('PASS a rollback discovered by another tab left the unsaved draft intact');
} finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
}
