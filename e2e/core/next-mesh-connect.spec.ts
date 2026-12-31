import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import * as kdbx from '../../core/db/lib';
import { argon2 } from '../../core/db/test/test-support/argon2';
import { relay } from './loopback-relay';
import { activateVaultUtility, expandVaultDetails, selectMeshTab } from './vault-utilities';

test.use({ serviceWorkers: 'block' });

const beta = 'https://beta.keewebx.app';
const demo = beta + '/connect/demo.html';
test.skip(process.env.KEEWEBX_CONNECT_MESH_BETA !== '1', 'Build and test with KEEWEBX_CONNECT_MESH_BETA=1.');

async function localApp(page: Page, baseURL: string) {
    // Keep the real Beta origin check. Serve only the local bundle and simulate discovery.
    const local = new URL(baseURL);
    expect(['localhost', '127.0.0.1']).toContain(local.hostname);
    const discovery = relay();
    await discovery.install(page.context());
    await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== beta || route.request().method() !== 'GET') return route.abort();
        const response = await page.request.get(local.origin + url.pathname, { maxRedirects: 0 });
        await route.fulfill({ response });
    });
    await page.goto(beta + '/next.html');
    return discovery;
}

async function useLoopback(page: Page) {
    await selectMeshTab(page, 'Settings');
    await page.getByText('Advanced settings', { exact: true }).click();
    await page.getByLabel('Device discovery relays (wss://)').fill('wss://relay.example.test');
    await page.getByLabel('STUN servers (stun:)').fill('');
    await page.getByRole('button', { name: 'Save connection settings', exact: true }).click();
}

test('Beta Connect requires opt-in and offers a cancellable browser QR in Mesh Devices', async ({ page, baseURL }) => {
    await localApp(page, baseURL!);
    await page.locator('#open-demo').click();
    await expect(page.locator('.entry-row').first()).toBeVisible();
    await activateVaultUtility(page, 'Extensions');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const panel = page.getByRole('region', { name: 'KeeWebX Connect', exact: true });
    const autofill = panel.getByRole('checkbox', { name: 'Autofill via Mesh', exact: true });
    const sync = page.getByRole('checkbox', { name: 'Enable device sync', exact: true });
    const add = button('Add Connect browser');
    await button('KeeWebX Connect').click();
    await expect(autofill).toBeVisible();
    await expect(autofill).not.toBeChecked();
    await autofill.check();
    await expect(autofill).toBeChecked();

    await button('Open Mesh settings').click();
    await expect(sync).not.toBeChecked();
    await useLoopback(page);
    await sync.check();
    await selectMeshTab(page, 'Devices');
    await expect(add).toHaveCount(0);
    await button('Create network').click();
    await add.click();
    await expect(button('Scan browser QR')).toBeVisible();
    await button('Show QR code').click();
    const qr = page.getByRole('img', { name: 'Invitation', exact: true });
    await expect(qr).toBeVisible();
    await expect.poll(() => qr.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    await expect(sync).toBeDisabled();
    await button('Cancel pairing').click();
    await expect(qr).toHaveCount(0);
    await expect(add).toBeVisible();
    await expect(sync).toBeEnabled();
    await expect(sync).toBeChecked();

    await button('Back to extensions').click();
    await expect(autofill).toBeChecked();
    await autofill.uncheck();
    await button('Open Mesh settings').click();
    await expect(page.getByRole('button', { name: /^Invite device/ })).toBeVisible();
    await expect(add).toHaveCount(0);
});

async function openSyntheticVault(page: Page) {
    const password = 'synthetic-vault';
    kdbx.CryptoEngine.setArgon2Impl(argon2);
    const db = kdbx.Kdbx.create(new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)), 'Travel');
    for (const [url, account, value] of [
        [demo, 'demo-user', 'synthetic-fill'],
        [beta + '/app', 'different-page', 'never-fill']
    ]) {
        const entry = db.createEntry(db.getDefaultGroup());
        entry.fields.set('Title', account);
        entry.fields.set('URL', url);
        entry.fields.set('UserName', account);
        entry.fields.set('Password', kdbx.ProtectedValue.fromString(value));
    }
    await page.locator('#open-file-input').setInputFiles({
        name: 'Travel.kdbx', mimeType: 'application/octet-stream', buffer: Buffer.from(await db.save())
    });
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    await expect(page.locator('.entry-row').first()).toBeVisible();
    await expect(page.locator('#sync-state')).toHaveText(/Saved in browser|Up to date/);
}

test('a restricted browser needs an explicit vault grant and a fresh approval for every fill', async ({
    page, browser, baseURL
}) => {
    test.setTimeout(160000);
    const discovery = await localApp(page, baseURL!);
    const client = await browser.newContext({ serviceWorkers: 'block' });
    try {
        // Separate profile and storage. The fixture bundles only the client SDK and a synthetic form.
        await discovery.install(client);
        await client.route('**/*', route => route.request().url() !== demo ? route.abort() :
            route.fulfill({ contentType: 'text/html', body: '<textarea></textarea><button id="join">Join</button>' +
                '<code></code><button id="match" disabled>Match</button><button id="fill" disabled>Fill</button><output></output>' }));
        const tab = await client.newPage();
        await tab.goto(demo);
        await tab.addScriptTag({ content: execFileSync('bun', ['build', resolve(__dirname, 'mesh-connect-client.ts'),
            '--target=browser', '--format=iife', '--minify'], { encoding: 'utf8' }) });
        const result = tab.locator('output');
        const button = (name: string) => page.getByRole('button', { name, exact: true });
        await page.bringToFront();
        await openSyntheticVault(page);
        await activateVaultUtility(page, 'Extensions');
        await button('KeeWebX Connect').click();
        await page.getByLabel('Autofill via Mesh', { exact: true }).check();
        await button('Open Mesh settings').click();
        await useLoopback(page);
        await page.getByLabel('Enable device sync', { exact: true }).check();
        await selectMeshTab(page, 'Devices');
        await button('Create network').click();
        await button('Add Connect browser').click();
        await button('Show QR code').click();
        const pairing = page.locator('section').filter({ has: button('Cancel pairing') });
        await tab.locator('textarea').fill(await pairing.locator('textarea').inputValue());
        await tab.locator('#join').click();
        await expect(tab.locator('code')).not.toBeEmpty({ timeout: 30000 });
        await expect(pairing.locator('code')).toHaveText((await tab.locator('code').textContent())!);
        await tab.locator('#match').click();
        await page.bringToFront();
        await button('Approve browser').click();
        await expect(result).toHaveText('ready', { timeout: 30000 });
        await expect(page.getByText(/Browser connected\. Choose/)).toBeVisible();
        await button('Done').click();

        const vault = await expandVaultDetails(page, 'Travel');
        const grant = vault.getByRole('checkbox', { name: /^Allow Connect browser/ });
        const prompt = page.getByRole('dialog', { name: 'Allow one autofill?' });
        const request = async () => {
            await tab.locator('#fill').click();
            await page.bringToFront();
        };
        await expect(grant).toBeEnabled();
        await expect(grant).not.toBeChecked();
        await request();
        await expect(result).toHaveText('denied', { timeout: 30000 });
        await expect(prompt).toHaveCount(0);
        await grant.click();
        await expect(grant).toBeChecked();
        await request();
        await expect(prompt).toBeVisible({ timeout: 30000 });
        await expect(prompt).toContainText(demo);
        await expect(prompt).toContainText('demo-user');
        await expect(prompt).not.toContainText('synthetic-fill');
        await button('Allow once').click();
        await expect(result).toHaveText('filled');
        await request();
        await expect(prompt).toBeVisible({ timeout: 30000 });
        await prompt.getByRole('button', { name: 'Cancel' }).click();
        await expect(result).toHaveText('denied');
        await grant.click();
        await expect(grant).not.toBeChecked();
        await expect(grant).toBeEnabled();
        await request();
        await expect(result).toHaveText('denied', { timeout: 30000 });
        await expect(prompt).toHaveCount(0);
        expect([...discovery.addresses]).toEqual(['wss://relay.example.test/']);
    } finally { await client.close(); }
});
