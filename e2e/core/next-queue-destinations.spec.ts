import { expect, test, type Locator } from '@playwright/test';
import {
    checkSaved, editEntry, goOnline, historyRows, offlineEditor, openSettings, openSyncPanel,
    reopen, simulateOffline
} from './queue-editor';
import { relay } from './loopback-relay';
import { connectDelivery } from './queue-delivery';
import { configuredDevices } from './queue-target';
import { revisionFixture } from './revision-fixture';
import { backFromSyncPanel, expandDeviceOptions, expandMembers, expandVaultDetails } from './vault-utilities';

test.use({ serviceWorkers: 'block' });

async function sharingControl(vault: Locator) {
    await expect(vault.locator('.vault-owner')).toHaveText(['Original owner · Desktop browser (This device)']);
    const sharing = vault.locator('.vault-sharing');
    const share = sharing.getByRole('checkbox', { name: 'Share Tasks with all members', exact: true });
    await expect(sharing.getByRole('checkbox')).toHaveCount(1);
    await expect(share).toBeVisible();
    return { sharing, share };
}

test('an offline storage choice survives reload and stopping the destination keeps local history',
    { tag: '@queue-smoke' }, async ({ page, context }) => {
    await simulateOffline(page);
    const { db, password, vault } = await openSettings(page);
    const { other, target, selection } = await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await reopen(page, password, 'Travel');
    await (await openSyncPanel(page, 'Devices')).check();
    const backup = vault.getByRole('checkbox', { name: 'Send new versions of Tasks to Studio', exact: true });
    const studio = page.locator('.device-sync__peer').filter({ hasText: 'Studio' });
    const tablet = page.locator('.device-sync__peer').filter({ hasText: 'Tablet' });
    const selected = 'Open vaults using this device for storage · 1';
    for (const [name, device] of [['Studio', studio], ['Tablet', tablet]] as const) {
        await expandDeviceOptions(page, name);
        await expect(device.locator('.device-sync__member')).toBeVisible();
        await expect(device).not.toContainText('Open vaults using this device for storage');
    }
    await expandVaultDetails(page, 'Tasks');
    await expect(backup).toBeVisible();
    await expect(backup).not.toBeChecked();
    await expect(vault.getByLabel('Sync Tasks with Studio', { exact: true })).toHaveCount(0);
    await expect(vault.getByLabel('Send new versions of Tasks to Tablet', { exact: true })).toHaveCount(0);
    await backup.click();
    await expect(backup).toBeChecked();
    await expect(vault).toContainText('Queued uploads · 0');
    await expandDeviceOptions(page, 'Studio');
    await expect(studio).toContainText(selected);
    await expandDeviceOptions(page, 'Tablet');
    await expect(tablet).not.toContainText(selected);
    const grantId = await selection();
    if (!grantId) throw Error('Missing saved destination');
    const rows = () => historyRows({ other, target: { ...target, grantId } });
    await reopen(page, password, 'Travel');
    const destination = page.locator('.vault-storage');
    await expect(destination).toHaveText('Storage destination selected');
    await context.setOffline(true);
    await editEntry(page, 'Travel', 'Offline edit');
    await expect.poll(rows).toEqual({ queued: 1, snapshots: 1, receipts: 0 });
    await expect(destination).toHaveText('Queued uploads · 1');
    await expect(destination).toHaveAttribute('title', 'Storage receipts for this version · 0 of 1');
    await openSyncPanel(page, 'Devices');
    await expandDeviceOptions(page, 'Studio');
    await expect(studio).toContainText(selected);
    await expandVaultDetails(page, 'Tasks');
    await expect(backup).toBeChecked();
    await expect(vault).toContainText('Queued uploads · 1');
    await expect(vault).toContainText('Storage receipts for this version · 0 of 1');

    async function stop(confirm: boolean) {
        const [message] = await Promise.all([
            page.waitForEvent('dialog').then(async dialog => {
                if (confirm) await dialog.accept();
                else await dialog.dismiss();
                return dialog.message();
            }),
            backup.click()
        ]);
        expect(message).toContain('Studio');
    }
    await stop(false);
    await expect(backup).toBeChecked();
    expect(await selection()).toBe(grantId);
    expect(await rows()).toEqual({ queued: 1, snapshots: 1, receipts: 0 });
    const enabled = page.getByLabel('Enable device sync');
    await enabled.uncheck();
    await expect(vault).toContainText('Queued uploads · 1');
    await expect(backup).toBeEnabled();
    await stop(true);
    await expect(backup).not.toBeChecked();
    await expect(vault).not.toContainText('Queued uploads');
    await expect(vault).not.toContainText('Storage receipts');
    expect(await selection()).toBeUndefined();
    expect(await rows()).toEqual({ queued: 0, snapshots: 1, receipts: 0 });
    // Pausing hides every device indicator. Re-enable before checking removal.
    await enabled.check();
    await expect(backup).not.toBeChecked();
    await expandDeviceOptions(page, 'Studio');
    await expect(studio).not.toContainText(selected);
    await backFromSyncPanel(page);
    await expect(page.locator('.entry-row').filter({ hasText: 'Offline edit' })).toBeVisible();
    await expect(destination).toHaveCount(0);
});

test('storage receipts stay visible after delivery but never apply to a draft or a later save', async ({ page }) => {
    const app = await offlineEditor(page);
    await reopen(page, app.password, 'Travel');
    await editEntry(page, 'Travel', 'First edit');
    const destination = page.locator('.vault-storage');
    await expect(destination).toHaveText('Queued uploads · 1');
    const first = await checkSaved(app, 'First edit', 1);
    const { replay } = await connectDelivery(app);
    expect((await replay(first.id)).confirmed).toBe(true);
    const confirmed = 'Storage receipts for this version · 1 of 1';
    await expect(destination).toHaveText(confirmed);
    await reopen(page, app.password, 'First edit');
    await expect(destination).toHaveText(confirmed);

    await page.locator('.entry-row').filter({ hasText: 'First edit' }).click();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const editor = page.locator('.entry-editor');
    await editor.getByLabel('Title', { exact: true }).fill('Next edit');
    await expect(destination).toHaveText('Storage destination selected');
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(destination).toHaveText('Queued uploads · 1');
    await expect(destination).toHaveAttribute('title', 'Storage receipts for this version · 0 of 1');
});

test('one vault checkbox covers both desktop sync and Headless backup', async ({ page, context }) => {
    await simulateOffline(page);
    const { password, vault } = await openSettings(page);
    const other = await context.newPage();
    await revisionFixture('storage', new URL(page.url()).origin)(other);
    await other.evaluate(async () => {
        const { open, signer, nonce } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const [laptop, node] = await Promise.all([signer(), signer()]);
            await cache.edit(store => store.add([
                { key: laptop.publicKey, name: 'Laptop', kind: 'desktop', secret: nonce() },
                { key: node.publicKey, name: 'Archive', kind: 'headless', secret: nonce() }
            ], ['device-sync-devices', 1]));
        } finally { cache.db.close(); }
    });
    await other.close();
    await reopen(page, password, 'Travel');
    await (await openSyncPanel(page, 'Devices')).check();
    const peers = page.getByRole('region', { name: 'Paired devices' });
    const toggle = peers.getByRole('button', { name: 'Paired devices', exact: true });
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toHaveAccessibleDescription('0 of 2 online');
    await expect(peers.locator('.device-sync__member-list')).toBeHidden();
    await expandMembers(page);
    await expect(peers.locator('.device-sync__member-name strong')).toHaveText(['Laptop', 'Archive']);
    await expect(peers.locator('.mesh-device-version')).toHaveText(['Version unknown', 'Version unknown']);
    await expandDeviceOptions(page, 'Laptop');
    const kind = peers.getByRole('combobox', { name: 'Device type for Laptop' });
    await expect(kind.locator('option')).toHaveText(['Choose device type', 'Desktop browser', 'Mobile browser']);
    await kind.selectOption('mobile');
    await expect(kind).toHaveValue('mobile');
    await expect(peers.getByRole('combobox')).toHaveCount(1);
    await expect(peers.locator('span.device-sync__member-kind')).toHaveText(['Mobile browser', 'Headless node']);
    await expandDeviceOptions(page, 'Archive');
    await expect(peers.getByRole('combobox')).toHaveCount(0);
    await expect(peers.locator('.device-sync__member [data-presence]')).toHaveCount(2);
    await expect(peers.locator('.vault-owner, .vault-sharing, .shared-vaults, input[type=checkbox]')).toHaveCount(0);
    await expect(peers).not.toContainText('Pairing alone does not send files.');
    await expandVaultDetails(page, 'Tasks');
    const { sharing, share } = await sharingControl(vault);
    await expect(share).not.toBeChecked();
    await expect(share).toBeDisabled();
    await expect(sharing).toContainText('Two-way sync');
    await expect(sharing).toContainText('Encrypted backup');
    await expect(vault.locator('.vault-headless')).toHaveCount(0);
    await expect(vault).not.toContainText('Backup confirmed for this version');
});

test('headless nodes only offer configured storage or explicit copy sharing', async ({ page }) => {
    await simulateOffline(page);
    const { db, password, vault } = await openSettings(page);
    await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await reopen(page, password, 'Travel');
    await (await openSyncPanel(page)).check();
    await expect(vault.getByLabel('Send new versions of Tasks to Studio')).toBeEnabled();
    const { share } = await sharingControl(vault);
    await expect(share).toBeDisabled();
    await expect(vault.getByLabel('Share Tasks with Studio', { exact: true })).toHaveCount(0);
    await expect(vault.getByLabel('Sync Tasks with Tablet', { exact: true })).toHaveCount(0);
    await expect(page.locator('.vault-headless')).toHaveCount(0);
});

test('a legacy Headless node has a fixed role and sharing alone never confirms a backup', async ({ page }) => {
    await simulateOffline(page);
    await relay().install(page.context());
    const { db, password, vault } = await openSettings(page);
    await configuredDevices(page, db.getDefaultGroup().uuid.id);
    await reopen(page, password, 'Travel');
    const enabled = await openSyncPanel(page, 'Settings');
    await page.getByText('Advanced settings', { exact: true }).click();
    await page.getByLabel('Device discovery relays (wss://)').fill('wss://relay.example.test');
    await page.getByLabel('STUN servers (stun:)').fill('');
    await page.getByRole('button', { name: 'Save connection settings' }).click();
    await enabled.check();
    await expandDeviceOptions(page, 'Tablet');
    const tablet = page.locator('.device-sync__peer').filter({ hasText: 'Tablet' });
    await expect(tablet.locator('.device-sync__member-kind')).toHaveText('Headless node');
    await expect(tablet.locator('select')).toHaveCount(0);
    await expect(tablet.getByRole('button', { name: 'Rename Tablet', exact: true })).toBeVisible();
    await goOnline(page);
    await expandVaultDetails(page, 'Tasks');
    const { sharing, share } = await sharingControl(vault);
    await expect(sharing).toContainText('Encrypted backup');
    await expect(vault.locator('details.vault-links')).toHaveCount(0);
    await expect(share).toBeEnabled();
    await expect(share).not.toBeChecked();
    // The discovery fixture has no corresponding node. An explicit grant
    // alone must not count as delivery or create an editor waiting for sync.
    await share.click();
    await expect(share).toBeChecked();
    await expect(vault.getByLabel('Send new versions of Tasks to Studio')).not.toBeChecked();
    const node = vault.locator('.vault-headless');
    await expect(node).toHaveCount(1);
    await expect(node).toContainText('Tablet');
    await expect(node).toHaveAttribute('data-backup', 'unconfirmed');
    await expect(node).not.toHaveAttribute('data-presence', 'online');
    await expect(node).toContainText('Backup not confirmed');
    await expect(vault).not.toContainText('Browser storage · Mesh off');
    await expect(vault).not.toContainText('Waiting for the other device');
    await backFromSyncPanel(page);
    const summary = page.locator('.side__content > .vault-headless');
    await expect(summary).toHaveAttribute('data-backup', 'unconfirmed');
    await expect(summary).toContainText('Tablet');
    await expect(page.locator('.vault-p2p')).toHaveCount(0);
});
