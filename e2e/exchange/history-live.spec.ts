import { chromium, expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import type { networkAdmission } from '../../extensions/keewebx-mesh/tests/revision-admission-fixture';
import { openSettings, openSyncPanel, reopen } from '../core/queue-editor';
import { revisionFixture } from '../core/revision-fixture';
import { expandDeviceOptions, expandVaultDetails, selectMeshTab } from '../core/vault-utilities';

declare global {
    interface Window { networkAdmission: typeof networkAdmission }
}

async function transferInvitation(owner: Page, button: Locator, picker: Locator) {
    const [invitation] = await Promise.all([owner.waitForEvent('download'), button.click()]);
    try {
        // The change handler reads the file asynchronously, after the picker returns.
        await picker.setInputFiles({
            name: invitation.suggestedFilename(), mimeType: 'application/octet-stream',
            buffer: await readFile(await invitation.path())
        });
    } finally { await invitation.delete(); }
}

async function compareCodes(panels: Locator[]) {
    const codes = await Promise.all(panels.map(async (panel, index) => {
        const local = panel.locator('.device-sync__code');
        const error = panel.getByRole('alert');
        // Leave room for discovery, a direct connection and one retry. A visible
        // error should fail immediately, without waiting for the other editor.
        await expect(local.or(error).first(), `Editor ${index + 1} did not finish connecting`)
            .toBeVisible({ timeout: 90_000 });
        if (await error.isVisible()) throw Error(`Editor ${index + 1} could not join`);
        await expect(local).toBeVisible();
        return local.textContent();
    }));
    expect(!!codes[0] && codes[0] === codes[1]).toBe(true);
}

async function pairEditors(owner: Page, guest: Page) {
    await Promise.all([owner, guest].map(page => selectMeshTab(page, 'Devices')));
    await owner.getByRole('button', { name: 'Create network', exact: true }).click();
    await expect(guest.getByRole('button', { name: /^Join existing network/ })).toBeVisible();
    await owner.getByRole('button', { name: 'Invite device Show QR code' }).click();
    await transferInvitation(owner, owner.getByRole('button', { name: 'Download invitation', exact: true }),
        guest.locator('.device-sync__pair input[type=file]:not([capture])'));
    await compareCodes([owner, guest].map(page => page.locator('.device-sync__pair')));
    await owner.getByRole('button', { name: 'Codes match. Pair devices' }).click();
    const remove = (page: Page) => page.getByRole('button', { name: 'Remove device', exact: true });
    await Promise.all([owner, guest].map(async page => {
        await expect(page.locator('.device-sync__peer')).toHaveCount(1, { timeout: 30_000 });
        await expandDeviceOptions(page);
    }));
    await expect(remove(owner)).toBeVisible();
    await expect(remove(guest)).toHaveCount(0);
    await expect(owner.getByRole('button', { name: /^Invite device/ })).toBeVisible({ timeout: 30_000 });
    await expect(guest.getByRole('button', { name: /^(Invite device|Add Headless)/, includeHidden: true })).toHaveCount(0);
    await selectMeshTab(guest, 'Settings');
    await expect(guest.getByRole('button', { name: 'Leave network', exact: true })).toBeVisible();
}

function repairButton(page: Page) {
    return page.locator('.device-sync__catalog').getByRole('button', { name: 'Repair version history', exact: true });
}

async function openCatalog(page: Page) {
    await selectMeshTab(page, 'Settings');
    await page.getByText('Advanced settings', { exact: true }).click();
    await page.getByText('Shared history catalog', { exact: true }).click();
}

async function joinCatalog(owner: Page, guest: Page, password: string) {
    const pages = [owner, guest];
    const panels = pages.map(page => page.locator('.device-sync__catalog'));
    const finish = panels.map(panel => panel.getByRole('button', { name: 'Finish setup', exact: true }));
    await Promise.all(pages.map(async page => {
        await openCatalog(page);
        await expect(page.getByRole('button', { name: 'Create catalog and invite', exact: true })).toBeVisible();
        await expect(repairButton(page)).toHaveCount(0);
    }));
    await panels[0].getByRole('button', { name: 'Create catalog and invite', exact: true }).click();
    await transferInvitation(owner, panels[0].getByRole('button', { name: 'Download catalog invitation', exact: true }),
        panels[1].locator('input[type=file]'));
    await compareCodes(panels);
    await panels[0].getByRole('button', { name: 'Codes match. Add editor', exact: true }).click();
    await Promise.all(finish.map(button => expect(button).toBeVisible({ timeout: 30_000 })));

    // Resume the same invitation on both sides. Neither editor can finish alone.
    await Promise.all(pages.map(async (page, index) => {
        await reopen(page, password, 'Travel');
        await openSyncPanel(page, 'Settings');
        await openCatalog(page);
        await expect(finish[index]).toBeEnabled();
    }));
    await Promise.all(finish.map(button => button.click()));
    await Promise.all(panels.map(async (panel, index) => {
        await expect(panel.getByText('Catalog editors · 2', { exact: true })).toBeVisible({ timeout: 65_000 });
        await expect(finish[index]).toHaveCount(0);
        await expect(panel.getByRole('alert')).toHaveCount(0);
    }));
    await Promise.all(pages.map(async page => {
        await expect(repairButton(page)).toBeVisible();
        await expect(repairButton(page)).toBeEnabled();
    }));
}

test('two editors repair missing KDBX history from settings without changing the active file', async ({ baseURL }) => {
    const browsers: Browser[] = [];
    const load = revisionFixture('admission', baseURL);
    try {
        for (let i = 0; i < 2; i++) {
            browsers.push(await chromium.launch({ executablePath: process.env.KEEWEBX_CHROMIUM_EXECUTABLE }));
        }
        const pages = await Promise.all(browsers.map(async browser => {
            const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
            return context.newPage();
        }));
        const [owner, guest] = pages;
        const { db, password, enabled } = await openSettings(owner);
        const bytes = async () => Array.from(new Uint8Array(await db.save()));
        const other = await openSettings(guest, { title: 'Travel', bytes: await bytes() });
        await Promise.all([enabled.check(), other.enabled.check()]);
        await pairEditors(owner, guest);
        console.log('PASS two production editors paired by invitation using live discovery');
        await joinCatalog(owner, guest, password);
        console.log('PASS both editors resumed catalog setup after reload and enabled repair through settings');

        // Only the incomplete version history is synthetic.
        const fixtures = await Promise.all(pages.map(async page => {
            const fixture = await page.context().newPage();
            await load(fixture);
            await fixture.evaluate(() => window.networkAdmission.useEditorFiles());
            return fixture;
        }));
        const versions: number[][] = [];
        for (const title of ['First', 'Second']) {
            db.getDefaultGroup().entries[0].fields.set('Title', title);
            versions.push(await bytes());
        }
        const root = db.getDefaultGroup().uuid.id;
        const parent = await fixtures[0].evaluate(({ root, versions }) =>
            window.networkAdmission.seedOwnerHistory(root, versions), { root, versions });
        await fixtures[1].evaluate(({ root, parent }) =>
            window.networkAdmission.seedEditor(root, parent), { root, parent });
        await Promise.all(fixtures.map(fixture => fixture.close()));
        await Promise.all(pages.map(async page => {
            await page.bringToFront();
            await reopen(page, password, 'Travel');
            await openSyncPanel(page, 'Settings');
            await openCatalog(page);
            await expect(repairButton(page)).toBeVisible();
            await expect(repairButton(page)).toBeEnabled();
        }));
        console.log('PASS repair action available on both editors after restart');
        const vault = await expandVaultDetails(owner, 'Tasks');
        await vault.getByText('Local version history', { exact: true }).click();
        await owner.getByRole('button', { name: 'Share branch history', exact: true }).click();
        await expect(owner.getByText('Versions available for repair · 3', { exact: true })).toBeVisible();
        console.log('PASS owner prepared three versions from local vault history');
        await selectMeshTab(owner, 'Settings');
        const repair = async (expected: number) => {
            await Promise.all(pages.map(page => repairButton(page).click()));
            await Promise.all(pages.map(page => expect(page.getByText(
                'Versions restored · ' + (page === guest ? expected : 0), { exact: true }
            )).toBeVisible({ timeout: 65_000 })));
        };
        await repair(3);
        await repair(0);
        console.log('PASS repeated repair from both settings panels added no versions');
        await reopen(guest, password, 'Travel');
        await openSyncPanel(guest);
        await guest.locator('summary').filter({ hasText: 'Local version history' }).click();
        await expect(guest.getByText('Saved versions · 4', { exact: true })).toBeVisible();
        await expect(guest.getByText('Versions waiting for ancestors · 0', { exact: true })).toBeVisible();
        await expect(guest.getByText('Complete branches · 1', { exact: true })).toBeVisible();
        console.log('PASS three missing KDBX versions restored from settings, current edit retained after unlock');
    } finally {
        await Promise.all(browsers.map(browser => browser.close()));
    }
});
