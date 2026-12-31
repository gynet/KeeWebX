import { expect, type Locator, type Page } from '@playwright/test';
import { isApplePlatform } from '../../core/ui/src/keyboard-shortcuts';

/** Emulated phones and the test runner can have different command modifiers. */
export async function pressCommand(page: Page, key: string) {
    const platform = await page.evaluate(() => navigator.platform);
    await page.keyboard.press((isApplePlatform(platform) ? 'Meta+' : 'Control+') + key);
}

export async function openMeshFromExtensions(page: Page) {
    await activateVaultUtility(page, 'Extensions');
    await page.getByRole('button', { name: 'Mesh', exact: true }).filter({ visible: true }).click();
    await expect(page.getByRole('main', { name: 'Mesh', exact: true })).toBeVisible();
}

/** Return from a Mesh page opened through Extensions in an unlocked vault. */
export async function backFromSyncPanel(page: Page) {
    await page.getByRole('button', { name: 'Back to extensions', exact: true }).click();
    await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
}

export const vaultSummary = (page: Page) => page.locator('.list__vault button.vault-p2p');
export const vaultReceipts = (page: Page) => page.locator('.list__vault dialog.vault-mesh-panel');

export async function openVaultReceipts(page: Page) {
    const dialog = vaultReceipts(page);
    await expect(dialog).toBeHidden();
    await vaultSummary(page).click();
    await expect(dialog).toBeVisible();
    return dialog;
}

export async function closeVaultReceipts(page: Page) {
    const dialog = vaultReceipts(page);
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
}

export async function selectMeshTab(page: Page, name: 'Devices' | 'Vaults' | 'Settings') {
    const mesh = page.getByRole('main', { name: 'Mesh', exact: true });
    const tab = mesh.getByRole('tab', { name, exact: true });
    if (await tab.getAttribute('aria-selected') !== 'true') await tab.click();
    const panel = mesh.getByRole('tabpanel', { name, exact: true });
    await expect(panel).toBeVisible();
    return panel;
}

/** Pairing Back belongs to the setup card. The Mesh header has its own Back. */
export function meshSetup(page: Page) {
    const setup = page.locator('.device-sync__setup');
    const button = (name: string) => setup.getByRole('button', { name, exact: true });
    const add = button('Add device');
    const scan = setup.getByRole('button', { name: /^(Scan QR code|Take a QR photo|Open invitation)$/ });
    const confirm = button('Codes match. Connect');
    const show = button('Show QR code');
    const back = button('Back');
    const join = button('Join existing network');
    const picker = setup.locator('input[type=file]:not([capture])');
    async function invite(touch = false) {
        for (const control of [add, show]) {
            if (touch) await control.tap();
            else await control.click();
        }
    }
    return { setup, add, confirm, show, scan, back, join, picker, invite };
}

/** Call only after verifying the two comparison codes match. */
export async function confirmMeshPair(first: Page, second: Page) {
    const a = meshSetup(first);
    const b = meshSetup(second);
    const counts = await Promise.all([first, second].map(page => page.locator('.device-sync__peer').count()));
    await expect(a.confirm).toBeEnabled();
    await expect(b.confirm).toBeEnabled();
    await a.confirm.click();
    await expect(a.setup.getByText('Waiting for the other device to confirm…', { exact: true })).toBeVisible();
    await Promise.all([first, second].map((page, index) =>
        expect(page.locator('.device-sync__peer')).toHaveCount(counts[index])));
    await b.confirm.click();
}

export async function expectMemberInvite(page: Page) {
    const { setup, add, show, scan, back } = meshSetup(page);
    await expect(add).toBeEnabled();
    await add.click();
    await expect(page.getByRole('button', {
        name: /^(Create network|Join existing network|Headless backup node|Connect browser|Add Headless|Invite device|Show Connect QR instead|Scan browser QR)/,
        includeHidden: true
    })).toHaveCount(0);
    await expect(setup.getByText('The network owner must approve new devices.')).toBeVisible();
    await expect(setup.getByText('Only the owner can add Headless or a Connect browser.')).toBeVisible();
    await expect(show).toBeEnabled();
    await expect(scan).toBeEnabled();
    await expect(setup.getByRole('button', { name: 'Choose QR photo or file' })).toBeEnabled();
    await back.click();
    await expect(add).toBeVisible();
}

async function ensureExpanded(toggle: Locator) {
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
}

export async function expandVaultDetails(page: Page, name: string) {
    const panel = await selectMeshTab(page, 'Vaults');
    const vault = panel.getByRole('region', { name, exact: true });
    await ensureExpanded(vault.getByRole('button', { name: 'Vault settings', exact: true }));
    return vault;
}

type DeviceSection = 'Mesh members' | 'Local backups' | 'Linked devices';

/** Scope actions to one list even when a local link shares a member's name. */
export async function expandMembers(page: Page, name: DeviceSection = 'Mesh members') {
    const panel = await selectMeshTab(page, 'Devices');
    const section = panel.getByRole('region', { name, exact: true });
    const heading = section.getByRole('button', { name, exact: true });
    await expect(heading).toBeVisible({ timeout: 15000 });
    await ensureExpanded(heading);
    return section;
}

export async function expandDeviceOptions(page: Page, name?: string, section?: DeviceSection) {
    const devices = await expandMembers(page, section);
    // Playwright enforces a single matching peer if its reported name is still arriving.
    const toggle = devices.getByRole('button', name === undefined
        ? { name: /^Device options for / } : { name: 'Device options for ' + name, exact: true });
    await ensureExpanded(toggle);
}

/** Follow the visible application controls on desktop, phone and the locked start screen. */
export async function activateVaultUtility(page: Page, name: string, options: { touch?: boolean; browseName?: string; start?: boolean } = {}) {
    // Wait for the requested surface: unlock/demo loading may still show Start's Settings.
    if (options.start) await expect(page.locator('.start')).toBeVisible();
    else await expect(page.locator('.vault')).toBeAttached({ timeout: 30_000 });
    const closeEntryActions = page.getByRole('group', { name: 'Entry actions', exact: true })
        .getByRole('button', { name: 'Close actions', exact: true });
    if (await closeEntryActions.isVisible()) {
        if (options.touch) await closeEntryActions.tap(); else await closeEntryActions.click();
    }
    const action = page.getByRole('button', { name, exact: true }).filter({ visible: true });
    const browse = page.getByRole('button', { name: options.browseName ?? 'Browse vault', exact: true });
    const reveal = page.locator('.mobile-toolbar__reveal');
    const menu = page.locator('.mobile-toolbar > .entry-more > button');
    await expect.poll(async () => await action.isVisible() || await browse.isVisible() || await reveal.isVisible() || await menu.isVisible()).toBe(true);
    // Revealing the mobile toolbar may already expose the requested action.
    // Only open More or Browse if the control is still hidden afterwards.
    if (!await action.isVisible() && await reveal.isVisible()) {
        if (options.touch) await reveal.tap(); else await reveal.click();
        await expect(menu).toBeVisible();
    }
    if (!await action.isVisible()) {
        const closeActions = page.getByRole('group', { name: 'Entry actions', exact: true })
            .getByRole('button', { name: 'Close actions', exact: true });
        if (await closeActions.isVisible()) {
            if (options.touch) await closeActions.tap(); else await closeActions.click();
        }
        const menuAction = page.locator('.mobile-toolbar .entry-more__panel').getByRole('button', { name, exact: true, includeHidden: true });
        const launcher = await menu.isVisible() && await menuAction.count() ? menu : browse;
        if (options.touch) await launcher.tap(); else await launcher.click();
    }
    await expect(action).toHaveCount(1);
    if (options.touch) await action.tap();
    else if (page.context().browser()?.browserType().name() === 'firefox' &&
        await action.evaluate(button => !!button.closest('.side__foot'))) {
        // Firefox can report a bottom-edge click without delivering native pointer
        // events. Use the footer button's real keyboard activation in that driver.
        await action.focus();
        await expect(action).toBeFocused();
        await action.press('Enter');
    } else await action.click();
}

export async function expectNoThemeShortcut(page: Page) {
    const theme = { name: 'Theme', exact: true, includeHidden: true };
    await expect(page.getByRole('button', theme)).toHaveCount(0);
    await expect(page.getByRole('dialog', theme)).toHaveCount(0);
}

export async function openThemeSettings(page: Page, options: { start?: boolean; touch?: boolean } = {}) {
    await activateVaultUtility(page, 'Settings', options);
    const appearance = page.getByRole('tabpanel', { name: 'Appearance', exact: true });
    await expect(appearance).toBeVisible();
    await expectNoThemeShortcut(page);
    return appearance.getByRole('combobox', { name: 'Theme', exact: true });
}

export function workspaceThemePicker(page: Page) {
    return page.getByRole('combobox', { name: 'Vault workspace theme', exact: true });
}

export async function selectWorkspaceTheme(page: Page, value: string) {
    const picker = workspaceThemePicker(page);
    await picker.selectOption(value);
    // Official choices are only selected after verification and installation succeed.
    await expect(picker).toHaveValue(value);
}

export async function openStartAutoSave(page: Page) {
    await activateVaultUtility(page, 'Settings', { start: true });
    await page.getByRole('tab', { name: 'Saving and content', exact: true }).click();
    return page.getByRole('combobox', { name: 'Auto-save and sync', exact: true });
}
