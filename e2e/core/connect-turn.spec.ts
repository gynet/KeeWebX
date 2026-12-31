import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { relay } from './loopback-relay';
import { observeTestPaths, startLoopbackTurn } from './loopback-turn';

// KEEWEBX_CONNECT_TURN=1 bunx playwright test e2e/core/connect-turn.spec.ts --project=firefox
test.skip(process.env.KEEWEBX_CONNECT_TURN !== '1', 'Opt in with local coturn on PATH.');
test.use({ serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off',
    launchOptions: { firefoxUserPrefs: { 'media.peerconnection.ice.loopback': true } } });

test('Connect pairs, refreshes devices and fills one approved login when both ends require TURN', async ({ page, browser }) => {
    test.setTimeout(150_000);
    const bundle = execFileSync('bun', ['build', resolve(__dirname, 'connect-turn-client.ts'),
        '--target=browser', '--format=iife', '--minify'], { encoding: 'utf8' });
    const discovery = relay();
    const client = await browser.newPage({ serviceWorkers: 'block' });
    const turn = await startLoopbackTurn('tcp');
    async function prepare(tab: Page) {
        await discovery.install(tab.context());
        await observeTestPaths(tab.context(), true);
        const url = 'https://example.test/';
        await tab.route('**/*', route => route.request().url() === url ?
            route.fulfill({ contentType: 'text/html', body: '<title>Connect</title>' }) : route.abort());
        await tab.goto(url);
        await tab.addScriptTag({ content: bundle });
        await tab.evaluate(opts => {
            window.connectTurn = window.connectTurnFixture(opts.client, opts.grant);
        }, { client: tab === client, grant: turn.grant() });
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
        expect(await page.evaluate(() => window.connectTurn.receipts.done)).toBe(2);
        expect(await client.evaluate(() => window.connectTurn.receipts.ack)).toBe(2);
    } finally {
        await client.close();
        await turn.close();
    }
});
