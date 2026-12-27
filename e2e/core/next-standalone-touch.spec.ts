import { expect, test, type Locator, type Page } from '@playwright/test';
import { groupFixture, password } from './mobile-group-fixture';
import { selectMeshTab } from './vault-utilities';
import { tapVisibleCenter } from './touch-target';

test.use({ hasTouch: true, viewport: { width: 390, height: 420 }, serviceWorkers: 'block' });

async function launchInstalled(page: Page) {
    // iOS may report only navigator.standalone, even on a manifest launch.
    await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
    await page.goto('/index.html');
    await expect(page.locator('#open-demo')).toBeVisible();
}

async function expectStationaryDocument(page: Page) {
    expect(await page.evaluate(() => {
        const doc = document.scrollingElement!;
        const root = document.getElementById('root')!;
        return [window.scrollX, window.scrollY, doc.scrollHeight - doc.clientHeight, doc.scrollWidth - doc.clientWidth,
            root.scrollTop, root.scrollLeft];
    })).toEqual([0, 0, 0, 0, 0, 0]);
}

async function checkField(field: Locator) {
    await field.scrollIntoViewIfNeeded();
    await field.focus();
    await expect(field).toBeFocused();
    await expect(field).toBeInViewport();
    expect(await field.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
}

test('installed start screen scrolls inside the app and still reaches the last action', async ({ page }) => {
    await launchInstalled(page);
    const root = page.locator('#root');
    await expect(root).toHaveCSS('touch-action', 'pan-x pan-y');
    await expect(root).toHaveCSS('overscroll-behavior-y', 'none');
    await expect(page.locator('meta[name=viewport]')).toHaveAttribute('content', /maximum-scale=1, user-scalable=no/);
    const settings = page.getByRole('button', { name: 'Settings', exact: true });
    await settings.scrollIntoViewIfNeeded();
    await expect(settings).toBeInViewport();
    expect(await page.locator('.app-workspace__body').evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await expectStationaryDocument(page);
    await settings.tap();
    await expect(page.getByRole('button', { name: 'Reload app' })).toBeVisible();
    await expectStationaryDocument(page);
});

test('ordinary tabs keep native document scrolling', async ({ page }) => {
    await page.goto('/index.html');
    const settings = page.getByRole('button', { name: 'Settings', exact: true });
    await settings.scrollIntoViewIfNeeded();
    await expect(settings).toBeInViewport();
    expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
    await expect(page.locator('#root')).toHaveCSS('touch-action', 'auto');
    await expect(page.locator('meta[name=viewport]')).not.toHaveAttribute('content', /user-scalable=no|maximum-scale/);
});

test('leaving standalone mode restores browser zoom and removes WebKit gesture handlers', async ({ page }) => {
    // Drive a real MediaQueryList change without requiring an OS-level installation.
    await page.addInitScript(() => {
        const match = window.matchMedia.bind(window);
        window.matchMedia = query => match(query === '(display-mode: standalone)' ? '(max-width: 500px)' : query);
    });
    await page.goto('/next.html');
    await expect(page.locator('#open-demo')).toBeVisible();
    const allowed = () => page.evaluate(() => ['gesturestart', 'gesturechange', 'touchmove'].map(type =>
        document.body.dispatchEvent(new Event(type, { cancelable: true, bubbles: true }))));
    expect(await allowed()).toEqual([false, false, true]);
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(page.locator('meta[name=viewport]')).not.toHaveAttribute('content', /maximum-scale/);
    expect(await allowed()).toEqual([true, true, true]);
    await expect(page.locator('body')).toHaveCSS('position', 'static');
});

test('two-finger pinch changes browser scale only outside the installed app', async ({ browser, browserName }) => {
    test.skip(browserName !== 'chromium', 'Multi-touch input uses the Chromium DevTools Protocol.');
    for (const installed of [false, true]) {
        const page = await browser.newPage({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
        try {
            if (installed) await launchInstalled(page);
            else await page.goto('/index.html');
            await expect(page.locator('#open-demo')).toBeVisible();
            const scale = () => page.evaluate(() => window.visualViewport!.scale);
            expect(await scale()).toBeCloseTo(1);
            if (installed) {
                await page.touchscreen.tap(6, 10);
                await page.touchscreen.tap(6, 10);
            }
            const cdp = await page.context().newCDPSession(page);
            for (let offset = 30; offset <= 150; offset += 15) {
                await cdp.send('Input.dispatchTouchEvent', {
                    type: offset === 30 ? 'touchStart' : 'touchMove',
                    touchPoints: [{ id: 1, x: 195 - offset, y: 320 }, { id: 2, x: 195 + offset, y: 320 }]
                });
            }
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            if (installed) {
                await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
                expect(await scale()).toBeCloseTo(1);
                await expectStationaryDocument(page);
            } else {
                await expect.poll(scale).toBeGreaterThan(1);
            }
        } finally {
            await page.close();
        }
    }
});

test('vault scrolling stays in its pane across rotation and search', async ({ page, browserName }) => {
    await launchInstalled(page);
    const { bytes } = await groupFixture();
    await page.locator('#open-file-input').setInputFiles({
        name: 'team.kdbx', mimeType: 'application/octet-stream', buffer: bytes
    });
    await checkField(page.locator('#password'));
    await page.locator('#password').fill(password);
    await page.locator('#unlock').tap();
    const results = page.locator('.list__results');
    await expect(page.locator('.entry-row').first()).toBeVisible();
    await expect(results).toHaveCSS('overscroll-behavior-y', 'contain');
    await expect(page.locator('.mobile-toolbar__grip')).toHaveCSS('touch-action', 'none');
    if (browserName === 'chromium') {
        const cdp = await page.context().newCDPSession(page);
        const box = (await results.boundingBox())!;
        const point = (fraction: number) => ({ x: box.x + box.width / 2, y: box.y + fraction * box.height });
        const swipeUp = async () => {
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(0.85)] });
            for (const fraction of [0.7, 0.55, 0.4, 0.25, 0.1]) {
                await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(fraction)] });
            }
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        };
        await swipeUp();
        await expect.poll(() => results.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
        // A second swipe at the boundary must not transfer to the document.
        await results.evaluate(el => el.scrollTop = el.scrollHeight);
        await swipeUp();
        await expectStationaryDocument(page);
    }
    await page.locator('.entry-row').last().scrollIntoViewIfNeeded();
    expect(await results.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await expectStationaryDocument(page);
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(page.locator('.list__items')).toHaveCSS('overscroll-behavior-y', 'contain');
    await checkField(page.locator('#search'));
    await page.locator('#search').fill('Recovery account');
    await expect(page.locator('.entry-row')).toHaveCount(1);
    await expectStationaryDocument(page);
});

test('Mesh fields remain large enough to focus in portrait and landscape', async ({ page }) => {
    await launchInstalled(page);
    await page.getByRole('button', { name: 'Mesh', exact: true }).tap();
    const panel = await selectMeshTab(page, 'Settings');
    await panel.getByText('Advanced settings', { exact: true }).tap();
    const field = panel.getByLabel('Device discovery relays (wss://)');
    await checkField(field);
    await expectStationaryDocument(page);
    await page.setViewportSize({ width: 844, height: 390 });
    await checkField(field);
    await expectStationaryDocument(page);
    await tapVisibleCenter(page.getByRole('button', { name: 'Back', exact: true }));
    await expect(page.locator('#open-demo')).toBeVisible();
    await expectStationaryDocument(page);
});
