import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DeviceNetwork } from '../../shared/mesh/src';
import { openSettings, openSyncPanel, simulateOffline } from './queue-editor';
import { configuredDevices } from './queue-target';
import { revisionFixture } from './revision-fixture';
import { activateVaultUtility, backFromSyncPanel, openMeshFromExtensions } from './vault-utilities';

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

async function expectMeshHome(page: Page) {
    const overview = page.getByRole('main', { name: 'Mesh', exact: true });
    await expect(overview.getByRole('heading', { level: 1, name: 'Mesh' })).toBeFocused();
    await expect(page.locator('.device-sync')).toHaveCount(1);
    await expect(overview.locator('.device-sync')).toBeVisible();
    await expect(overview.getByRole('tablist').getByRole('tab')).toHaveText([...tabs]);
    await expect(overview.getByRole('tab', { selected: true })).toHaveAccessibleName('Devices');
    await expect(overview.getByRole('tabpanel')).toHaveAccessibleName('Devices');
    await expect(page.getByRole('navigation', { name: 'Extension views' })).toHaveCount(0);
    expect(await overview.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    return overview;
}

async function openMesh(page: Page, entry = 'Mesh') {
    const launch = button(page, entry);
    await expect(launch).toHaveCount(1);
    await launch.click();
    return expectMeshHome(page);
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
    await openMesh(page, 'Pair a device');
    await checkSyncToggle(page, true);
    await toggle.uncheck();
    await button(page, 'Back').click();
    await expect(shortcut).toBeVisible();
    await expect(button(page, 'Pair a device')).toBeFocused();
});

async function openWithHeadless(page: Page, role: 'owner' | 'member' | 'legacy') {
    await page.setViewportSize({ width: 320, height: 568 });
    await simulateOffline(page);
    await page.goto('/next.html');
    await openMesh(page, 'Pair a device');
    await page.getByRole('checkbox', { name: 'Enable device sync', exact: true }).check();
    if (role === 'owner') {
        await button(page, 'Create network').click();
        await expect(page.getByRole('button', { name: /^Invite device/ })).toBeVisible();
        await expect(page.getByRole('button', { name: /^Add Headless/ })).toBeVisible();
        await tab(page, 'Settings').click();
        await expect(button(page, 'Dissolve network')).toBeVisible();
    }
    await button(page, 'Back').click();

    // Seed a synthetic directory without creating or unlocking a vault.
    const other = await page.context().newPage();
    await revisionFixture('storage', new URL(page.url()).origin)(other);
    await other.evaluate(async role => {
        const { open, nonce, signer } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const key = ['device-sync-membership', 1];
            const [network] = await cache.values(IDBKeyRange.only(key)) as (DeviceNetwork | undefined)[];
            if (role === 'owner' ? network?.role !== 'owner' : !!network) {
                throw Error('Unexpected network in fixture');
            }
            const peer = { key: (await signer()).publicKey, secret: nonce(), name: 'Headless', kind: 'headless' };
            const ownerKey = role === 'member' ? (await signer()).publicKey : undefined;
            await cache.edit(store => {
                if (ownerKey) {
                    const membership = { phase: 'joined', role: 'member', networkId: nonce(), ownerKey, revision: 1 } as const;
                    const common = { ownerKey, networkId: membership.networkId, roster: true };
                    store.put(membership, key);
                    store.add([
                        { ...peer, ...common, admission: nonce() },
                        { key: ownerKey, name: 'Laptop', secret: nonce(), ...common, admission: nonce() }
                    ], ['device-sync-devices', 1]);
                    return;
                }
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
    await expect(members).toContainText(role === 'member' ? '0 of 2 online' : '0 of 1 online');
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

test('an owner sees both invitation actions above paired devices without opening a vault', async ({ page }) => {
    const members = await openWithHeadless(page, 'owner');
    const invite = page.getByRole('button', { name: /^Invite device/ });
    const headless = page.getByRole('button', { name: /^Add Headless/ });
    await expect(page.getByText('Network owner', { exact: true })).toBeVisible();
    await expect(page.locator('.device-sync__role').getByText('This device', { exact: true })).toBeVisible();
    await expect(button(page, 'Add device')).toHaveCount(0);
    await expect(invite.or(members).first()).toHaveAccessibleName(/^Invite device/);
    await expect(invite).toBeInViewport({ ratio: 1 });
    await expect(headless).toBeInViewport({ ratio: 1 });
    await expect(invite).toBeEnabled();
    await expect(headless).toBeEnabled();
    await button(page, 'Back').click();
    await button(page, 'Extensions').click();
    await openMesh(page);
    await expect(invite).toBeInViewport({ ratio: 1 });
    await expect(headless).toBeInViewport({ ratio: 1 });
    await expect(members.getByText('Headless', { exact: true })).toBeVisible();
    const enabled = page.getByRole('checkbox', { name: 'Enable device sync', exact: true });
    await enabled.uncheck();
    await expect(invite.or(headless)).toHaveCount(0);
    await expect(page.getByText('Enable device sync to invite another device.', { exact: true })).toBeVisible();
    await expect(members.getByText('Headless', { exact: true })).toBeVisible();
    await enabled.check();
    await expect(invite).toBeVisible();
    await expect(headless).toBeVisible();
    await checkEmptyVaults(page);
    await checkHeadlessSettings(page, 'Dissolve network');
    await expect(invite).toBeVisible();
    await expect(headless).toBeVisible();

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
    await expect(invite.or(headless)).toHaveCount(0);
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(members.getByText('Headless', { exact: true })).toBeVisible();
    await expect(invite).toBeVisible();
    await expect(headless).toBeVisible();
});

test('a member sees who can invite devices instead of owner controls', async ({ page }) => {
    const members = await openWithHeadless(page, 'member');
    await expect(page.locator('.device-sync__role').getByText('Laptop', { exact: true })).toBeVisible();
    await expect(page.getByText('Only the network owner can add devices.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^(Add device|Invite device|Add Headless)/ })).toHaveCount(0);
    await expect(members.getByText('Laptop', { exact: true })).toBeVisible();
    await checkHeadlessSettings(page, 'Leave network');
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
    const listing = list.getByRole('button', { name: 'Mesh', exact: true });
    await expect(listing.locator('strong')).toHaveText('Mesh · Private Device Network');
    await expect(listing).toContainText('Your vaults stay on your devices.');
    await expect(listing).not.toHaveAttribute('aria-pressed');
    await listing.click();
    const mesh = await expectMeshHome(page);
    await checkSyncToggle(page, false);
    await tab(page, 'Settings').click();
    const settings = mesh.getByRole('tabpanel', { name: 'Settings', exact: true });
    await expect(settings).toContainText(versions.get('Mesh') + ' · Bundled with KeeWebX ');
    const headless = settings.getByRole('complementary', { name: 'KeeWebX Headless' });
    await expect(headless).toBeVisible();
    const download = headless.getByRole('link', { name: 'Download Headless' });
    const guide = headless.getByRole('link', { name: 'Setup guide' });
    const release = (await download.getAttribute('href'))?.match(/^https:\/\/github\.com\/gynet\/KeeWebX\/releases\/tag\/(v[\w.-]+)$/);
    expect(release).toBeTruthy();
    await expect(guide).toHaveAttribute('href', 'https://github.com/gynet/KeeWebX/blob/' + release![1] + '/companions/headless/README.md');
    expect(await headless.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await button(page, 'Back to extensions').click();
    await expect(listing).toBeFocused();
    await expect(button(page, 'Installed')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.device-sync')).toHaveCount(0);
    await button(page, 'Back to vault').click();
    await expect(button(page, 'Browse vault')).toBeVisible();
});

test('Mesh returns through the installed list to the original Settings tab', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await simulateOffline(page);
    await page.goto('/next.html');
    await button(page, 'Settings').click();
    const saving = page.getByRole('tab', { name: 'Saving and content', exact: true });
    await saving.click();
    const shortcut = button(page, 'WebDAV settings');
    await shortcut.click();
    await button(page, 'Back to extensions').click();
    const listing = button(page, 'Mesh');
    await listing.click();
    await expectMeshHome(page);
    await button(page, 'Back to extensions').click();
    await expect(listing).toBeFocused();
    await button(page, 'Back to Settings').click();
    await expect(saving).toHaveAttribute('aria-selected', 'true');
    await expect(shortcut).toBeFocused();
});

test('the phone toolbar promotes Mesh and keeps Settings in More only while sync is enabled', async ({ page, hasTouch }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await simulateOffline(page);
    const { enabled } = await openSettings(page);
    await enabled.check();
    await backFromSyncPanel(page);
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
    await expectMeshHome(page);
    await button(page, 'Back to vault').click();
    await expect(mesh).toBeFocused();

    await activateVaultUtility(page, 'Settings', { touch: hasTouch });
    await expect(page.getByRole('tab', { name: 'Appearance', exact: true })).toBeVisible();
    await button(page, 'Back to vault').click();
    await expect(more).toBeFocused();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await openSyncPanel(page, 'Devices');
    await enabled.uncheck();
    await backFromSyncPanel(page);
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
        await backFromSyncPanel(page);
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

        // Opening from the directory must show the same devices and state as the toolbar.
        await openMeshFromExtensions(page);
        await expectMeshHome(page);
        await checkSyncToggle(page, true);
        const heading = page.getByRole('button', { name: /^Paired devices/ });
        await expect(heading).toHaveAttribute('aria-expanded', 'true');
        await expect(members.getByText('Headless node', { exact: true })).toHaveCount(2);
        await expect(members.getByRole('combobox')).toHaveCount(0);
        await expect(time).toHaveAttribute('datetime', lastSeen);
        await button(page, 'Back to extensions').click();
        await expect(button(page, 'Mesh')).toBeFocused();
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
