import { expect, test, type Page } from '@playwright/test';
import { openSavedEditor, openSettings, openSyncPanel, reopen, simulateOffline } from './queue-editor';
import { configuredDevices } from './queue-target';

test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });

async function expectOfflineDevices(page: Page) {
    const members = page.getByRole('region', { name: 'Paired devices' });
    await expect(members.getByText('Studio', { exact: true })).toBeVisible();
    await expect(members.getByText('Tablet', { exact: true })).toBeVisible();
    await expect(members).toContainText('0 of 2 online');
}

test('returning to a suspended Mesh panel discovers pairings saved in another tab even when offline', async ({ page }) => {
    await simulateOffline(page);
    const { db, enabled } = await openSettings(page);
    await enabled.check();
    const empty = page.getByText('No paired devices in this browser profile.');
    await expect(empty).toBeVisible();
    await page.getByText('Missing a device?', { exact: true }).click();
    await expect(page.getByText('Browser tab on ' + new URL(page.url()).host)).toBeVisible();
    const { other } = await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await other.close();
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
    await expectOfflineDevices(page);
    await expect(empty).toHaveCount(0);
    await expect(page.getByText('Missing a device?')).toHaveCount(0);
});

test('a Home Screen app can recheck local devices without enabling sync or pairing again', async ({ page }) => {
    await simulateOffline(page);
    await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true, configurable: true }));
    const { db, enabled, password } = await openSettings(page);
    const { other } = await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await other.close();
    await reopen(page, password, 'Travel');
    // Give just the first list read an empty result. The subsequent manual
    // read must find both records without a reload or a foreground event.
    await page.evaluate(() => {
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) {
            if (Array.isArray(key) && key[0] === 'device-sync-devices') {
                IDBObjectStore.prototype.get = get;
                return get.call(this, ['missing-test-row']);
            }
            return get.call(this, key);
        };
    });
    await openSyncPanel(page);
    await expect(enabled).not.toBeChecked();
    await page.getByText('Missing a device?', { exact: true }).click();
    await expect(page.getByText('Installed app on ' + new URL(page.url()).host)).toBeVisible();
    await page.getByRole('button', { name: 'Check saved devices again' }).click();
    await expectOfflineDevices(page);
    await expect(enabled).not.toBeChecked();
});

test('opening the same KDBX again keeps pairings hidden until the original saved copy is unlocked', async ({ page }) => {
    await simulateOffline(page);
    const { db, password, enabled } = await openSettings(page);
    const { other } = await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await other.close();
    await enabled.check();
    await expectOfflineDevices(page);
    await page.reload();
    await page.locator('#open-file-input').setInputFiles({
        name: 'Tasks.kdbx', mimeType: 'application/octet-stream', buffer: Buffer.from(await db.save())
    });
    await openSavedEditor(page, password, 'Travel');
    await openSyncPanel(page);
    await expect(page.locator('.device-sync__peer')).toHaveCount(0);
    await expect(page.getByText('No paired devices in this browser profile.')).toHaveCount(0);
    await expect(page.getByText(/Importing the same file again/)).toBeVisible();
    await page.getByRole('button', { name: 'Unlock a saved vault' }).click();
    const picker = page.getByRole('dialog', { name: 'Open another vault' });
    await picker.locator('[data-vault="Tasks"]').click();
    await picker.locator('#password').fill(password);
    await picker.locator('#unlock').click();
    await expect(picker).toHaveCount(0);
    await openSyncPanel(page);
    await expectOfflineDevices(page);
    await expect(page.getByRole('button', { name: 'Unlock a saved vault' })).toHaveCount(0);
});

test('a lost browser storage connection after unlocking recovers the saved Headless rows without pairing again', async ({ page }) => {
    await simulateOffline(page);
    const { db, password, enabled } = await openSettings(page);
    const { other } = await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await other.close();
    await enabled.check();
    await reopen(page, password, 'Travel');
    // Abort just the first device read and leave the shared handle closed.
    // No close event is fired by an explicit IDBDatabase.close().
    await page.evaluate(() => {
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) {
            const request = get.call(this, key);
            if (Array.isArray(key) && key[0] === 'device-sync-devices') {
                IDBObjectStore.prototype.get = get;
                this.transaction.db.close();
                this.transaction.abort();
            }
            return request;
        };
    });
    await openSyncPanel(page);
    await expectOfflineDevices(page);
    await expect(page.locator('.device-sync [role="alert"]')).toHaveCount(0);
});

test('locked, unreadable and empty profiles are distinct and a restored profile needs no new QR', async ({ page }) => {
    await simulateOffline(page);
    const { db, password, enabled } = await openSettings(page);
    const { other } = await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await other.close();
    await enabled.check();
    await page.addInitScript(() => {
        const getItem = Storage.prototype.getItem;
        Storage.prototype.getItem = function (key) {
            if (key === 'deviceSync.management.v1') throw new DOMException('Read unavailable', 'UnknownError');
            return getItem.call(this, key);
        };
        window.addEventListener('restore-profile-storage', () => { Storage.prototype.getItem = getItem; }, { once: true });
    });
    await page.reload();
    await page.getByRole('button', { name: 'Pair a device', exact: true }).click();
    const failure = page.getByRole('alert').filter({ hasText: 'Could not read paired devices from browser storage.' });
    await expect(failure).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('restore-profile-storage')));
    await expect(page.getByText('To see paired devices, unlock a saved vault under Your vaults.')).toBeVisible();
    await expect(failure).toHaveCount(0);
    await expect(page.locator('.device-sync__peer')).toHaveCount(0);
    await expect(page.getByText('No paired devices in this browser profile.')).toHaveCount(0);
    await page.getByRole('button', { name: 'Unlock a saved vault' }).click();
    await openSavedEditor(page, password, 'Travel');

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
    await openSyncPanel(page);
    await expect(failure).toBeVisible();
    await expect(page.getByText('No paired devices in this browser profile.')).toHaveCount(0);
    // Release the failing adapter on the same click as the manual retry.
    await unblock.evaluate(restore => window.addEventListener('click', restore, { capture: true, once: true }));
    await failure.getByRole('button', { name: 'Try again' }).click();
    await expectOfflineDevices(page);
    await expect(failure).toHaveCount(0);
});
