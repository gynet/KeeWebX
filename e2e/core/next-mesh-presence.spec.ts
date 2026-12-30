import { expect, test, type Page } from '@playwright/test';
import { openSavedEditor, openSettings, openSyncPanel, reopen, simulateOffline } from './queue-editor';
import { configuredDevices } from './queue-target';
import { selectMeshTab } from './vault-utilities';

test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });

async function expectOfflineDevices(page: Page) {
    const panel = await selectMeshTab(page, 'Devices');
    const members = panel.getByRole('region', { name: 'Local backups', exact: true });
    await expect(members.getByRole('button', { name: 'Local backups', exact: true })).toHaveAttribute('aria-expanded', 'true');
    await expect(members.getByText('Studio', { exact: true })).toBeVisible();
    await expect(members.getByText('Tablet', { exact: true })).toBeVisible();
    await expect(members.getByText('Headless node', { exact: true })).toHaveCount(2);
    await expect(members.getByRole('combobox', { includeHidden: true })).toHaveCount(0);
    await expect(members).toContainText('0 of 2 online');
    return members;
}

test('returning to a suspended Mesh panel discovers pairings saved in another tab even when offline', async ({ page }) => {
    await simulateOffline(page);
    const { db, enabled } = await openSettings(page);
    await enabled.check();
    await selectMeshTab(page, 'Devices');
    const empty = page.getByText('No other devices in this browser profile.');
    await expect(empty).toBeVisible();
    await expect(page.locator('.device-sync__devices')).toHaveCount(0);
    await page.getByText('Missing a device?', { exact: true }).click();
    await expect(page.getByText('Browser tab on ' + new URL(page.url()).host)).toBeVisible();
    const { other } = await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await other.close();
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
    const members = await expectOfflineDevices(page);
    await expect(empty).toHaveCount(0);
    await expect(page.getByText('Missing a device?')).toHaveCount(0);
    const toggle = members.getByRole('button', { name: 'Local backups', exact: true });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(members.getByText('0 of 2 online', { exact: true })).toBeVisible();
    await expect(members.locator('.device-sync__peer').filter({ visible: true })).toHaveCount(0);
    await toggle.click();
    await expectOfflineDevices(page);
});

test('a Home Screen app can recheck local devices without enabling sync or pairing again', async ({ page }) => {
    await simulateOffline(page);
    await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true, configurable: true }));
    const { db, enabled, password } = await openSettings(page);
    const { other } = await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await other.close();
    await reopen(page, password, 'Travel');
    // The Extensions list also checks for legacy links before opening Mesh.
    // Keep the directory empty until the user explicitly retries the read.
    const unblock = await page.evaluateHandle(() => {
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) {
            if (Array.isArray(key) && key[0] === 'device-sync-devices') {
                return get.call(this, ['missing-test-row']);
            }
            return get.call(this, key);
        };
        return () => { IDBObjectStore.prototype.get = get; };
    });
    await openSyncPanel(page, 'Devices');
    await expect(enabled).not.toBeChecked();
    await page.getByText('Missing a device?', { exact: true }).click();
    await expect(page.getByText('Installed app on ' + new URL(page.url()).host)).toBeVisible();
    await unblock.evaluate(restore => window.addEventListener('click', restore, { capture: true, once: true }));
    await page.getByRole('button', { name: 'Check saved devices again' }).click();
    await expectOfflineDevices(page);
    await expect(enabled).not.toBeChecked();
});

test('a locked vault and a separately imported copy both retain the browser device list', async ({ page }) => {
    await simulateOffline(page);
    const { db, password, enabled } = await openSettings(page);
    const { other } = await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await other.close();
    await enabled.check();
    await expectOfflineDevices(page);
    await page.reload();
    await page.getByRole('button', { name: 'Set up Mesh', exact: true }).click();
    await expectOfflineDevices(page);
    await expect(page.locator('.device-sync__vault, .vault-sharing')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Unlock a saved vault' })).toHaveCount(0);
    await page.reload();
    await page.locator('#open-file-input').setInputFiles({
        name: 'Tasks.kdbx', mimeType: 'application/octet-stream', buffer: Buffer.from(await db.save())
    });
    await openSavedEditor(page, password, 'Travel');
    await openSyncPanel(page, 'Devices');
    await expectOfflineDevices(page);
    const vaults = await selectMeshTab(page, 'Vaults');
    await expect(vaults.locator('.device-sync__vault')).toHaveCount(1);
    await expect(vaults.locator('.device-sync__vault')).toBeVisible();
    await expect(page.getByText('No other devices in this browser profile.')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Unlock a saved vault' })).toHaveCount(0);
});

test('a lost browser storage connection after unlocking recovers the saved Headless rows without pairing again', async ({ page }) => {
    await simulateOffline(page);
    const { db, password, enabled } = await openSettings(page);
    const { other } = await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await other.close();
    await enabled.check();
    await reopen(page, password, 'Travel');
    // Fail the Mesh directory transaction, not the read-only legacy shortcut.
    // No close event is fired by an explicit IDBDatabase.close().
    await page.evaluate(() => {
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) {
            const request = get.call(this, key);
            if (this.transaction.mode === 'readwrite' && Array.isArray(key) && key[0] === 'device-sync-devices') {
                IDBObjectStore.prototype.get = get;
                this.transaction.db.close();
                this.transaction.abort();
            }
            return request;
        };
    });
    await openSyncPanel(page, 'Devices');
    await expectOfflineDevices(page);
    await expect(page.locator('.device-sync [role="alert"]')).toHaveCount(0);
});

test('an unreadable device list can be retried while the vault stays locked', async ({ page }) => {
    await simulateOffline(page);
    const { db, enabled } = await openSettings(page);
    const { other } = await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await other.close();
    await enabled.check();
    await page.reload();
    const failure = page.getByRole('alert').filter({ hasText: 'Could not read the device list from browser storage.' });
    // Keep all device reads unavailable until the user retries, without
    // modifying the saved devices or any vault records.
    const unblock = await page.evaluateHandle(() => {
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) {
            if (Array.isArray(key) && key[0] === 'device-sync-devices') {
                throw new DOMException('Read unavailable', 'UnknownError');
            }
            return get.call(this, key);
        };
        return () => { IDBObjectStore.prototype.get = get; };
    });
    await page.getByRole('button', { name: 'Set up Mesh', exact: true }).click();
    await expect(failure).toBeVisible();
    await expect(page.getByText('No other devices in this browser profile.')).toHaveCount(0);
    // Release the failing adapter on the same click as the manual retry.
    await unblock.evaluate(restore => window.addEventListener('click', restore, { capture: true, once: true }));
    await failure.getByRole('button', { name: 'Try again' }).click();
    await expectOfflineDevices(page);
    await expect(failure).toHaveCount(0);
    await expect(page.locator('.device-sync__vault, .vault-sharing')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Unlock a saved vault' })).toHaveCount(0);
});

test('manual refresh bypasses a warm device list without enabling sync or claiming a connection', async ({ page }) => {
    await simulateOffline(page);
    const { db, password, enabled } = await openSettings(page);
    const { other } = await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await other.close();
    await reopen(page, password, 'Travel');
    await openSyncPanel(page, 'Devices');
    const members = await expectOfflineDevices(page);
    await expect(enabled).not.toBeChecked();
    const reads = await page.evaluateHandle(() => {
        let count = 0;
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) {
            if (Array.isArray(key) && key[0] === 'device-sync-devices') count++;
            return get.call(this, key);
        };
        return () => count;
    });
    const refresh = page.getByRole('button', { name: 'Refresh', exact: true });
    await refresh.click();
    await expect.poll(() => reads.evaluate(count => count())).toBeGreaterThan(0);
    await expect(refresh).toBeEnabled();
    await expect(enabled).not.toBeChecked();
    await expect(members).toContainText('0 of 2 online');
    await expect(members.getByText('Studio', { exact: true })).toBeVisible();
});
