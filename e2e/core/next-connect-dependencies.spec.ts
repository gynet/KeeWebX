import { expect, test } from '@playwright/test';
import { simulateOffline } from './queue-editor';
import { activateVaultUtility } from './vault-utilities';

test.use({ serviceWorkers: 'block' });

test('Connect keeps browser connections independent of Mesh enablement and network membership', async ({ page }) => {
    await simulateOffline(page);
    await page.goto('/next.html');
    await page.locator('#open-demo').click();
    await expect(page.locator('.entry-row').first()).toBeVisible();
    await activateVaultUtility(page, 'Extensions');

    const panel = page.getByRole('region', { name: 'KeeWebX Connect', exact: true });
    const openMesh = panel.getByRole('button', { name: 'Open Mesh settings', exact: true });
    const back = page.getByRole('main', { name: 'Mesh', exact: true })
        .getByRole('button', { name: 'Back to extensions', exact: true });
    const status = panel.locator('[data-connect-mesh]');
    const legacy = panel.getByRole('checkbox', { name: 'Allow browser extension connections', exact: true });
    const receiver = panel.locator('#keewebx-connect-userscript-settings');
    const mesh = page.getByRole('checkbox', { name: 'Enable device sync', exact: true });

    await page.getByRole('button', { name: 'KeeWebX Connect', exact: true }).click();
    await expect(status).toBeVisible();
    await expect(status).toHaveAttribute('data-connect-mesh', 'disabled');
    await expect(legacy).toBeChecked();
    await expect(receiver).toBeAttached();
    await legacy.uncheck();
    await expect(receiver).not.toBeAttached();

    // Opening Connect must never turn on sync. Enabling sync must respect a paused receiver.
    await openMesh.click();
    await expect(mesh).not.toBeChecked();
    await mesh.check();
    const create = page.getByRole('button', { name: 'Create network', exact: true });
    await expect(create).toBeVisible();
    await back.click();
    await expect(legacy).not.toBeChecked();
    await expect(receiver).not.toBeAttached();
    await legacy.check();
    await expect(receiver).toBeAttached();
    await expect(status).toHaveAttribute('data-connect-mesh', 'not-joined');

    // Create a local, single-device Mesh. No other device or credential is needed.
    await openMesh.click();
    await expect(mesh).toBeChecked();
    await create.click();
    await expect(page.getByRole('button', { name: 'Add device', exact: true })).toBeVisible();
    await back.click();
    await expect(status).toHaveAttribute('data-connect-mesh', 'ready');
    await expect(legacy).toBeChecked();
    await openMesh.click();
    await mesh.uncheck();
    await back.click();
    await expect(status).toHaveAttribute('data-connect-mesh', 'disabled');
    await expect(legacy).toBeChecked();
    await expect(receiver).toBeAttached();
});
