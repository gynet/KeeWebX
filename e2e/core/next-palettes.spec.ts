import { test, expect } from '@playwright/test';
import { openThemeSettings, selectWorkspaceTheme, workspaceThemePicker } from './vault-utilities';

// Exercise the signed packs served alongside the app. Keep requests observable
// when the tests disconnect the catalog without taking the rest of the app offline.
test.use({ serviceWorkers: 'block' });

const packages = '**/official-packs/packages/*.kwx.json';
const palettes = [
    ['solarized', 'Solarized', '#002b36', '#fdf6e3'],
    ['blue', 'Blue', '#282c34', '#f3f7ff'],
    ['brown', 'Brown', '#342f2e', '#faf4ef'],
    ['terminal', 'Terminal', '#151b17', '#f1faf3'],
    ['contrast', 'High contrast', '#000000', '#ffffff']
] as const;

for (const width of [1280, 320]) test(`signed workspace palettes install on demand and persist at ${width}px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 900 });
    const downloads: string[] = [];
    await page.route(packages, route => {
        downloads.push(route.request().url());
        return route.continue();
    });
    await page.goto('/next.html');
    await page.locator('#open-demo').click();
    await expect(page.locator('.entry-row').first()).toBeVisible();
    const mode = await openThemeSettings(page);
    const picker = workspaceThemePicker(page);
    const workspace = page.locator('.community-workspace-theme');
    const back = page.getByRole('button', { name: 'Back to vault', exact: true });
    await expect(mode).toHaveValue('system');
    await expect(picker).toHaveValue('');
    for (const [id, name] of palettes) {
        await expect(picker.locator(`option[value="official.theme.${id}"]`)).toHaveText(name + ' · Install');
    }
    expect(downloads).toHaveLength(0);
    for (const [index, [id, name, dark, light]] of palettes.entries()) {
        await selectWorkspaceTheme(page, 'official.theme.' + id);
        await expect(picker.locator('option:checked')).toHaveText(name);
        expect(downloads).toHaveLength(index + 1);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await back.click();
        for (const colorScheme of ['dark', 'light'] as const) {
            await page.emulateMedia({ colorScheme });
            await expect(page.locator('html')).toHaveAttribute('data-kx-palette', colorScheme);
            await expect(workspace).toHaveCSS('--kx-bg', colorScheme === 'dark' ? dark : light);
        }
        await page.screenshot({ path: test.info().outputPath(`${id}-${width}.png`), animations: 'disabled' });
        await page.reload();
        await page.locator('#open-demo').click();
        await expect(workspace).toHaveCSS('--kx-bg', light);
        await openThemeSettings(page);
        await expect(picker).toHaveValue('official.theme.' + id);
        await expect(mode).toHaveValue('system');
    }
    // Explicit mode applies to the selected pair independently of the OS.
    await mode.selectOption('dark');
    await selectWorkspaceTheme(page, 'official.theme.brown');
    await back.click();
    await expect(workspace).toHaveCSS('--kx-bg', '#342f2e');
    await openThemeSettings(page);
    await mode.selectOption('light');
    await back.click();
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(workspace).toHaveCSS('--kx-bg', '#faf4ef');
    await openThemeSettings(page);
    await selectWorkspaceTheme(page, '');
    await back.click();
    await expect(workspace).toHaveCount(0);
    expect(downloads).toHaveLength(palettes.length);
    expect(new Set(downloads).size).toBe(palettes.length);
});

for (const [legacy, expectedId, expectedMode, color] of [
    [{ uiTheme: 'sd' }, 'solarized', 'dark', '#002b36'],
    [{ uiTheme: 'system', uiPalettePair: 'blue' }, 'blue', 'system', '#f3f7ff'],
    [{ appSettings: JSON.stringify({ theme: 'db' }) }, 'brown', 'dark', '#342f2e']
] as const) test(`a previous ${expectedId} preference migrates once and respects an opt-out`, async ({ page }) => {
    await page.addInitScript(values => {
        if (localStorage.getItem('fixtureInitialized')) return;
        localStorage.setItem('fixtureInitialized', '1');
        for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
    }, legacy);
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/next.html');
    await page.locator('#open-demo').click();
    const workspace = page.locator('.community-workspace-theme');
    await expect(workspace).toHaveCSS('--kx-bg', color);
    const mode = await openThemeSettings(page);
    await expect(mode).toHaveValue(expectedMode);
    await expect(workspaceThemePicker(page)).toHaveValue('official.theme.' + expectedId);
    expect(await page.evaluate(() => localStorage.getItem('uiTheme'))).toBe(expectedMode);
    if ('appSettings' in legacy) {
        expect(await page.evaluate(() => JSON.parse(localStorage.getItem('appSettings')!).theme)).toBe('db');
    }
    await selectWorkspaceTheme(page, '');
    await page.reload();
    await page.locator('#open-demo').click();
    await expect(page.locator('.entry-row').first()).toBeVisible();
    await openThemeSettings(page);
    await expect(workspaceThemePicker(page)).toHaveValue('');
    await expect(workspace).toHaveCount(0);
});

test('a failed migration keeps the previous preference until a verified download succeeds', async ({ page }) => {
    await page.addInitScript(() => {
        if (!localStorage.getItem('uiTheme')) localStorage.setItem('uiTheme', 'lt');
    });
    await page.route(packages, route => route.abort());
    const failure = page.waitForEvent('requestfailed', request => request.url().endsWith('.kwx.json'));
    await page.goto('/next.html');
    await failure;
    await page.locator('#open-demo').click();
    await expect(page.locator('.entry-row').first()).toBeVisible();
    const workspace = page.locator('.community-workspace-theme');
    await expect(workspace).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-kx-palette', 'light');
    expect(await page.evaluate(() => localStorage.getItem('uiTheme'))).toBe('lt');
    await page.unroute(packages);
    await page.reload();
    await page.locator('#open-demo').click();
    await expect(workspace).toHaveCSS('--kx-bg', '#f1faf3');
    expect(await page.evaluate(() => localStorage.getItem('uiTheme'))).toBe('light');
});
