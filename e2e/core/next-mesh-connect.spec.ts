import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import * as kdbx from '../../core/db/lib';
import { argon2 } from '../../core/db/test/test-support/argon2';
import { relay } from './loopback-relay';
import { activateVaultUtility, confirmMeshPair, expandVaultDetails, meshSetup, selectMeshTab, vaultSummary } from './vault-utilities';

test.use({ serviceWorkers: 'block' });

const beta = 'https://beta.keewebx.app';
const demo = beta + '/connect/demo.html';
const sitesLogin = 'https://login.example.test/sign-in';
test.skip(process.env.KEEWEBX_CONNECT_MESH_BETA !== '1', 'Build and test with KEEWEBX_CONNECT_MESH_BETA=1.');

async function localApp(page: Page, baseURL: string, discovery = relay()) {
    // Keep the real Beta origin check. Serve only the local bundle and simulate discovery.
    const local = new URL(baseURL);
    expect(['localhost', '127.0.0.1']).toContain(local.hostname);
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

test('Beta Connect uses one cancellable Mesh QR and rejects browsers without opt-in', async ({ page, browser, baseURL }) => {
    const discovery = await localApp(page, baseURL!);
    await page.locator('#open-demo').click();
    await expect(page.locator('.entry-row').first()).toBeVisible();
    await activateVaultUtility(page, 'Extensions');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const panel = page.getByRole('region', { name: 'KeeWebX Connect', exact: true });
    const autofill = panel.getByRole('checkbox', { name: 'Autofill via Mesh', exact: true });
    const sync = page.getByRole('checkbox', { name: 'Enable device sync', exact: true });
    const { setup, add, show, scan, picker, back } = meshSetup(page);
    const oldChoices = page.getByRole('button', {
        name: /^(Show Connect QR instead|Scan browser QR|Connect browser|Phone, tablet or computer)$/
    });
    await button('KeeWebX Connect').click();
    await expect(autofill).toBeVisible();
    await expect(autofill).not.toBeChecked();
    await expect(panel).toContainText('Enable Autofill via Mesh');
    await expect(panel.getByRole('region', { name: 'Connect devices' })).toHaveCount(0);
    await autofill.check();
    await expect(autofill).toBeChecked();

    await button('Open Mesh settings').click();
    await expect(sync).not.toBeChecked();
    await useLoopback(page);
    await sync.check();
    await selectMeshTab(page, 'Devices');
    await expect(add).toHaveCount(0);
    await button('Create network').click();
    await expect(oldChoices).toHaveCount(0);
    await add.click();
    await expect(scan).toBeEnabled();
    await expect(button('Open Connect settings')).toHaveCount(0);
    await expect(picker).toHaveCount(1);
    await expect(oldChoices).toHaveCount(0);
    await show.click();
    const qr = setup.getByRole('img', { name: 'Private invitation code' });
    await expect(qr).toBeVisible();
    await expect.poll(() => qr.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    await expect(oldChoices).toHaveCount(0);
    await expect(sync).toBeDisabled();
    await button('Cancel').click();
    await expect(qr).toHaveCount(0);
    await expect(show).toBeEnabled();
    await back.click();
    await expect(add).toBeVisible();
    await expect(sync).toBeEnabled();
    await expect(sync).toBeChecked();

    await button('Back to extensions').click();
    await expect(autofill).toBeChecked();
    await autofill.uncheck();
    await button('Open Mesh settings').click();
    await add.click();
    await expect(setup).toContainText('Autofill via Mesh is off.');
    await expect(button('Open Connect settings')).toBeVisible();
    await expect(setup.getByRole('alert')).toHaveCount(0);
    await show.click();
    await expect(qr).toBeVisible();
    await expect(oldChoices).toHaveCount(0);
    const client = await browser.newContext({ serviceWorkers: 'block' });
    try {
        const tab = await restrictedBrowser(client, discovery);
        await joinFromOwner(page, tab);
        await expect(setup.getByRole('alert')).toContainText('Autofill via Mesh is off.', { timeout: 30000 });
        await expect(setup.getByRole('alert')).toContainText('new QR code');
        await expect(setup.locator('.device-sync__code')).toHaveCount(0);
        await expect(button('Approve browser')).toHaveCount(0);
        await expect(page.locator('.mesh-browsers bdi, .device-sync__peer')).toHaveCount(0);
        await expect(tab.locator('#fill')).toBeDisabled();
        await expect(show).toBeEnabled();
        await button('Open Connect settings').click();
        await expect(autofill).toBeVisible();
        await expect(autofill).not.toBeChecked();
        await expect(panel.getByLabel('Allow browser extension connections')).toBeChecked();
    } finally { await client.close(); }
});

test('Beta Connect recovery from the Mesh shortcut preserves both opt-ins across repeat visits', async ({ page, baseURL }) => {
    await localApp(page, baseURL!);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const { setup, add } = meshSetup(page);
    const connections = page.getByLabel('Allow browser extension connections', { exact: true });
    const autofill = page.getByLabel('Autofill via Mesh', { exact: true });
    await page.locator('.start__utilities').getByRole('button', { name: 'Mesh', exact: true }).click();
    await useLoopback(page);
    await page.getByLabel('Enable device sync', { exact: true }).check();
    await selectMeshTab(page, 'Devices');
    await button('Create network').click();
    await add.click();
    await button('Open Connect settings').click();
    await expect(connections).toBeChecked();
    await expect(autofill).not.toBeChecked();

    await connections.uncheck();
    await button('Open Mesh settings').click();
    await add.click();
    await expect(setup).toContainText('Autofill via Mesh is off.');
    await expect(setup).toContainText('Allow browser extension connections');
    await button('Open Connect settings').click();
    await expect(connections).not.toBeChecked();
    await expect(autofill).toBeDisabled();
    await expect(page.getByText('Enable browser extension connections first.')).toBeVisible();
    await expect(autofill).not.toBeChecked();

    await connections.check();
    await autofill.check();
    await connections.uncheck();
    await button('Open Mesh settings').click();
    await add.click();
    await expect(setup).toContainText('Browser connections are off.');
    await expect(setup).not.toContainText('Autofill via Mesh is off.');
    await button('Open Connect settings').click();
    await expect(connections).not.toBeChecked();
    await expect(autofill).toBeDisabled();
    await expect(autofill).toBeChecked();
    await connections.check();
    await button('Open Mesh settings').click();
    await add.click();
    await expect(button('Show QR code')).toBeEnabled();
    await expect(button('Open Connect settings')).toHaveCount(0);

    const forwardedFill = page.getByText(/One-time fill via Headless/);
    await expect(forwardedFill).toHaveCount(0);
    const settings = await selectMeshTab(page, 'Settings');
    await settings.getByText('Advanced settings', { exact: true }).click();
    await expect(forwardedFill).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Check access', exact: true, includeHidden: true })).toHaveCount(0);
});

async function openSyntheticVault(page: Page, testUrl = demo, multiple = false) {
    const password = 'synthetic-vault';
    kdbx.CryptoEngine.setArgon2Impl(argon2);
    const db = kdbx.Kdbx.create(new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)), 'Travel');
    for (const [url, account, value] of [
        [testUrl, 'demo-user', 'synthetic-fill'],
        ...(multiple ? [[testUrl, 'second-user', 'second-synthetic-fill']] : []),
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

async function restrictedBrowser(client: BrowserContext, discovery: ReturnType<typeof relay>, lookup = false, url = demo) {
    // Separate profile and storage. The fixture bundles only the client SDK and a synthetic form.
    await discovery.install(client);
    await client.route('**/*', route => route.request().url() !== url ? route.abort() :
        route.fulfill({ contentType: 'text/html', body: '<textarea></textarea><button id="join">Join</button>' +
            '<button id="show">Show QR</button><img alt="Browser QR">' +
            '<code></code><button id="match" disabled>Match</button><button id="fill" disabled>Fill</button><output></output>' +
            (lookup ? '<div id="choices"></div><form method="post"><input id="username"><input id="password" type="password"></form>' : '') }));
    const tab = await client.newPage();
    await tab.goto(url);
    await tab.addScriptTag({ content: execFileSync('bun', ['build', resolve(__dirname, 'mesh-connect-client.ts'),
        '--target=browser', '--format=iife', '--minify'], { encoding: 'utf8' }) });
    return tab;
}

async function setupOwner(page: Page, testUrl = demo, multiple = false) {
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await openSyntheticVault(page, testUrl, multiple);
    await activateVaultUtility(page, 'Extensions');
    await button('KeeWebX Connect').click();
    await page.getByLabel('Autofill via Mesh', { exact: true }).check();
    await button('Open Mesh settings').click();
    await useLoopback(page);
    await page.getByLabel('Enable device sync', { exact: true }).check();
    await selectMeshTab(page, 'Devices');
    await button('Create network').click();
}

async function joinFromOwner(page: Page, tab: Page) {
    const invitation = meshSetup(page).setup.locator('textarea[readonly]');
    await tab.locator('textarea').fill(await invitation.inputValue());
    await tab.locator('#join').click();
}

async function pairBrowser(page: Page, tab: Page, issuer: 'owner' | 'browser' = 'owner') {
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const result = tab.locator('output');
    const { setup, add, show, confirm } = meshSetup(page);
    await add.click();
    if (issuer === 'browser') {
        await tab.locator('#show').click();
        const src = await tab.locator('img[src]').getAttribute('src');
        await page.bringToFront();
        // Supply camera frames only. The scan gesture, decoder and role detection are real.
        const track = await page.evaluateHandle(async url => {
            const qr = new Image();
            qr.src = url!;
            await qr.decode();
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = qr.naturalWidth;
            const stream = canvas.captureStream(10);
            const [track] = stream.getVideoTracks();
            const frame = () => {
                if (track.readyState === 'ended') return;
                canvas.getContext('2d')!.drawImage(qr, 0, 0);
                setTimeout(frame, 100);
            };
            frame();
            Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => stream });
            return track;
        }, src);
        await button('Scan QR code').click();
        await expect.poll(() => track.evaluate(t => t.readyState), { timeout: 15000 }).toBe('ended');
    } else {
        await show.click();
        await joinFromOwner(page, tab);
    }
    await expect(setup.getByText('Connect browser', { exact: true })).toBeVisible({ timeout: 30000 });
    await expect(setup).toContainText('Autofill requests only.');
    if (tab.url() === sitesLogin) await expect(setup).toContainText('HTTPS sites');
    await expect(confirm).toHaveCount(0);
    const approve = setup.getByRole('button', { name: 'Approve browser', exact: true });
    await expect(approve).toBeEnabled();
    await expect(tab.locator('code')).not.toBeEmpty({ timeout: 30000 });
    const code = await setup.locator('.device-sync__code').innerText();
    expect(/^[A-F0-9]{5} [A-F0-9]{5}$/.test(code) &&
        code.replace(' ', '') === await tab.locator('code').innerText(), 'Matching comparison codes').toBe(true);
    const before = await page.locator('.device-sync__peer').count();
    await tab.locator('#match').click();
    await expect(tab.locator('#fill')).toBeDisabled();
    await page.bringToFront();
    await expect(approve).toBeEnabled();
    await expect(page.locator('.mesh-browsers bdi')).toHaveCount(0);
    await expect(page.locator('.device-sync__peer')).toHaveCount(before);
    await approve.click();
    await expect(result).toHaveText('ready', { timeout: 30000 });
    await expect(page.getByText(/Browser connected\. Choose/)).toBeVisible();
    await expect(button('Manage autofill access')).toBeVisible();
    await button(issuer === 'browser' ? 'Manage autofill access' : 'Done').click();
    await expect(page.locator('.device-sync__peer')).toHaveCount(before);
}

async function expectBrowserInDirectory(page: Page, regularPeers: number) {
    const members = page.getByRole('region', { name: 'Mesh members', exact: true });
    const browsers = members.locator('.mesh-browsers');
    await expect(browsers.locator('strong bdi')).toBeVisible({ timeout: 30000 });
    await expect(members).toHaveCount(1);
    await expect(page.getByRole('region', { name: 'Connect browsers', exact: true })).toHaveCount(0);
    await expect(page.getByText('No other devices in this browser profile.', { exact: true })).toHaveCount(0);
    await expect(members.locator('.device-sync__peer')).toHaveCount(regularPeers);
    await expect(members.locator('.device-sync__peer').filter({ hasText: 'Autofill only' })).toHaveCount(0);
    await expect(browsers.getByText('Autofill only', { exact: true })).toBeVisible();
    await expect(browsers.getByText('Paired', { exact: true })).toBeVisible();
    return browsers;
}

test('Add device lists a browser as an autofill-only Mesh member without sync access', async ({
    page, browser, baseURL
}) => {
    test.setTimeout(100000);
    const discovery = await localApp(page, baseURL!);
    const client = await browser.newContext({ serviceWorkers: 'block' });
    try {
        const tab = await restrictedBrowser(client, discovery);
        await page.bringToFront();
        await setupOwner(page, beta);
        await pairBrowser(page, tab, 'browser');
        await expect(tab.locator('option')).toHaveText(['Owner']);
        const browsers = await expectBrowserInDirectory(page, 0);
        await expect(browsers.getByText(demo, { exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Send device list' })).toHaveCount(0);
        const access = browsers.getByRole('checkbox', { name: /^Allow Connect browser .* from Travel$/ });
        await expect(access).toBeEnabled();
        await expect(access).not.toBeChecked();
        await expect(browsers).toContainText('Travel · Not authorized');
        await access.press('Space');
        await expect(access).toBeChecked();
        await expect(browsers).toContainText('Travel · Authorized');
        const vault = (await selectMeshTab(page, 'Vaults')).getByRole('region', { name: 'Travel', exact: true });
        const details = vault.getByRole('button', { name: 'Vault settings' });
        await expect(details).toHaveAttribute('aria-expanded', 'true');
        await details.click();
        const grant = vault.getByRole('checkbox', { name: /^Allow Connect browser/ });
        await expect(grant).toBeHidden();
        await expect(vault).toContainText('Autofill · Authorized');
        await details.click();
        await expect(grant).toBeVisible();
        await expect(grant).toBeChecked();
        await expect(vault.getByRole('group', { name: 'Allow Autofill' })).toBeVisible();
        await tab.locator('#refresh').click();
        await expect(tab.locator('output')).toHaveText('refreshed', { timeout: 30000 });
        await tab.locator('#fill').click();
        await page.bringToFront();
        await expect(tab.locator('output')).toHaveText('denied', { timeout: 30000 });
        const missing = page.locator('[data-connect-autofill-status="missing"]');
        await expect(missing).toContainText(demo);
        await expect(missing).toContainText('exact URL');
        await missing.getByRole('button', { name: 'Dismiss' }).click();
        await grant.click();
        await expect(grant).not.toBeChecked();
        await selectMeshTab(page, 'Devices');
        await expect(access).toBeEnabled();
        await expect(access).not.toBeChecked();
    } finally { await client.close(); }
});

test('Connect and Mesh show the same browser, role and per-vault authorization', async ({
    page, browser, baseURL, hasTouch
}, testInfo) => {
    test.setTimeout(100000);
    const discovery = await localApp(page, baseURL!);
    const client = await browser.newContext({ serviceWorkers: 'block' });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const capture = async (name: string) => testInfo.attach(name, {
        body: await page.screenshot(), contentType: 'image/png'
    });
    try {
        const tab = await restrictedBrowser(client, discovery);
        await page.bringToFront();
        await setupOwner(page);
        await pairBrowser(page, tab);
        const rows = await expectBrowserInDirectory(page, 0);
        const name = await rows.locator('bdi').first().innerText();
        await expect(rows).toContainText('Travel · Not authorized');
        await button('Back to extensions').click();
        const devices = page.getByRole('region', { name: 'Connect devices' });
        await expect(devices).toContainText(name);
        await expect(devices).toContainText('Travel · Not authorized');
        await expect(devices.getByText('Autofill only', { exact: true })).toBeVisible();
        await expect(devices.getByText('Paired', { exact: true })).toBeVisible();
        await expect(devices.getByText(/online|Send device list|Headless|Remove/)).toHaveCount(0);
        const manage = devices.getByRole('button', { name: 'Manage autofill access' });
        if (hasTouch) await manage.tap();
        else await manage.press('Enter');
        const grant = devices.getByRole('checkbox', { name: /^Allow Connect browser .* from Travel$/ });
        await expect(grant).toBeEnabled();
        await expect(grant).not.toBeChecked();
        await expect(devices).toContainText('matching usernames, entry titles and vault names');
        await expect(devices).toContainText('Each fill requires approval.');
        await expect(devices.locator('.autofill-permissions')).toBeVisible();
        if (hasTouch) await grant.tap();
        else {
            await manage.focus();
            await page.keyboard.press('Tab');
            await expect(grant).toBeFocused();
            await page.keyboard.press('Space');
        }
        await expect(grant).toBeChecked();
        await expect(devices).toContainText('Travel · Authorized');
        expect(await devices.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
        await devices.evaluate(node => node.scrollIntoView({ block: 'center' }));
        await capture('connect-devices');
        await button('Open Mesh settings').click();
        await selectMeshTab(page, 'Devices');
        await expect(rows).toContainText(name);
        await expect(rows).toContainText('Travel · Authorized');
        await rows.evaluate(node => node.scrollIntoView({ block: 'center' }));
        await capture('mesh-devices');
        const vault = await expandVaultDetails(page, 'Travel');
        const toggle = vault.getByRole('button', { name: 'Vault settings' });
        expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        if (hasTouch) await toggle.tap();
        else await toggle.press('Enter');
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await expect(vault).toContainText('Autofill · Authorized');
        await expect(vault.locator('.autofill-permissions')).toBeHidden();
        await vault.evaluate(node => node.scrollIntoView({ block: 'center' }));
        await capture('mesh-vaults-compact');
        if (hasTouch) await toggle.tap();
        else await toggle.press('Enter');
        const allow = vault.getByRole('group', { name: 'Allow Autofill' });
        const sharedGrant = allow.getByRole('checkbox', { name: /^Allow Connect browser/ });
        await expect(sharedGrant).toBeChecked();
        await vault.evaluate(node => node.scrollIntoView({ block: 'center' }));
        const help = allow.getByRole('button', { name: 'About autofill for Travel' });
        const tip = allow.getByRole('tooltip');
        await expect(tip).toBeHidden();
        await expect(allow).toHaveAccessibleDescription(/matching usernames.*Each fill requires approval/);
        await capture('mesh-vaults');
        if (hasTouch) await help.tap();
        else await help.hover();
        await expect(tip).toBeVisible();
        await expect(tip).toContainText('Each fill requires approval.');
        expect(await vault.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
        if (hasTouch) await help.tap();
        else await page.keyboard.press('Escape');
        await expect(tip).toBeHidden();
        await expect(sharedGrant).toBeChecked();
        if (hasTouch) await sharedGrant.tap();
        else await sharedGrant.press('Space');
        await expect(sharedGrant).toBeEnabled();
        await expect(sharedGrant).not.toBeChecked();
        await toggle.click();
        await expect(vault).toContainText('Autofill · Not authorized');
        await button('Back to extensions').click();
        await expect(devices).toContainText('Travel · Not authorized');
        await page.getByLabel('Autofill via Mesh', { exact: true }).uncheck();
        await expect(devices).toHaveCount(0);
    } finally { await client.close(); }
});

test('Sites pairing shows the scope during enrollment and the requested origin during approval', async ({
    page, browser, baseURL
}) => {
    test.setTimeout(120000);
    const discovery = await localApp(page, baseURL!);
    const client = await browser.newContext({ serviceWorkers: 'block' });
    try {
        const tab = await restrictedBrowser(client, discovery, true, sitesLogin);
        await page.bringToFront();
        await setupOwner(page, 'https://login.example.test/account');
        await pairBrowser(page, tab, 'browser');
        const browsers = await expectBrowserInDirectory(page, 0);
        await expect(browsers).toContainText('HTTPS sites');
        await expect(browsers).not.toContainText('urn:keewebx');
        const access = browsers.getByRole('checkbox', { name: /^Allow Connect browser .* from Travel$/ });
        await expect(access).not.toBeChecked();
        await access.press('Space');
        await expect(access).toBeChecked();
        const prompt = page.getByRole('dialog', { name: 'Allow one autofill?' });
        await tab.locator('#fill').click();
        const accounts = tab.locator('#choices button');
        await expect(accounts).toHaveCount(1, { timeout: 30000 });
        await expect(accounts).toContainText('demo-user');
        await expect(prompt).toHaveCount(0);
        await accounts.click();
        await page.bringToFront();
        await expect(prompt).toBeVisible({ timeout: 20000 });
        await expect(prompt.getByText(new URL(sitesLogin).origin, { exact: true })).toBeVisible();
        await expect(prompt).not.toContainText(/urn:keewebx|different-page|synthetic-fill/);
        await expect(tab.locator('#password')).toHaveValue('');
        await prompt.getByRole('button', { name: 'Allow once' }).click();
        await expect(tab.locator('output')).toHaveText('filled', { timeout: 15000 });
        await expect(tab.locator('#password')).toHaveValue('synthetic-fill');
        expect([...discovery.addresses]).toEqual(['wss://relay.example.test/']);
    } finally { await client.close(); }
});

test('a restricted browser needs an explicit vault grant and a fresh approval for every fill', async ({
    page, browser, baseURL
}) => {
    test.setTimeout(160000);
    const discovery = await localApp(page, baseURL!);
    const client = await browser.newContext({ serviceWorkers: 'block' });
    try {
        const tab = await restrictedBrowser(client, discovery);
        const result = tab.locator('output');
        const button = (name: string) => page.getByRole('button', { name, exact: true });
        await page.bringToFront();
        await setupOwner(page);
        await pairBrowser(page, tab);
        await expect(tab.locator('option')).toHaveText(['Owner']);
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
        const notice = page.locator('[data-connect-autofill-status="access"]');
        await expect(notice).toContainText('Manage autofill access');
        await grant.click();
        await expect(grant).toBeChecked();
        await expect(notice).toHaveCount(0);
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

async function shareWithMember(owner: Page, member: Page) {
    await member.getByRole('button', { name: 'Set up Mesh' }).click();
    await useLoopback(member);
    await member.getByLabel('Enable device sync', { exact: true }).check();
    await selectMeshTab(member, 'Devices');
    await meshSetup(member).join.click();
    await meshSetup(owner).invite();
    const image = await owner.getByRole('img', { name: 'Private invitation code' }).screenshot();
    await meshSetup(member).picker.setInputFiles({
        name: 'invite.png', mimeType: 'image/png', buffer: image
    });
    const codes = await Promise.all([owner, member].map(p => p.locator('.device-sync__code').innerText({ timeout: 30000 })));
    expect(codes[0] === codes[1] && !!codes[0]).toBe(true);
    await expect(owner.getByRole('button', { name: 'Approve browser' })).toHaveCount(0);
    await confirmMeshPair(owner, member);
    await expect(member.locator('.device-sync__peer').first()).toBeVisible({ timeout: 20000 });
    const vault = await selectMeshTab(owner, 'Vaults');
    await vault.getByRole('checkbox', { name: 'Share Travel with all members', exact: true }).click();
    await selectMeshTab(member, 'Vaults');
    await member.getByRole('button', { name: 'Open shared vault' }).click({ timeout: 30000 });
    await member.locator('#password').fill('synthetic-vault');
    await member.locator('#unlock').click();
    await expect(member.locator('.entry-row').first()).toBeVisible();
    await expect(vaultSummary(member)).toHaveAttribute('title', 'Mesh · 1 of 1 confirmed', { timeout: 30000 });
    await activateVaultUtility(member, 'Extensions');
    await member.getByRole('button', { name: 'KeeWebX Connect', exact: true }).click();
    await member.getByLabel('Autofill via Mesh', { exact: true }).check();
    await member.getByRole('button', { name: 'Open Mesh settings' }).click();
    await selectMeshTab(member, 'Devices');
    await selectMeshTab(owner, 'Devices');
}

async function grantAndCloseOwner(page: Page, member: Page) {
    const vault = await expandVaultDetails(page, 'Travel');
    const grant = vault.getByRole('checkbox', { name: /^Allow Connect browser/ });
    await expect(grant).toBeEnabled();
    await expect(grant).not.toBeChecked();
    // Wait for the member's post-commit invalidation marker before closing the owner.
    // A successful fill then verifies the actual grant, independent of the marker.
    const update = () => member.evaluate(() => localStorage.getItem('keewebx-mesh-autofill-changed'));
    const previous = await update();
    await page.bringToFront();
    await grant.click();
    await expect(grant).toBeChecked();
    await expect.poll(update, { timeout: 30000 }).not.toBe(previous);
    await page.close();
    await member.bringToFront();
}

test('an offline owner and no Headless still allow a member to approve only the selected login', async ({
    page, browser, baseURL
}) => {
    test.setTimeout(150000);
    const discovery = await localApp(page, baseURL!);
    const client = await browser.newContext({ serviceWorkers: 'block' });
    const peer = await browser.newContext({ serviceWorkers: 'block' });
    try {
        const member = await peer.newPage();
        await localApp(member, baseURL!, discovery);
        const tab = await restrictedBrowser(client, discovery, true);
        await page.bringToFront();
        await setupOwner(page, demo, true);
        await shareWithMember(page, member);
        await page.bringToFront();
        await pairBrowser(page, tab);
        await expect(tab.locator('option')).toHaveText(['Owner', 'Member']);
        await grantAndCloseOwner(page, member);

        const prompt = member.getByRole('dialog', { name: 'Allow one autofill?' });
        const output = tab.locator('output');
        const choices = tab.locator('#choices button');
        await tab.locator('#fill').click();
        // The only responding member has two distinct entries and no competing versions.
        await expect(choices).toHaveText(['demo-user · Travel · current · Member',
            'second-user · Travel · current · Member'], { timeout: 30000 });
        await expect(output).toHaveAttribute('data-queries', '1');
        expect(await output.getAttribute('data-requests')).toBeNull();
        await expect(prompt).toHaveCount(0);
        await expect(tab.locator('#username')).toHaveValue('');
        await expect(tab.locator('#password')).toHaveValue('');

        await choices.last().click();
        await member.bringToFront();
        await expect(prompt).toBeVisible({ timeout: 20000 });
        await expect(prompt).toContainText('second-user');
        await expect(prompt).not.toContainText('demo-user');
        await expect(choices).toHaveCount(0);
        await expect(tab.locator('#password')).toHaveValue('');
        await prompt.getByRole('button', { name: 'Allow once' }).click();
        await expect(output).toHaveText('filled', { timeout: 15000 });
        await expect(output).toHaveAttribute('data-requests', '1');
        await expect(prompt).toHaveCount(0);
        await expect(tab.locator('#username')).toHaveValue('second-user');
        await expect(tab.locator('#password')).toHaveValue('second-synthetic-fill');
        expect([...discovery.addresses]).toEqual(['wss://relay.example.test/']);
    } finally { await Promise.all([client.close(), peer.close()]); }
});

test('a shared member approves one restricted fill with the network owner offline', async ({
    page, browser, baseURL
}) => {
    test.setTimeout(180000);
    const discovery = await localApp(page, baseURL!);
    const client = await browser.newContext({ serviceWorkers: 'block' });
    const peer = await browser.newContext({ serviceWorkers: 'block' });
    try {
        const member = await peer.newPage();
        await localApp(member, baseURL!, discovery);
        const tab = await restrictedBrowser(client, discovery);
        await page.bringToFront();
        await setupOwner(page);
        await shareWithMember(page, member);
        await page.bringToFront();
        await pairBrowser(page, tab);
        await expect(tab.locator('option')).toHaveText(['Owner', 'Member']);
        await tab.locator('select').selectOption({ label: 'Member' });
        await expectBrowserInDirectory(page, 1);
        const browsers = await expectBrowserInDirectory(member, 1);
        const testUrl = browsers.getByText(demo, { exact: true });
        await expect(testUrl).toBeHidden();
        await browsers.getByRole('button', { name: 'Manage autofill access' }).click();
        await expect(testUrl).toBeVisible();
        await expect(browsers).toContainText('Only the original owner of Travel');
        await expect(browsers.locator('input[type=checkbox]')).toHaveCount(0);
        const copies = await selectMeshTab(member, 'Vaults');
        const readOnly = copies.getByRole('group', { name: 'Autofill access' });
        await expect(readOnly).toContainText('Only the original owner of Travel');
        await expect(readOnly.getByRole('checkbox')).toHaveCount(0);
        await selectMeshTab(member, 'Devices');
        const { setup, invite, back } = meshSetup(member);
        await invite();
        await expect(setup.getByRole('img', { name: 'Private invitation code' })).toBeVisible();
        await expect(setup.getByRole('button', { name: /Connect QR|Approve browser/ })).toHaveCount(0);
        await setup.getByRole('button', { name: 'Cancel', exact: true }).click();
        await back.click();
        await grantAndCloseOwner(page, member);
        const prompt = member.getByRole('dialog', { name: 'Allow one autofill?' });
        // Only the selected member can answer. A presence check must not ask to unlock or approve a fill.
        await tab.locator('#probe').click();
        await expect(tab.locator('output')).toHaveText('online', { timeout: 30000 });
        await expect(member.getByRole('tabpanel', { name: 'Devices', exact: true })).toBeVisible();
        await expect(member.locator('#unlock')).toBeHidden();
        await expect(member.locator('[data-connect-autofill-status]')).toHaveCount(0);
        await expect(prompt).toHaveCount(0);
        await tab.locator('#fill').click();
        await member.bringToFront();
        await expect(prompt).toBeVisible({ timeout: 30000 });
        await expect(prompt).toContainText('demo-user');
        await prompt.getByRole('button', { name: 'Allow once' }).click();
        await expect(tab.locator('output')).toHaveText('filled');
        expect([...discovery.addresses]).toEqual(['wss://relay.example.test/']);
    } finally { await Promise.all([client.close(), peer.close()]); }
});
