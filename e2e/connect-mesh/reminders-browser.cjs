// Run with Node and Bun on PATH. Optional CHROMIUM_EXE selects system Chromium.
// node e2e/connect-mesh/reminders-browser.cjs [chromium] [firefox]
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { chromium, firefox } = require('@playwright/test');

async function run(name, origin) {
    const engines = { chromium, firefox };
    if (!Object.hasOwn(engines, name)) throw Error('Expected chromium or firefox');
    const browser = await engines[name].launch({
        proxy: { server: 'http://127.0.0.1:1', bypass: '127.0.0.1' },
        ...(name === 'chromium' ? {
            executablePath: process.env.CHROMIUM_EXE || undefined,
            args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
        } : {
            firefoxUserPrefs: { 'dom.push.enabled': false, 'network.dns.disablePrefetch': true, 'network.trr.mode': 5 }
        })
    });
    try {
        const page = await browser.newPage({ serviceWorkers: 'block' });
        let blocked = false;
        await page.route('**/*', route => {
            if (new URL(route.request().url()).origin === origin) return route.continue();
            blocked = true;
            return route.abort();
        });
        const start = new Date('2030-01-01T00:00:00Z');
        await page.clock.setFixedTime(start);
        await page.goto(origin);
        await page.evaluate(() => window.runReminders('pair'));
        await page.reload();
        await page.evaluate(() => window.runReminders('wake'));
        await page.clock.setFixedTime(new Date(start.getTime() + 61_000));
        await page.evaluate(() => window.runReminders('retire'));
        if (blocked) throw Error('Unexpected external request');
        console.log(name, browser.version(), 'PASS IndexedDB pairing, signed wakes, expiry, receipt and revocation');
    } finally {
        await browser.close();
    }
}

async function main() {
    const js = execFileSync('bun', ['-e', `
        const build = await Bun.build({ target: 'browser', format: 'iife',
            entrypoints: ['./reminders-browser.ts'] });
        if (!build.success) throw new AggregateError(build.logs);
        process.stdout.write(await build.outputs[0].text());
    `], { cwd: __dirname, maxBuffer: 2 * 1024 * 1024 });
    const server = createServer((request, response) => {
        if (request.method !== 'GET' || request.headers.host !== '127.0.0.1:' + server.address().port) {
            return response.writeHead(403).end();
        }
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; img-src 'self'; connect-src 'none'");
        if (request.url === '/favicon.ico') return response.writeHead(204).end();
        if (request.url === '/') return response.writeHead(200, { 'Content-Type': 'text/html' })
            .end('<!doctype html><title>Local reminder test</title><script src="/fixture.js"></script>');
        if (request.url === '/fixture.js') return response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(js);
        response.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        const origin = 'http://127.0.0.1:' + server.address().port;
        for (const name of process.argv.length > 2 ? process.argv.slice(2) : ['chromium', 'firefox']) {
            await run(name, origin);
        }
    } finally { server.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
