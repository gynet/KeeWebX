import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DeviceNetwork } from '../../shared/mesh/src';
import { openSettings, openSyncPanel, simulateOffline } from './queue-editor';
import { configuredDevices } from './queue-target';
import { revisionFixture } from './revision-fixture';
import { activateVaultUtility, expandMembers } from './vault-utilities';

test.use({ serviceWorkers: 'block' });

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const tabs = ['Devices', 'Vaults', 'Settings'] as const;
const tab = (page: Page, name: typeof tabs[number]) => page.getByRole('tab', { name, exact: true });

async function seedLastSeen(other: Page) {
    const at = Date.UTC(2024, 0, 2, 3, 4);
    await other.evaluate(async timestamp => {
        const cache = await window.revisionTest.open('FilesCache');
        try {
            const key = ['device-sync-devices', 1];
            await cache.edit(store => {
                const read = store.get(key);
                read.onsuccess = () => {
                    const devices = read.result as { name: string; lastSeen?: number }[];
                    const studio = devices.find(device => device.name === 'Studio');
                    if (!studio) throw Error('Missing synthetic Studio device');
                    studio.lastSeen = timestamp;
                    store.put(devices, key);
                };
            });
        } finally { cache.db.close(); }
    }, at);
    return new Date(at).toISOString();
}

async function openMesh(page: Page) {
    const launch = button(page, 'Mesh');
    await expect(launch).toHaveCount(1);
    await launch.click();
    const overview = page.getByRole('main', { name: 'Mesh', exact: true });
    await expect(overview.getByRole('heading', { level: 1, name: 'Mesh' })).toBeFocused();
    await expect(overview.locator('.device-sync')).toBeVisible();
    await expect(overview.getByRole('tablist').getByRole('tab')).toHaveText([...tabs]);
    await expect(overview.getByRole('tab', { selected: true })).toHaveAccessibleName('Devices');
    await expect(page.getByRole('navigation', { name: 'Extension views' })).toHaveCount(0);
    expect(await overview.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    return overview;
}

async function checkSyncToggle(page: Page, checked: boolean) {
    // Count hidden copies too. Each tab must share one control above the tab bar.
    const label = page.locator('.device-sync__toggle');
    await expect(label).toHaveCount(1);
    const toggle = label.getByRole('checkbox', { name: 'Enable device sync', exact: true });
    await expect(toggle).toBeVisible();
    await expect(toggle).toBeChecked({ checked });
    const [control, bar] = await Promise.all([label.boundingBox(), page.getByRole('tablist').boundingBox()]);
    expect(control!.y + control!.height).toBeLessThanOrEqual(bar!.y);
}

async function checkEmptyVaults(page: Page) {
    await tab(page, 'Vaults').click();
    await expect(page.getByText('Open a vault to manage sharing.', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Vaults', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^(Add device|Paired devices|Vault details)/ })).toHaveCount(0);
}

test('the start screen opens all Mesh tabs even before sync or a vault is configured', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 740 });
    await simulateOffline(page);
    await page.goto('/next.html');
    const shortcut = page.locator('.start__utilities').getByRole('button', { name: 'Mesh', exact: true });
    await expect(button(page, 'Pair a device')).toBeVisible();
    await expect(shortcut).toBeVisible();
    await openMesh(page);
    await checkSyncToggle(page, false);
    await tab(page, 'Devices').focus();
    for (const [key, target] of [
        ['ArrowRight', 'Vaults'], ['ArrowLeft', 'Devices'], ['End', 'Settings'], ['Home', 'Devices']
    ] as const) {
        await page.keyboard.press(key);
        await expect(tab(page, target)).toBeFocused();
        await expect(page.getByRole('tab', { selected: true })).toHaveAccessibleName(target);
        await expect(page.getByRole('tabpanel')).toHaveAccessibleName(target);
        await checkSyncToggle(page, false);
    }
    await checkEmptyVaults(page);
    const toggle = page.getByRole('checkbox', { name: 'Enable device sync', exact: true });
    await toggle.check();
    await expect(tab(page, 'Vaults')).toHaveAttribute('aria-selected', 'true');
    await checkSyncToggle(page, true);
    await tab(page, 'Settings').click();
    await checkSyncToggle(page, true);
    await tab(page, 'Devices').click();
    await checkSyncToggle(page, true);
    await button(page, 'Back').click();
    await expect(shortcut).toBeFocused();
    await page.reload();
    await button(page, 'Pair a device').click();
    await expect(toggle).toBeChecked();
    await toggle.uncheck();
    await button(page, 'Back to vault').click();
    await expect(shortcut).toBeVisible();
    await expect(button(page, 'Pair a device')).toBeVisible();
});

async function openWithHeadless(page: Page, role: 'owner' | 'legacy') {
    await page.setViewportSize({ width: 320, height: 568 });
    await simulateOffline(page);
    await page.goto('/next.html');
    await button(page, 'Pair a device').click();
    await page.getByRole('checkbox', { name: 'Enable device sync', exact: true }).check();
    if (role === 'owner') {
        await button(page, 'Create network').click();
        await expect(button(page, 'Dissolve network')).toBeVisible();
    }
    await button(page, 'Back to vault').click();

    // Install just a synthetic device, without creating or unlocking a vault.
    const other = await page.context().newPage();
    await revisionFixture('storage', new URL(page.url()).origin)(other);
    await other.evaluate(async role => {
        const { open, nonce, signer } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const key = ['device-sync-membership', 1];
            const [network] = await cache.values(IDBKeyRange.only(key)) as (DeviceNetwork | undefined)[];
            if ((role === 'owner' && network?.role !== 'owner') || (role === 'legacy' && network)) {
                throw Error('Unexpected network in fixture');
            }
            const peer = { key: (await signer()).publicKey, secret: nonce(), name: 'Headless', kind: 'headless' };
            await cache.edit(store => {
                const device = network ? { ...peer, ownerKey: network.ownerKey, networkId: network.networkId,
                    roster: true, admission: nonce() } : peer;
                store.add([device], ['device-sync-devices', 1]);
                if (network) store.put({ ...network, revision: network.revision + 1 }, key);
            });
        } finally { cache.db.close(); }
    }, role);
    await other.close();
    await page.reload();
    const overview = await openMesh(page);
    const members = overview.getByRole('region', { name: 'Paired devices', exact: true });
    await expect(members.getByRole('button', { name: /^Paired devices/ })).toHaveAttribute('aria-expanded', 'true');
    await expect(members).toContainText('0 of 1 online');
    await expect(members.getByText('Headless', { exact: true })).toBeVisible();
    await expect(members.getByRole('combobox')).toHaveCount(0);
    await expect(overview.getByRole('region', { name: 'Vaults', exact: true })).toHaveCount(0);
    return members;
}

async function checkHeadlessSettings(page: Page, exit: 'Dissolve network' | 'Leave network') {
    await tab(page, 'Settings').click();
    await expect(page.getByRole('checkbox', { name: 'Enable device sync', exact: true })).toBeChecked();
    await expect(button(page, 'Rename this device')).toBeVisible();
    await expect(button(page, exit)).toBeVisible();
    await expect(page.getByText('Headless', { exact: true })).toBeHidden();
    await expect(page.getByRole('button', { name: /^(Add device|Invite device|Add Headless)/ })).toHaveCount(0);
    const settings = page.getByRole('tabpanel', { name: 'Settings', exact: true });
    await expect(settings.getByText('Paired devices', { exact: true })).toHaveCount(0);
    await tab(page, 'Devices').click();
    await expect(tab(page, 'Devices')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('Headless', { exact: true })).toBeVisible();
}

test('a phone owner can add devices alongside Headless without opening a vault', async ({ page }) => {
    const members = await openWithHeadless(page, 'owner');
    const add = button(page, 'Add device');
    const invite = page.getByRole('button', { name: /^Invite device/ });
    const headless = page.getByRole('button', { name: /^Add Headless/ });
    await expect(page.getByText('Network owner', { exact: true })).toBeVisible();
    await expect(page.locator('.device-sync__role').getByText('This device', { exact: true })).toBeVisible();
    await expect(add.or(members).first()).toHaveAccessibleName('Add device');
    await expect(add).toBeInViewport({ ratio: 1 });
    await expect(add).toHaveAttribute('aria-expanded', 'false');
    await add.click();
    await expect(invite).toBeVisible();
    await expect(headless).toBeVisible();
    await checkEmptyVaults(page);
    await checkHeadlessSettings(page, 'Dissolve network');
    await expect(add).toHaveAttribute('aria-expanded', 'true');
    await expect(invite).toBeVisible();
    await expect(headless).toBeVisible();
    await add.click();
    await expect(add).toHaveAttribute('aria-expanded', 'false');
    await expect(invite.or(headless)).toHaveCount(0);

    // A foreground refresh can lose access to membership while the last good
    // roster is still on screen. Restore reads on the manual retry click.
    await page.evaluate(() => {
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) {
            if (Array.isArray(key) && key[0] === 'device-sync-membership') {
                throw new DOMException('Read unavailable', 'UnknownError');
            }
            return get.call(this, key);
        };
        window.addEventListener('click', () => { IDBObjectStore.prototype.get = get; }, { capture: true, once: true });
        window.dispatchEvent(new Event('pageshow'));
    });
    const retry = page.getByRole('alert').getByRole('button', { name: 'Try again', exact: true });
    await expect(retry).toBeVisible();
    await expect(members.getByText('Headless', { exact: true })).toBeVisible();
    await expect(add).toHaveCount(0);
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(members.getByText('Headless', { exact: true })).toBeVisible();
    await expect(add).toBeVisible();
});

test('a phone with a legacy Headless pairing explains why it cannot invite devices', async ({ page }) => {
    await openWithHeadless(page, 'legacy');
    await expect(page.getByText('Paired without a network owner', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^(Add device|Invite device|Add Headless)/ })).toHaveCount(0);
    await checkHeadlessSettings(page, 'Leave network');
});

test('the phone sidebar keeps Extensions accessible and distinguishes package versions from the host', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await simulateOffline(page);
    await page.goto('/next.html');
    await page.locator('#open-demo').click();
    await button(page, 'Browse vault').click();
    const sidebar = page.getByRole('navigation', { name: 'Vault', exact: true });
    const extensions = sidebar.getByRole('button', { name: 'Extensions', exact: true });
    await expect(extensions).toBeInViewport({ ratio: 1 });
    await extensions.click();
    const list = page.getByRole('region', { name: 'Built-in extensions', exact: true });
    const versions = new Map([
        ['WebDAV', 'webdav'], ['Linked local file', 'linked-local-file'], ['Mesh', 'keewebx-mesh'],
        ['KeeWebX Connect', 'connect'], ['Themes', 'themes']
    ].map(([name, folder]) => {
        const manifest = resolve(__dirname, '../../extensions', folder, 'package.json');
        return [name, 'v' + JSON.parse(readFileSync(manifest, 'utf8')).version] as const;
    }));
    for (const [name, version] of versions) {
        const row = list.getByRole('button', { name, exact: true });
        await expect(row.locator('.kx-action-row__meta')).toHaveText(version);
        await expect(row).toHaveAccessibleDescription(new RegExp('^' + version.replaceAll('.', '\\.') + ' '));
    }
    expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await list.getByRole('button', { name: 'Mesh', exact: true }).click();
    const detail = page.locator('.extensions__detail-heading');
    await expect(detail).toContainText(versions.get('Mesh') + ' · Bundled with KeeWebX ');
});

test('the phone toolbar promotes Mesh and keeps Settings in More only while sync is enabled', async ({ page, hasTouch }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await simulateOffline(page);
    const { enabled } = await openSettings(page);
    await enabled.check();
    await button(page, 'Back to vault').click();
    const toolbar = page.getByRole('group', { name: 'Vault tools', exact: true });
    const mesh = toolbar.getByRole('button', { name: 'Mesh', exact: true });
    const more = toolbar.getByRole('button', { name: 'More', exact: true });
    const menu = toolbar.getByRole('group', { name: 'More', exact: true });
    await expect(mesh).toBeInViewport({ ratio: 1 });
    await expect(button(page, 'Settings')).toHaveCount(0);
    await expect(page.locator('#open-mesh')).toHaveCount(1);
    await expect(page.locator('#open-settings')).toHaveCount(1);
    await more.click();
    await expect(menu.getByRole('button', { name: 'Settings', exact: true })).toBeInViewport({ ratio: 1 });
    await button(page, 'Hide toolbar').click();
    await expect(toolbar).toHaveCount(0);
    await activateVaultUtility(page, 'Mesh', { touch: hasTouch });
    await expect(page.getByRole('heading', { level: 1, name: 'Mesh', exact: true })).toBeFocused();
    await button(page, 'Back to vault').click();
    await expect(mesh).toBeFocused();

    await activateVaultUtility(page, 'Settings', { touch: hasTouch });
    await expect(page.getByRole('tab', { name: 'Appearance', exact: true })).toBeVisible();
    await button(page, 'Back to vault').click();
    await expect(more).toBeFocused();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await openSyncPanel(page);
    await enabled.uncheck();
    await button(page, 'Back to vault').click();
    await expect(mesh).toHaveCount(0);
    await expect(toolbar.getByRole('button', { name: 'Settings', exact: true })).toBeInViewport({ ratio: 1 });
    await expect(toolbar.getByRole('button', { name: 'Database actions', exact: true })).toBeVisible();
    await expect(page.locator('#open-settings')).toHaveCount(1);
});

for (const width of [320, 1280]) {
    test(`Mesh opens directly from the vault and keeps members visible after locking at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 844 });
        await simulateOffline(page);
        const { db, enabled } = await openSettings(page);
        const { other } = await configuredDevices(page, db.getDefaultGroup().uuid.id);
        const lastSeen = await seedLastSeen(other);
        await other.close();
        await enabled.check();
        await button(page, 'Back to vault').click();
        const overview = await openMesh(page);
        const members = overview.getByRole('region', { name: 'Paired devices' });
        const vaults = overview.getByRole('region', { name: 'Vaults', exact: true });
        await expect(members.getByText('Studio', { exact: true })).toBeVisible();
        await expect(members).toContainText('0 of 2 online');
        const time = members.locator('time');
        await expect(time).toHaveCount(1);
        await expect(time).toHaveAttribute('datetime', lastSeen);
        await expect(time).toContainText('Last seen ·');
        expect(await time.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
        await expect(vaults).toHaveCount(0);
        await checkSyncToggle(page, true);
        const options = button(page, 'Device options for Studio');
        await expect(options).toHaveAttribute('aria-expanded', 'false');
        await options.click();
        await expect(options).toHaveAttribute('aria-expanded', 'true');
        await button(page, 'Rename Studio').click();
        const editor = members.getByLabel('Device name', { exact: true });
        await editor.fill('Discarded alias');
        await members.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(editor).toHaveCount(0);
        await expect(members.getByText('Studio', { exact: true })).toBeVisible();
        const tabletOptions = button(page, 'Device options for Tablet');
        await tabletOptions.click();
        await expect(options).toHaveAttribute('aria-expanded', 'false');
        await expect(button(page, 'Rename Studio')).toHaveCount(0);
        await expect(button(page, 'Rename Tablet')).toBeVisible();
        await tabletOptions.click();
        await expect(tabletOptions).toHaveAttribute('aria-expanded', 'false');
        await tab(page, 'Vaults').click();
        await checkSyncToggle(page, true);
        await expect(members).toHaveCount(0);
        const tasks = vaults.getByRole('region', { name: 'Tasks', exact: true });
        await expect(tasks).toBeVisible();
        const details = tasks.getByRole('button', { name: 'Vault details', exact: true });
        await expect(details).toHaveAttribute('aria-expanded', 'false');
        await details.click();
        await expect(details).toHaveAttribute('aria-expanded', 'true');
        await tab(page, 'Settings').click();
        await checkSyncToggle(page, true);
        await expect(vaults).toHaveCount(0);
        await expect(overview.getByRole('button', { name: /^Paired devices/ })).toHaveCount(0);
        await button(page, 'Back to vault').click();
        await expect(button(page, 'Mesh')).toBeFocused();

        // The original extension manager still owns its settings and back button.
        await expect(await openSyncPanel(page)).toBeChecked();
        await expect(page.locator('#extensions-title')).toHaveText('Extensions');
        const heading = page.getByRole('button', { name: /^Paired devices/ });
        await expect(heading).toHaveAttribute('aria-expanded', 'false');
        await expandMembers(page);
        const roster = page.getByRole('region', { name: 'Paired devices' });
        await expect(roster.getByText('Headless node', { exact: true })).toHaveCount(2);
        await expect(roster.getByRole('combobox')).toHaveCount(0);
        await button(page, 'Back to vault').click();
        await activateVaultUtility(page, 'Lock');
        const unlock = page.locator('#password');
        await unlock.fill('unfinished draft');
        await openMesh(page);
        await expect(unlock).toHaveCount(0);
        await expect(members.getByText('Studio', { exact: true })).toBeVisible();
        await expect(members.getByText('Tablet', { exact: true })).toBeVisible();
        await expect(time).toHaveAttribute('datetime', lastSeen);
        await checkEmptyVaults(page);
        await expect(overview.getByText('Tasks', { exact: true })).toHaveCount(0);
        await tab(page, 'Devices').click();
        await expect(members.getByText('Studio', { exact: true })).toBeVisible();
        await button(page, 'Back').click();
        await expect(unlock).toBeVisible();
        await expect(unlock).toHaveValue('');
    });
}
