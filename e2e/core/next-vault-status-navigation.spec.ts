import { expect, test } from '@playwright/test';
import { Credentials, Kdbx, ProtectedValue } from '../../core/db/lib';
import { openSettings, simulateOffline } from './queue-editor';
import { revisionFixture } from './revision-fixture';
import { vaultChoices, vaultPicker } from './vault-picker';
import { activateVaultUtility, backFromSyncPanel, openVaultReceipts, vaultSummary } from './vault-utilities';

test.use({ serviceWorkers: 'block' });

test('receipt shortcuts open only the selected vault and return to its summary', async ({ page, context, hasTouch }, info) => {
    await simulateOffline(page);
    const { enabled, password } = await openSettings(page);
    await enabled.check();
    await backFromSyncPanel(page);

    // Use an independent second vault. Opening the first card by default would
    // change a different database's sharing and history.
    const db = Kdbx.create(new Credentials(ProtectedValue.fromString(password)), 'Family');
    await activateVaultUtility(page, 'Open another vault');
    const open = page.getByRole('dialog', { name: 'Open another vault', exact: true });
    await open.locator('#open-file-input').setInputFiles({
        name: 'Family.kdbx', mimeType: 'application/octet-stream', buffer: Buffer.from(await db.save())
    });
    await open.locator('#password').fill(password);
    await open.locator('#unlock').click();
    await expect(open).toBeHidden();
    await vaultPicker(page).click();
    const choice = vaultChoices(page).filter({ hasText: 'Family.kdbx' });
    const id = await choice.getAttribute('data-vault-id');
    if (!id) throw Error('Missing vault identity');
    await choice.click();
    await expect(vaultPicker(page)).toContainText('Family.kdbx');
    const selection = await vaultPicker(page).innerText();

    // An offline link is enough to surface the receipt menu. Leave both
    // databases untouched and do not require discovery or a live peer.
    const writer = await context.newPage();
    await revisionFixture('storage', new URL(page.url()).origin)(writer);
    await writer.evaluate(async id => {
        const { open, nonce, signer, vaultStateKey, notifyReportCommit } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const peer = { key: (await signer()).publicKey, name: 'Tablet', kind: 'mobile', secret: nonce() };
            await cache.edit(store => {
                store.add([peer], ['device-sync-devices', 1]);
                store.put({ peers: [peer] }, vaultStateKey(id));
                notifyReportCommit(store, id);
            });
        } finally { cache.db.close(); }
    }, id);
    await writer.close();
    await page.bringToFront();

    const mesh = page.getByRole('main', { name: 'Mesh', exact: true });
    const vaults = mesh.getByRole('tabpanel', { name: 'Vaults', exact: true });
    const family = vaults.getByRole('region', { name: 'Family', exact: true });
    const tasks = vaults.getByRole('region', { name: 'Tasks', exact: true });
    for (const action of ['Version history', 'Sharing settings']) {
        const receipts = await openVaultReceipts(page);
        await receipts.getByRole('button', { name: action, exact: true }).click();
        await expect(vaults).toBeVisible();
        await expect(family.getByRole('button', { name: 'Vault settings' })).toHaveAttribute('aria-expanded', 'true');
        await expect(tasks.getByRole('button', { name: 'Vault settings' })).toHaveAttribute('aria-expanded', 'false');
        const timeline = family.locator('.vault-timeline');
        if (action === 'Version history') {
            await expect(timeline).toHaveJSProperty('open', true);
            await expect(timeline.locator('summary')).toBeFocused();
            await expect(timeline.locator('summary')).toBeInViewport();
        } else {
            await expect(family.getByRole('heading', { name: 'Family' })).toBeFocused();
            await expect(family.locator('.vault-sharing')).toBeInViewport();
            await expect(timeline).toHaveJSProperty('open', false);
        }
        await mesh.getByRole('button', { name: 'Back to vault', exact: true }).click();
        await expect(vaultSummary(page)).toBeFocused();
        await expect(vaultPicker(page)).toHaveText(selection);
    }
    // A normal launch must not remember the last vault shortcut.
    await activateVaultUtility(page, 'Mesh');
    await expect(mesh.getByRole('tabpanel', { name: 'Devices', exact: true })).toBeVisible();
    await mesh.getByRole('tab', { name: 'Vaults', exact: true }).click();
    const first = tasks.getByRole('button', { name: 'Vault settings' });
    const second = family.getByRole('button', { name: 'Vault settings' });
    await expect(first).toHaveAccessibleDescription(/^Tasks\b/);
    await expect(second).toHaveAccessibleDescription(/^Family\b/);
    for (const row of [first, second]) {
        await expect(row).toHaveAttribute('aria-expanded', 'false');
        const gear = row.locator('.mesh-vault-action');
        await expect(gear).toBeVisible();
        const bounds = (await row.boundingBox())!, icon = (await gear.boundingBox())!;
        expect(bounds.height).toBeGreaterThanOrEqual(44);
        expect(icon.width).toBeLessThanOrEqual(32);
        expect(Math.abs(icon.x + icon.width - bounds.x - bounds.width)).toBeLessThan(2);
        expect(await row.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    }
    await expect(tasks.locator('.vault-sharing')).toBeHidden();
    await expect(family.locator('.vault-sharing')).toBeHidden();
    await info.attach('two-vaults', { body: await page.screenshot(), contentType: 'image/png' });
    if (hasTouch) await second.locator('.mesh-vault-action').tap();
    else await second.press('Enter');
    await expect(second).toHaveAttribute('aria-expanded', 'true');
    await expect(first).toHaveAttribute('aria-expanded', 'false');
    const share = family.getByRole('checkbox', { name: 'Share Family with linked devices' });
    const hint = family.getByRole('button', { name: 'About sharing Family with linked devices' });
    const tooltip = family.getByRole('tooltip');
    await expect(share).toHaveAccessibleDescription(/linked devices edit this vault/);
    await expect(share).not.toBeChecked();
    await expect(tooltip).toBeHidden();
    await info.attach('linked-access', { body: await page.screenshot(), contentType: 'image/png' });
    if (hasTouch) await hint.tap();
    else await hint.hover();
    await expect(tooltip).toContainText('Share only with devices you trust.');
    await expect(hint).toHaveAccessibleDescription(/linked devices edit this vault/);
    if (hasTouch) await hint.tap();
    else {
        await page.mouse.move(1, 1);
        await expect(tooltip).toBeHidden();
        await second.focus();
        await page.keyboard.press('Tab');
        await expect(hint).toBeFocused();
        await expect(tooltip).toBeVisible();
        await page.keyboard.press('Escape');
    }
    await expect(tooltip).toBeHidden();
    await expect(share).not.toBeChecked();
    await expect(first).toHaveAttribute('aria-expanded', 'false');
    await expect(second).toHaveAttribute('aria-expanded', 'true');
    await first.click();
    await expect(first).toHaveAttribute('aria-expanded', 'true');
    await expect(second).toHaveAttribute('aria-expanded', 'true');
    await second.click();
    await expect(second).toHaveAttribute('aria-expanded', 'false');
    await expect(first).toHaveAttribute('aria-expanded', 'true');
});
