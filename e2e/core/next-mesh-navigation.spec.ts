import { expect, test, type Page } from '@playwright/test';
import { openSettings, openSyncPanel, simulateOffline } from './queue-editor';
import { configuredDevices } from './queue-target';
import { activateVaultUtility } from './vault-utilities';

test.use({ serviceWorkers: 'block' });

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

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
    await expect(page.getByRole('navigation', { name: 'Extension views' })).toHaveCount(0);
    expect(await overview.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    return overview;
}

test('the start screen adds a direct Mesh action only while sync is enabled', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 740 });
    await simulateOffline(page);
    await page.goto('/next.html');
    const shortcut = page.locator('.start__utilities').getByRole('button', { name: 'Mesh', exact: true });
    await expect(button(page, 'Pair a device')).toBeVisible();
    await expect(shortcut).toHaveCount(0);
    await button(page, 'Pair a device').click();
    const toggle = page.getByRole('checkbox', { name: 'Enable device sync', exact: true });
    await toggle.check();
    await button(page, 'Back to vault').click();
    await expect(shortcut).toBeVisible();
    await page.reload();
    await openMesh(page);
    await button(page, 'Back').click();
    await expect(shortcut).toBeFocused();
    await button(page, 'Pair a device').click();
    await toggle.uncheck();
    await button(page, 'Back to vault').click();
    await expect(shortcut).toHaveCount(0);
    await expect(button(page, 'Pair a device')).toBeVisible();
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
        const mobile = width === 320;
        if (mobile) await button(page, 'Browse vault').click();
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
        await expect(vaults.getByText('Tasks', { exact: true })).toBeVisible();
        await expect(enabled).toHaveCount(0);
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
        await button(page, 'Mesh settings').click();
        await expect(enabled).toBeChecked();
        await expect(overview.getByRole('region', { name: 'Tasks', exact: true })).toBeVisible();
        await button(page, 'Back to vault').click();
        await expect(button(page, mobile ? 'Browse vault' : 'Mesh')).toBeFocused();

        // The original extension manager still owns its settings and back button.
        await expect(await openSyncPanel(page)).toBeChecked();
        await expect(page.locator('#extensions-title')).toHaveText('Extensions');
        await button(page, 'Back to vault').click();
        await activateVaultUtility(page, 'Lock');
        const unlock = page.locator('#password');
        await unlock.fill('unfinished draft');
        await openMesh(page);
        await expect(unlock).toHaveCount(0);
        await expect(members.getByText('Studio', { exact: true })).toBeVisible();
        await expect(members.getByText('Tablet', { exact: true })).toBeVisible();
        await expect(time).toHaveAttribute('datetime', lastSeen);
        await expect(button(page, 'Mesh settings')).toBeVisible();
        await expect(vaults).toHaveCount(0);
        await expect(overview.getByText('Tasks', { exact: true })).toHaveCount(0);
        await button(page, 'Back').click();
        await expect(unlock).toBeVisible();
        await expect(unlock).toHaveValue('');
    });
}
