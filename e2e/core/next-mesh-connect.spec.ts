import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import * as kdbx from '../../core/db/lib';
import { argon2 } from '../../core/db/test/test-support/argon2';
import { relay } from './loopback-relay';
import { activateVaultUtility, expandVaultDetails, meshSetup, selectMeshTab, vaultSummary } from './vault-utilities';

test.use({ serviceWorkers: 'block' });

const beta = 'https://beta.keewebx.app';
const demo = beta + '/connect/demo.html';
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

test('Beta Connect requires opt-in and offers a cancellable browser QR in Mesh Devices', async ({ page, baseURL }) => {
    await localApp(page, baseURL!);
    await page.locator('#open-demo').click();
    await expect(page.locator('.entry-row').first()).toBeVisible();
    await activateVaultUtility(page, 'Extensions');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const panel = page.getByRole('region', { name: 'KeeWebX Connect', exact: true });
    const autofill = panel.getByRole('checkbox', { name: 'Autofill via Mesh', exact: true });
    const sync = page.getByRole('checkbox', { name: 'Enable device sync', exact: true });
    const { setup, add, connect, show, scan, picker } = meshSetup(page);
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
    await expect(connect).toHaveCount(0);
    await add.click();
    await expect(scan).toBeEnabled();
    await expect(picker).toHaveCount(1);
    await expect(connect.or(button('Scan browser QR'))).toHaveCount(0);
    await show.click();
    const memberQR = setup.getByRole('img', { name: 'Private invitation code' });
    await expect(memberQR).toBeVisible();
    await expect(connect).toBeEnabled();
    await connect.click();
    await expect(memberQR).toHaveCount(0);
    await expect(connect).toHaveCount(0);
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
    await add.click();
    await show.click();
    await expect(memberQR).toBeVisible();
    await expect(connect).toHaveCount(0);
    await button('Cancel').click();
    await expect(show).toBeEnabled();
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

async function restrictedBrowser(client: BrowserContext, discovery: ReturnType<typeof relay>) {
    // Separate profile and storage. The fixture bundles only the client SDK and a synthetic form.
    await discovery.install(client);
    await client.route('**/*', route => route.request().url() !== demo ? route.abort() :
        route.fulfill({ contentType: 'text/html', body: '<textarea></textarea><button id="join">Join</button>' +
            '<button id="show">Show QR</button><img alt="Browser QR">' +
            '<code></code><button id="match" disabled>Match</button><button id="fill" disabled>Fill</button><output></output>' }));
    const tab = await client.newPage();
    await tab.goto(demo);
    await tab.addScriptTag({ content: execFileSync('bun', ['build', resolve(__dirname, 'mesh-connect-client.ts'),
        '--target=browser', '--format=iife', '--minify'], { encoding: 'utf8' }) });
    return tab;
}

async function setupOwner(page: Page) {
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await openSyntheticVault(page);
    await activateVaultUtility(page, 'Extensions');
    await button('KeeWebX Connect').click();
    await page.getByLabel('Autofill via Mesh', { exact: true }).check();
    await button('Open Mesh settings').click();
    await useLoopback(page);
    await page.getByLabel('Enable device sync', { exact: true }).check();
    await selectMeshTab(page, 'Devices');
    await button('Create network').click();
}

async function pairBrowser(page: Page, tab: Page, issuer: 'owner' | 'browser' = 'owner') {
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const result = tab.locator('output');
    const pairing = page.locator('section').filter({ has: button('Cancel pairing') });
    const { setup, add, show, connect } = meshSetup(page);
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
        await expect(pairing).toContainText('Autofill requests only.', { timeout: 15000 });
        expect(await track.evaluate(t => t.readyState)).toBe('ended');
        await expect(connect.or(setup.locator('.device-sync__code'))).toHaveCount(0);
    } else {
        await show.click();
        await connect.click();
        await tab.locator('textarea').fill(await pairing.locator('textarea').inputValue());
        await tab.locator('#join').click();
    }
    await expect(tab.locator('code')).not.toBeEmpty({ timeout: 30000 });
    await expect(pairing.locator('code')).toHaveText((await tab.locator('code').textContent())!);
    await tab.locator('#match').click();
    await page.bringToFront();
    await button('Approve browser').click();
    await expect(result).toHaveText('ready', { timeout: 30000 });
    await expect(page.getByText(/Browser connected\. Choose/)).toBeVisible();
    await button('Done').click();
}

test('Add device recognizes a browser QR and keeps it out of regular Mesh membership', async ({
    page, browser, baseURL
}) => {
    test.setTimeout(100000);
    const discovery = await localApp(page, baseURL!);
    const client = await browser.newContext({ serviceWorkers: 'block' });
    try {
        const tab = await restrictedBrowser(client, discovery);
        await page.bringToFront();
        await setupOwner(page);
        await pairBrowser(page, tab, 'browser');
        await expect(tab.locator('option')).toHaveText(['Owner']);
        await expect(page.locator('.mesh-browsers bdi')).toBeVisible();
        await expect(page.locator('.device-sync__peer')).toHaveCount(0);
        const vault = await expandVaultDetails(page, 'Travel');
        await expect(vault.getByRole('checkbox', { name: /^Allow Connect browser/ })).not.toBeChecked();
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

async function shareWithMember(owner: Page, member: Page) {
    await member.getByRole('button', { name: 'Set up Mesh' }).click();
    await useLoopback(member);
    await member.getByLabel('Enable device sync', { exact: true }).check();
    await selectMeshTab(member, 'Devices');
    await meshSetup(member).join.click();
    await meshSetup(owner).invite();
    await expect(meshSetup(owner).connect).toBeEnabled();
    const image = await owner.getByRole('img', { name: 'Private invitation code' }).screenshot();
    await meshSetup(member).picker.setInputFiles({
        name: 'invite.png', mimeType: 'image/png', buffer: image
    });
    const codes = await Promise.all([owner, member].map(p => p.locator('.device-sync__code').innerText({ timeout: 30000 })));
    expect(codes[0] === codes[1] && !!codes[0]).toBe(true);
    await expect(meshSetup(owner).connect).toHaveCount(0);
    await owner.getByRole('button', { name: 'Codes match. Connect' }).click();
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
        await expect(member.locator('.mesh-browsers bdi')).toBeVisible({ timeout: 30000 });
        const { setup, invite, connect, back } = meshSetup(member);
        await invite();
        await expect(setup.getByRole('img', { name: 'Private invitation code' })).toBeVisible();
        await expect(connect).toHaveCount(0);
        await setup.getByRole('button', { name: 'Cancel', exact: true }).click();
        await back.click();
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
        await tab.locator('#fill').click();
        await member.bringToFront();
        const prompt = member.getByRole('dialog', { name: 'Allow one autofill?' });
        await expect(prompt).toBeVisible({ timeout: 30000 });
        await expect(prompt).toContainText('demo-user');
        await prompt.getByRole('button', { name: 'Allow once' }).click();
        await expect(tab.locator('output')).toHaveText('filled');
        expect([...discovery.addresses]).toEqual(['wss://relay.example.test/']);
    } finally { await Promise.all([client.close(), peer.close()]); }
});
