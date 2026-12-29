import { expect, test, type Locator } from '@playwright/test';
import { openThemeSettings, selectWorkspaceTheme } from './vault-utilities';

test.use({ serviceWorkers: 'block' });

function backgroundAlpha(color: string) {
    // CSSOM serializes alpha as either the fourth rgba() component or a slash component.
    if (color === 'transparent') return 0;
    const part = color.split('/')[1] ?? color.split(',')[3];
    if (!part) return 1;
    return parseFloat(part) / (part.includes('%') ? 100 : 1);
}

type Material = 'light' | 'dark' | 'solid';

async function checkPanel(panel: Locator, material: Material, layer: 'pane' | 'mobile' | 'overlay' = 'pane') {
    await expect(panel).toBeInViewport({ ratio: 0.99 });
    const { color, image, filter } = await panel.evaluate((element, mobile) => {
        const style = getComputedStyle(element);
        // Blurring the container itself would change the containing block for fixed descendants.
        const blurred = mobile ? getComputedStyle(element, '::before') : style;
        return {
            color: style.backgroundColor,
            image: style.backgroundImage,
            filter: blurred.getPropertyValue('backdrop-filter') || blurred.getPropertyValue('-webkit-backdrop-filter')
        };
    }, layer === 'mobile');
    const alpha = backgroundAlpha(color);
    if (material === 'solid') expect(alpha, String(panel)).toBe(1);
    else expect(alpha, String(panel)).toBeCloseTo(0.90, 2);
    // Layered backgrounds may serialize as "none, none" when the sheen is disabled.
    if (material !== 'light') expect(image, String(panel)).toMatch(/^none(?:,\s*none)*$/);
    else if (layer === 'pane') expect(image, String(panel)).toContain('gradient(');
    if (material === 'solid' || layer === 'pane') expect(filter, String(panel)).toBe('none');
    else expect(parseFloat(/blur\(([\d.]+)/.exec(filter)?.[1] ?? '0'), String(panel)).toBeGreaterThan(0);
}

for (const width of [320, 1280]) {
    for (const mode of ['light', 'dark', 'more contrast'] as const) {
        test(`Vault panels and overlays at ${width}px in ${mode}`, async ({ page, browserName }) => {
            const solid = mode === 'more contrast';
            test.skip(solid && browserName !== 'chromium', 'Contrast emulation is verified on Chromium');
            await page.setViewportSize({ width, height: 740 });
            const colorScheme = solid ? (width === 320 ? 'light' : 'dark') : mode;
            await page.emulateMedia({ colorScheme, contrast: solid ? 'more' : undefined, reducedMotion: 'reduce' });
            await page.goto('/next.html');
            await expect(page.locator('html')).toHaveAttribute('data-kx-theme', colorScheme);
            let material: Material = solid ? 'solid' : mode;
            const canvas = material === 'light' ? /gradient\(/ : 'none';
            await expect(page.locator('.start:visible')).toHaveCSS('background-image', canvas);
            await page.locator('#open-demo').click();
            const button = (name: string) => page.getByRole('button', { name, exact: true });
            const sidebar = page.getByRole('navigation', { name: 'Vault', exact: true });
            const entries = page.getByRole('region', { name: 'Entries', exact: true });
            await checkPanel(entries, material);
            await expect(page.locator('.vault:visible')).toHaveCSS('background-image', canvas);
            if (width === 320) {
                await checkPanel(page.getByRole('group', { name: 'Vault tools' }), material, 'mobile');
                await button('Browse vault').click();
                await checkPanel(sidebar, material, 'mobile');
                await page.keyboard.press('Escape');
                await expect(sidebar).toBeHidden();
                await button('Database actions').click();
                const menu = page.getByRole('group', { name: 'Database actions' });
                await checkPanel(menu, material, 'overlay');
                await button('Close actions').click();
                await expect(menu).toBeHidden();
            } else {
                await checkPanel(sidebar, material);
                await page.locator('.entry-row').first().click();
                await checkPanel(page.locator('main.detail'), material);
            }
            await button('Password generator').press('Enter');
            const dialog = page.getByRole('dialog', { name: 'Generate password' });
            await checkPanel(dialog, material, 'overlay');
            const title = dialog.getByRole('heading', { name: 'Generate password', exact: true });
            await expect(title).toBeFocused();
            await expect(title).toHaveCSS('outline-style', 'none');
            await page.keyboard.press('Tab');
            const close = button('Close generator');
            await expect(close.and(page.locator(':focus-visible'))).toBeFocused();
            await expect(close).not.toHaveCSS('outline-width', '0px');
            await page.keyboard.press('Enter');
            await expect(dialog).toBeHidden();
            await openThemeSettings(page);
            await checkPanel(page.locator('main.settings'), material);
            if (mode === 'dark') {
                await selectWorkspaceTheme(page, 'official.theme.solarized');
                // Only the workspace changes. Settings keeps the trusted app material.
                await checkPanel(page.locator('main.settings'), material);
                material = 'solid';
            }
            await button('Back to vault').click();
            await checkPanel(entries, material);
        });
    }
}
