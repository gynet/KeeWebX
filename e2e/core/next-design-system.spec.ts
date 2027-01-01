import { expect, test, type Locator, type Page } from '@playwright/test';
import { openThemeSettings } from './vault-utilities';

test.use({ serviceWorkers: 'block', reducedMotion: 'reduce' });

async function surface(locator: Locator) {
    return locator.evaluate(element => {
        const style = getComputedStyle(element);
        return [style.backgroundColor, style.borderColor, style.borderRadius, style.color];
    });
}

async function fits(page: Page) {
    const overflow = await page.locator('.start__side:visible, .settings:visible, .kx-card:visible, .kx-segments:visible')
        .evaluateAll(elements => elements.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className));
    expect(overflow).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

for (const width of [320, 1280]) {
    test(`Default surfaces and controls follow system appearance at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: width === 320 ? 568 : 800 });
        await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
        await page.goto('/next.html');
        const root = page.locator('html');
        const start = page.locator('.start__actions');
        const icon = start.locator('.kx-icon-tile').first();
        await expect(root).toHaveAttribute('data-kx-theme', 'light');
        await expect(start).toBeVisible();
        const light = await surface(start);
        await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
        await expect(root).toHaveAttribute('data-kx-theme', 'dark');
        const dark = await surface(start);
        expect(dark[0]).not.toEqual(light[0]);
        expect(dark[2]).toEqual(light[2]);
        const tile = await surface(icon);
        await fits(page);

        const meshPath = await page.locator('#open-mesh svg path').getAttribute('d');
        expect(meshPath).toBeTruthy();
        await expect(page.getByRole('button', { name: 'Set up Mesh', exact: true }).locator('.kx-icon-tile svg path'))
            .toHaveAttribute('d', meshPath!);
        await page.getByRole('button', { name: 'Extensions', exact: true }).click();
        const installed = page.getByRole('region', { name: 'Built-in extensions' });
        const row = installed.getByRole('button').first();
        await expect(row).toBeVisible();
        expect(await surface(row.locator('.kx-icon-tile'))).toEqual(tile);
        await expect(row.locator('.kx-action-row__meta')).toHaveText(/^v\d+\./);
        const card = width === 320 ? installed.locator('.kx-card') : row;
        expect((await surface(card)).slice(0, 3)).toEqual(dark.slice(0, 3));
        await fits(page);
        const listing = installed.getByRole('button', { name: 'Mesh', exact: true });
        await expect(listing.locator('.kx-icon-tile svg path')).toHaveAttribute('d', meshPath!);
        await listing.click();
        const switchControl = page.getByRole('checkbox', { name: 'Enable device sync', exact: true });
        await expect(switchControl).toBeVisible();
        await expect(switchControl).toHaveCSS('transition-duration', '0s');
        const tabs = page.getByRole('tablist');
        const active = tabs.getByRole('tab', { selected: true });
        await expect(active).toHaveAccessibleName('Devices');
        await expect(active).toHaveCSS('background-color', dark[0]);
        const directoryTab = await surface(active);
        await fits(page);
        await page.getByRole('button', { name: 'Back to extensions', exact: true }).click();
        await expect(listing).toBeFocused();
        await page.locator('.settings__titlebar button').click();
        await page.getByRole('button', { name: 'Mesh', exact: true }).click();
        await expect(active).toHaveAccessibleName('Devices');
        expect(await surface(active)).toEqual(directoryTab);
        await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
        await expect(active).toHaveCSS('background-color', light[0]);
        await active.press('End');
        await expect(active).toBeFocused();
        await expect(active).toHaveAccessibleName('Settings');
        await expect(tabs.locator('[tabindex="0"]')).toHaveCount(1);
        for (const tab of await tabs.getByRole('tab').all()) {
            expect((await tab.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        }
        await fits(page);
    });
}

test('native settings pickers keep a single indicator and full touch target', async ({ page, browserName }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/next.html');
    const picker = await openThemeSettings(page, { start: true });
    const indicator = page.locator('.kx-select').filter({
        has: page.getByRole('combobox', { name: 'Theme', exact: true })
    }).locator('svg');
    await expect(picker).toHaveCSS('appearance', 'none');
    await expect(indicator).toHaveCSS('pointer-events', 'none');
    await expect(indicator).toBeVisible();
    expect((await picker.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await fits(page);
    if (browserName === 'chromium') {
        await page.emulateMedia({ forcedColors: 'active' });
        await expect(picker).toHaveCSS('appearance', 'auto');
        await expect(indicator).toBeHidden();
        await fits(page);
    }
});

test('navigation and vault group glyphs stay aligned when opening the phone drawer', async ({ page }) => {
    await page.goto('/next.html');
    await page.locator('#open-demo').click();
    for (const width of [1280, 320]) {
        await page.setViewportSize({ width, height: 760 });
        if (width === 320) await page.getByRole('button', { name: 'Browse vault', exact: true }).click();
        const side = page.getByRole('navigation', { name: 'Vault', exact: true });
        const glyph = side.getByRole('button', { name: 'All items', exact: true }).locator('.kx-nav-icon');
        await expect(glyph).toBeVisible();
        const groupIcons = side.locator('.group-icon .kx-nav-icon');
        await expect(groupIcons.first()).toBeVisible();
        const size = await glyph.evaluate(el => getComputedStyle(el).width);
        for (const icon of await groupIcons.all()) {
            await expect(icon).toHaveCSS('width', size);
            await expect(icon).toHaveCSS('height', size);
            await expect(icon.locator('svg, img')).toBeVisible();
        }
        await expect(side.locator('.group-icon svg[stroke="currentColor"]').first()).toBeVisible();
    }
});
