import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { betaDemo } from '../../extensions/connect/client/userscript/mesh/demo-contract';
import { relay } from './loopback-relay';
import { expectTestPath, observeTestPaths, startLoopbackTurn } from './loopback-turn';

// KEEWEBX_CONNECT_TURN=1 bunx playwright test e2e/core/connect-turn.spec.ts --project=firefox
test.skip(process.env.KEEWEBX_CONNECT_TURN !== '1', 'Opt in with local coturn on PATH.');
test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off',
    launchOptions: { firefoxUserPrefs: { 'media.peerconnection.ice.loopback': true } } });

function fixtureBundle() {
    return execFileSync('bun', ['build', resolve(__dirname, 'connect-turn-client.ts'),
        '--target=browser', '--format=iife', '--minify'], { encoding: 'utf8' });
}

const cases = [
    { name: 'Connect pairs, refreshes devices and fills one approved login when both ends require TURN', relayOnly: false, blocked: true },
    { name: 'Connect Relay only on the requester keeps pairing, directory and fill off a usable direct path', relayOnly: true, blocked: false }
];
const measure = process.env.KEEWEBX_CONNECT_MEASURE === '1';
if (measure) {
    for (const relayOnly of [false, true]) for (const blocked of [false, true]) {
        const name = `Measure Connect ${relayOnly ? 'relay only' : 'automatic'}, direct ${blocked ? 'blocked' : 'available'}`;
        cases.push({ name, relayOnly, blocked });
    }
}
for (const { name, relayOnly, blocked } of cases) test(name, async ({ page, browser, browserName }, info) => {
    test.setTimeout(150_000);
    const expectedPath = relayOnly || blocked ? 'relay' : 'direct';
    const paths: Record<string, string | undefined> = {};
    const bundle = fixtureBundle();
    const discovery = relay();
    const client = await browser.newPage({ serviceWorkers: 'block' });
    const turn = await startLoopbackTurn('tcp');
    async function prepare(tab: Page) {
        await discovery.install(tab.context());
        await observeTestPaths(tab.context(), blocked);
        const url = 'https://example.test/';
        await tab.route('**/*', route => route.request().url() === url ?
            route.fulfill({ contentType: 'text/html', body: '<title>Connect</title>' }) : route.abort());
        await tab.goto(url);
        await tab.addScriptTag({ content: bundle });
        await tab.evaluate(opts => {
            if (!opts.blocked) {
                // The fixture substitutes self-hosted coturn for the hosted grant.
                // Mirror its relay policy only in TURN rooms. Leave discovery and
                // ordinary direct WebRTC completely unrestricted on both sides.
                const Native = window.RTCPeerConnection;
                window.RTCPeerConnection = class extends Native {
                    constructor(config: RTCConfiguration = {}) {
                        const localTurn = config.iceServers?.some(server => [server.urls].flat().includes(opts.grant.url));
                        super(localTurn ? { ...config, iceTransportPolicy: 'relay' } : config);
                    }
                };
            }
            window.connectTurn = window.connectTurnFixture(opts.client, opts.grant, opts.expectedPath);
            if (opts.relayOnly && opts.client) window.connectTurn.network.relayOnly = true;
        }, { client: tab === client, grant: turn.grant(), relayOnly, blocked, expectedPath } as const);
    }
    try {
        await Promise.all([prepare(page), prepare(client)]);
        const owner = page.evaluate(() => window.connectTurn.owner());
        const first = async () => {
            await page.waitForFunction(() => !!window.connectTurn.invitation);
            const invitation = await page.evaluate(() => window.connectTurn.invitation);
            return client.evaluate(text => window.connectTurn.join(text), invitation);
        };
        const [, received] = await Promise.all([owner, first()]);
        expect(received).toBe(true);
        expect(await client.evaluate(() => window.connectTurn.read())).toBe(true);
        expect(await page.evaluate(() => window.connectTurn.receipts)).toMatchObject({ saved: 1, directory: 2 });
        expect(await client.evaluate(() => window.connectTurn.receipts)).toMatchObject({ saved: 1, ok: 2 });

        // Find logins starts a live provider lookup and a directory refresh in parallel.
        const approve = async () => {
            const button = page.getByRole('button', { name: 'Approve one fill' });
            await expect(button).toBeVisible({ timeout: 32_000 });
            expect(await page.evaluate(() => window.connectTurn.reads)).toBe(0);
            expect(await client.evaluate(() => window.connectTurn.deliveries)).toBe(0);
            if (relayOnly || measure) {
                await Promise.all([expectTestPath(client, expectedPath), expectTestPath(page, expectedPath)]);
                paths.client = await client.evaluate(() => window.selectedTestPath?.());
                paths.provider = await page.evaluate(() => window.selectedTestPath?.());
                expect(paths).toEqual({ client: expectedPath, provider: expectedPath });
            }
            await button.click();
        };
        const [, outcome] = await Promise.all([
            page.evaluate(() => window.connectTurn.serve()),
            client.evaluate(() => window.connectTurn.findAndSelect()),
            approve()
        ]);
        expect(outcome).toBe('filled');
        expect(await page.evaluate(() => window.connectTurn.reads)).toBe(1);
        expect(await client.evaluate(() => window.connectTurn.deliveries)).toBe(1);
        expect(await page.evaluate(() => window.connectTurn.receipts)).toMatchObject({ ready: 1, done: 2 });
        expect(await client.evaluate(() => window.connectTurn.receipts)).toMatchObject({ query: 1, select: 1, ack: 2 });
        if (expectedPath === 'relay') {
            for (const tab of [page, client]) expect(await tab.evaluate(() => window.connectTurn.directFrames)).toBe(0);
        }
        if (measure) {
            const { find, filled } = await client.evaluate(() => window.connectTurn.timings);
            const { visible, click } = await page.evaluate(() => window.connectTurn.timings);
            expect(find > 0 && visible >= find && click >= visible && filled >= click).toBe(true);
            const result = JSON.stringify({ browser: browserName, relayOnly, blocked, paths,
                findToApprovalMs: Math.round(visible - find), clickToFillMs: Math.round(filled - click) });
            console.log(result);
            await info.attach('connect-latency', { body: result, contentType: 'application/json' });
        }
    } finally {
        await client.close();
        await turn.close();
    }
});

// Load the real pairing page, picker and form bridge. Only the transport
// endpoints and the script manager's injection marker come from this lab.
function loopbackDemo() {
    return execFileSync('bun', ['-e', `
        import { resolve } from 'node:path';
        import { page } from './scripts/connect-beta/pages';
        import { buildInstaller } from './extensions/connect/client/userscript/mesh/build';
        const client = resolve('scripts/connect-beta/client.ts');
        const fixture = resolve('e2e/core/connect-turn-client.ts');
        const build = await Bun.build({
            entrypoints: [client], target: 'browser', format: 'iife', minify: true,
            define: { __CONNECT_STUN__: '[]' },
            plugins: [{ name: 'loopback', setup(builder) {
                builder.onResolve({filter: /(?:relay-provider|browser\\/trystero)$/},
                    args => args.importer === client ? { path: fixture } : undefined);
            } }]
        });
        if (!build.success) throw new AggregateError(build.logs);
        const script = await build.outputs[0].text() + ';const GM_info={injectInto:"content"};\\n' + await buildInstaller();
        const styles = await Bun.file('scripts/connect-beta/styles.css').text();
        process.stdout.write(page("connect-src wss://relay.example.test", script, styles, 'data:,'));
    `], { cwd: resolve(__dirname, '../..'), encoding: 'utf8' });
}

test('a paired owner can approve a relayed login while the device list is unavailable', async ({ page, browser }) => {
    test.setTimeout(100_000);
    const html = loopbackDemo();
    const bundle = fixtureBundle();
    const discovery = relay();
    const client = await browser.newPage({ serviceWorkers: 'block' });
    const turn = await startLoopbackTurn('tcp');
    try {
        for (const tab of [page, client]) {
            await discovery.install(tab.context());
            await observeTestPaths(tab.context(), true);
            await tab.route('**/*', route => route.request().url() === betaDemo ?
                route.fulfill({ contentType: 'text/html', body: tab === client ? html : '<title>Owner</title>' }) : route.abort());
        }
        await client.addInitScript(grant => {
            window.loopbackGrant = grant;
            // Expose only the test picker's shadow tree for Playwright assertions.
            window.addEventListener('DOMContentLoaded', () => {
                const host = document.getElementById('choices')!;
                host.attachShadow = () => Element.prototype.attachShadow.call(host, { mode: 'open' });
            });
        }, turn.grant());
        await Promise.all([page.goto(betaDemo), client.goto(betaDemo)]);
        await page.addScriptTag({ content: bundle });
        const owner = page.evaluate(grant => {
            window.connectTurn = window.connectTurnFixture(false, grant);
            return window.connectTurn.owner(false); // No directory listener during the first search.
        }, turn.grant());
        await page.waitForFunction(() => !!window.connectTurn.invitation);
        await client.bringToFront();
        const choices = client.locator('#choices');
        await client.locator('#connection summary').click();
        await expect(client.getByRole('radio', { name: 'Direct only' })).toBeChecked();
        await client.locator('#relay-only').evaluate((radio: HTMLInputElement) => radio.click());
        await expect(client.locator('#direct-only')).toBeChecked();
        await client.getByRole('radio', { name: 'Relay only' }).check();
        await expect(client.locator('#connection-status')).toHaveText('Relay only');
        await client.locator('#allow-relay').check();
        await expect(client.getByRole('radio', { name: 'Use relay if direct connection fails' })).toBeChecked();
        await expect(client.locator('#relay-only')).not.toBeChecked();
        await client.locator('#remember').check();
        await client.locator('#manual summary').click();
        await client.locator('#invitation').fill(await page.evaluate(() => window.connectTurn.invitation));
        await client.locator('#join').click();
        await client.locator('#matches').click({ timeout: 32_000 });
        await owner;
        const find = client.getByRole('button', { name: 'Find logins' });
        await expect(find).toBeEnabled({ timeout: 3000 });
        await expect(client.locator('#reset')).toHaveText('Forget this browser', { timeout: 3000 });

        // A click while no device is ready waits for a signed capability.
        const summary = client.locator('#online-summary');
        const live = client.locator('#online-devices li[data-status="online"] span');
        await find.click();
        await expect(client.locator('#cancel-fill')).toBeVisible();
        await expect(live).toHaveCount(0);
        expect(await client.evaluate(() => window.connectTurn.receipts)).toMatchObject({ query: 0, select: 0 });
        const serving = page.evaluate(() => window.connectTurn.serve());
        const request = choices.getByRole('button', { name: /Request from .*Relay/ });
        await expect(request).toBeVisible({ timeout: 32_000 });
        await expect(choices.getByText('synthetic')).toBeVisible();
        const approve = page.getByRole('button', { name: 'Approve one fill' });
        await expect(approve).toBeHidden();
        // A missing directory alone does not make the signed online answer ambiguous.
        await expect(choices.locator('.warning, .review-note')).toHaveCount(0);
        await expect(choices.getByText('Review devices')).toHaveCount(0);
        await request.click();
        await expect(approve).toBeVisible();
        expect(await page.evaluate(() => window.connectTurn.reads)).toBe(0);
        await approve.click();
        await serving;
        await expect(client.locator('#username')).toHaveValue('synthetic');
        await expect(client.locator('#password')).toHaveValue('demo-only');
        expect(await page.evaluate(() => window.connectTurn.reads)).toBe(1);
        expect(await page.evaluate(() => window.connectTurn.receipts)).toMatchObject({ directory: 0, ready: 1, done: 2 });
        expect(await client.evaluate(() => window.connectTurn.receipts)).toMatchObject({ query: 1, select: 1 });
        const listing = page.evaluate(() => window.connectTurn.serve());
        await client.reload();
        await expect(find).toBeEnabled({ timeout: 3000 });
        await expect(client.locator('#password')).toHaveValue('');

        // The signed list adds a slow member and an offline member. Await
        // both authenticated ready frames without sending a login query.
        await page.evaluate(() => window.connectTurn.includeWaitingMember());
        await expect(client.locator('#online-devices li')).toHaveCount(3, { timeout: 22_000 });
        await expect(summary).toHaveText('2 online', { timeout: 22_000 });
        await expect(live).toHaveText(['Online · Relay', 'Online · Relay']);
        await expect(client.locator('#online-devices li:not([data-status="online"]) span')).toHaveText('Not confirmed');
        expect(await page.evaluate(() => window.connectTurn.receipts.ready)).toBe(3);
        expect(await client.evaluate(() => window.connectTurn.receipts)).toMatchObject({ query: 0, select: 0 });
        const opened = await client.evaluate(() => window.connectTurn.opened);
        await find.click();
        const review = choices.getByRole('button', { name: 'Review available logins' });
        await expect(review).toBeVisible({ timeout: 19_000 });
        await expect(choices.locator('article button')).toHaveCount(0);
        expect(await client.evaluate(() => window.connectTurn.receipts)).toMatchObject({ query: 2, select: 0 });
        expect(await client.evaluate(() => window.connectTurn.opened)).toBe(opened);
        await review.click();
        await expect(request).toBeVisible();
        await expect(choices.locator('.warning, .review-note')).toHaveCount(0);
        await expect(choices.getByText('Review devices')).toHaveCount(0);
        expect(await client.evaluate(() => window.connectTurn.receipts.select)).toBe(0);
        await client.locator('#cancel-fill').click();
        await listing;
        await expect(approve).toBeHidden();
        await expect(client.locator('#password')).toHaveValue('');
        expect(await page.evaluate(() => window.connectTurn.reads)).toBe(1);

        // Changing the connection policy retires even an authenticated warm
        // relay. It must not send another query or ask for approval.
        const idle = page.evaluate(() => window.connectTurn.serve().catch(() => {}));
        await client.locator('#retry-online').click();
        await expect(live).toHaveText(['Online · Relay'], { timeout: 22_000 });
        const allow = client.locator('#allow-relay');
        if (!await allow.isVisible()) await client.locator('#connection summary').click();
        await client.locator('#direct-only').check();
        await expect(live).toHaveCount(0);
        await idle;
        expect(await client.evaluate(() => window.connectTurn.receipts)).toMatchObject({ query: 2, select: 0 });
        expect(await page.evaluate(() => window.connectTurn.reads)).toBe(1);
    } finally {
        await client.close();
        await turn.close();
    }
});
