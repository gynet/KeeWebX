/** Capture the compiled New interface using only the bundled demo vault.
 * SCREENSHOT_URL defaults to http://localhost:8112/next.html.
 * SCREENSHOT_SOURCE_SHA identifies the build when capturing release documentation.
 * SCREENSHOT_DIR selects the destination; screenshots are never generated from mocks.
 */
import { chromium, expect } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

const appUrl = process.env.SCREENSHOT_URL || 'http://localhost:8112/next.html';
const output = resolve(process.env.SCREENSHOT_DIR || resolve(import.meta.dir, '../screenshots'));
const browser = await chromium.launch({ headless: true });
const sourceSha = process.env.SCREENSHOT_SOURCE_SHA;
const captures: {
    file: string; width: number; height: number; theme: string; screen: string;
    sourceSha?: string; sha256: string; toolbarDefault?: string; toolbar?: Record<string, number>;
}[] = [];
await mkdir(output, { recursive: true });
try {
    for (const mode of ['light', 'dark'] as const) {
        for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
            const phone = viewport.width < 600;
            const context = await browser.newContext({ viewport, deviceScaleFactor: phone ? 3 : 1, colorScheme: mode, locale: 'en-US' });
            await context.addInitScript(mode => {
                localStorage.setItem('uiTheme', mode);
                localStorage.setItem('appSettings', JSON.stringify({ locale: 'en-US', tagStyle: 'cloud', idleMinutes: 0 }));
            }, mode);
            const page = await context.newPage();
            const errors: string[] = [];
            page.on('pageerror', error => errors.push(error.message));
            await page.goto(appUrl);
            await expect(page.locator('#open-demo')).toBeVisible();
            await page.evaluate(() => document.fonts.ready);
            const capture = async (file: string, screen: string) => {
                await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
                const toolbar = phone && screen === 'demo-entry' ? await page.locator('.mobile-toolbar').evaluate(el => {
                    const { x, y, width, height, bottom } = el.getBoundingClientRect();
                    return { x, y, width, height, bottom, viewport: innerHeight };
                }) : undefined;
                if (toolbar) expect(toolbar.bottom).toBe(toolbar.viewport);
                const png = await page.screenshot({ path: resolve(output, file), animations: 'disabled', scale: 'css' });
                captures.push({ file, ...viewport, theme: mode, screen, sourceSha,
                    ...(toolbar && { toolbarDefault: 'bottom-visible', toolbar }),
                    sha256: createHash('sha256').update(png).digest('hex') });
            };
            await capture(`new-start-${phone ? 'phone' : 'desktop'}-${mode}.png`, 'start');
            // Use the real extension controls so the demo toolbar includes the Mesh shortcut.
            const meshPath = await page.locator('#open-mesh svg path').getAttribute('d');
            expect(meshPath).toBeTruthy();
            await page.locator('#open-extensions').click();
            const mesh = page.getByRole('region', { name: 'Built-in extensions' })
                .getByRole('button', { name: 'Mesh', exact: true });
            await expect(mesh).toBeVisible();
            if (phone) await capture(`mesh-extensions-${mode}.png`, 'extensions');
            await mesh.click();
            await page.getByRole('checkbox', { name: 'Enable device sync', exact: true }).check();
            await page.getByRole('button', { name: 'Back to extensions', exact: true }).click();
            await page.locator('.settings__titlebar button').click();
            await page.locator('#open-demo').click();
            const entry = page.locator('.entry-row').filter({ hasText: 'GitHub' }).first();
            await expect(entry).toBeVisible();
            await entry.click();
            await expect(page.locator('#entry-title')).toContainText('GitHub');
            await page.evaluate(() => document.fonts.ready);
            const file = mode === 'light' ? (phone ? 'phone-demo.png' : 'colorful-tags.png')
                : `new-${phone ? 'phone' : 'desktop'}-dark.png`;
            const shortcut = page.locator('.mobile-toolbar #open-mesh');
            await expect(shortcut).toBeInViewport({ ratio: 1 });
            await expect(shortcut.locator('svg path')).toHaveAttribute('d', meshPath!);
            await capture(file, 'demo-entry');
            if (phone) {
                const file = `mesh-toolbar-${mode}.png`;
                const png = await page.locator('.mobile-toolbar').screenshot({ path: resolve(output, file), animations: 'disabled' });
                captures.push({ file, width: png.readUInt32BE(16), height: png.readUInt32BE(20),
                    theme: mode, screen: 'toolbar', sourceSha, sha256: createHash('sha256').update(png).digest('hex') });
            }
            expect(errors).toEqual([]);
            await context.close();
        }
    }
    const response = await fetch(new URL('js/next.js', appUrl));
    if (!response.ok) throw new Error('Could not fingerprint the compiled New bundle');
    const sha256 = createHash('sha256').update(new Uint8Array(await response.arrayBuffer())).digest('hex');
    const manifest = { sourceSha, bundleSha256: sha256, capturedAt: new Date().toISOString(),
        fixture: 'Bundled demo vault, GitHub entry, Mesh enabled without pairing',
        realUserData: false, applicationHttpMocks: false, captures };
    await writeFile(resolve(output, 'capture-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    console.log(`Captured ${captures.length} screenshots from the compiled demo interface.`);
} finally { await browser.close(); }
