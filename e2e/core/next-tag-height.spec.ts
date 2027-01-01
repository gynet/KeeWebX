import { expect, test } from '@playwright/test';
import * as kdbx from '../../core/db/lib';
import { argon2 } from '../../core/db/test/test-support/argon2';

test.use({ serviceWorkers: 'block' });

test('the Tags grip appears on hover or keyboard focus without moving the divider', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/next.html?demo=1');
    const divider = page.getByRole('separator', { name: 'Tags height', exact: true });
    await expect(divider).toBeVisible();
    const grip = () => divider.evaluate(el => getComputedStyle(el, '::after').opacity);
    const desktop = await page.evaluate(() => matchMedia('(hover: hover) and (pointer: fine)').matches);
    const box = (await divider.boundingBox())!;
    const leave = () => page.mouse.move(box.x + 5, box.y - 40);
    await leave();
    await expect.poll(grip).toBe(desktop ? '0' : '1');
    await page.mouse.move(box.x + 5, box.y + 2);
    await expect.poll(grip).toBe('1');
    expect(await divider.boundingBox()).toEqual(box);
    await page.mouse.down();
    await leave();
    await expect.poll(grip).toBe('1');
    await page.mouse.up();
    await page.mouse.move(box.x + box.width + 100, box.y);
    await expect.poll(grip).toBe(desktop ? '0' : '1');
    await divider.press('ArrowDown');
    await expect.poll(grip).toBe('1');
});

test('Tags height follows the divider, survives reload and temporarily clamps in short windows', async ({ page }) => {
    const desktop = { width: 1280, height: 900 };
    await page.setViewportSize(desktop);
    await page.goto('/next.html?demo=1');
    const divider = page.getByRole('separator', { name: 'Tags height', exact: true });
    const sidebar = page.getByRole('navigation', { name: 'Vault', exact: true });
    const availableHeight = () => divider.evaluate(el => window.innerHeight - el.getBoundingClientRect().bottom);
    const top = () => divider.evaluate(el => Math.round(el.getBoundingClientRect().top));
    await expect(divider).toHaveAttribute('aria-orientation', 'horizontal');
    await expect(divider).toHaveJSProperty('tabIndex', 0);
    const width = (await sidebar.boundingBox())!.width;
    const start = await top();
    const box = (await divider.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 32, y - 64, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => Math.abs((await top()) - (start - 64))).toBeLessThanOrEqual(1);
    expect((await sidebar.boundingBox())!.width).toBe(width);

    const moved = await top();
    await page.reload();
    await page.locator('#open-demo').click();
    await expect.poll(top).toBe(moved);
    await divider.press('ArrowUp');
    await expect.poll(top).toBeLessThan(moved);
    await divider.press('ArrowDown');
    await expect.poll(top).toBe(moved);
    await divider.press('Home');
    await expect(divider).toHaveAttribute('aria-valuenow', (await divider.getAttribute('aria-valuemin'))!);
    await expect.poll(top).toBeGreaterThan(moved);
    await divider.press('End');
    await expect(divider).toHaveAttribute('aria-valuenow', (await divider.getAttribute('aria-valuemax'))!);
    const largest = await availableHeight();
    await page.setViewportSize({ width: 1024, height: 480 });
    await expect.poll(availableHeight).toBeLessThan(largest);
    await expect(divider).toBeInViewport({ ratio: 1 });
    await expect(sidebar.locator('.side__foot')).toBeInViewport({ ratio: 1 });
    await page.setViewportSize(desktop);
    await expect.poll(availableHeight).toBe(largest);
    await divider.press('Enter');
    await expect.poll(top).toBe(start);
});

test('long lists scroll independently on wide layouts and the phone drawer keeps All tags without a divider', async ({ page }) => {
    kdbx.CryptoEngine.setArgon2Impl(argon2);
    const db = kdbx.Kdbx.create(new kdbx.Credentials(kdbx.ProtectedValue.fromString('sidebar')), 'Sidebar');
    for (let i = 0; i < 40; i++) {
        const entry = db.createEntry(db.createGroup(db.groups[0], `Folder ${i}`));
        entry.fields.set('Title', `Entry ${i}`);
        entry.tags = [`long-tag-name-for-the-sidebar-${i}`];
    }
    await page.setViewportSize({ width: 1024, height: 660 });
    await page.goto('/next.html');
    await page.locator('#open-file-input').setInputFiles({
        name: 'sidebar.kdbx', mimeType: 'application/octet-stream', buffer: Buffer.from(await db.save())
    });
    await page.locator('#password').fill('sidebar');
    await page.locator('#unlock').click();
    const tags = page.getByRole('region', { name: 'Tags', exact: true });
    const all = tags.getByRole('button', { name: 'All tags', exact: true });
    const lastGroup = page.getByRole('button', { name: 'Folder 39', exact: true });
    const divider = page.getByRole('separator', { name: 'Tags height', exact: true });
    await expect(all).toBeInViewport({ ratio: 1 });
    await all.click();
    await lastGroup.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await tags.locator('button.tag').last().scrollIntoViewIfNeeded();
    await expect(lastGroup).toBeInViewport({ ratio: 0.98 });
    await expect(divider).toBeInViewport({ ratio: 1 });
    await expect(tags.getByRole('searchbox')).toBeInViewport({ ratio: 1 });
    await tags.getByRole('button', { name: 'Close', exact: true }).click();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Browse vault', exact: true }).click();
    await expect(divider).toBeHidden();
    await all.click();
    await tags.getByRole('searchbox').fill('sidebar-39');
    await expect(tags.locator('button.tag')).toHaveCount(1);
    await expect(tags.locator('button.tag')).toContainText('long-tag-name-for-the-sidebar-39');
});

test.describe('touch navigation', () => {
    test.use({ hasTouch: true });
    test('tablet drag survives rotation, phone swipes only scroll and reset restores the default', async ({ page, browserName }) => {
        test.skip(browserName !== 'chromium', 'Native touch injection requires Chromium CDP.');
        const portrait = { width: 820, height: 1180 };
        await page.setViewportSize(portrait);
        await page.goto('/next.html?demo=1');
        const divider = page.getByRole('separator', { name: 'Tags height', exact: true });
        const height = async () => Number(await divider.getAttribute('aria-valuenow'));
        await expect.poll(height).toBeGreaterThan(0);
        expect(await divider.evaluate(el => getComputedStyle(el, '::after').opacity)).toBe('1');
        const initial = await height();
        const touch = await page.context().newCDPSession(page);
        const swipeUp = async (x: number, y: number, distance: number) => {
            await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
            for (let i = 1; i <= 5; i++) {
                await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - distance * i / 5 }] });
            }
            await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        };
        const box = (await divider.boundingBox())!;
        await swipeUp(box.x + box.width / 2, box.y + box.height / 2, 80);
        await expect.poll(height).toBe(initial + 80);
        await page.setViewportSize({ width: 1180, height: 820 });
        await expect(divider).toBeInViewport({ ratio: 1 });
        await expect.poll(height).toBe(initial + 80);

        await page.setViewportSize({ width: 390, height: 480 });
        const browse = page.getByRole('button', { name: 'Browse vault', exact: true });
        await browse.tap();
        await expect(browse).toHaveAttribute('aria-expanded', 'true');
        await expect(divider).toHaveCount(0);
        const drawer = page.locator('#vault-sidebar-content');
        await expect(drawer).toBeInViewport({ ratio: 0.99 });
        const start = (await drawer.boundingBox())!;
        await swipeUp(start.x + start.width / 2, start.y + start.height - 20, 140);
        await expect.poll(() => drawer.evaluate(e => e.scrollTop)).toBeGreaterThan(0);
        await page.setViewportSize(portrait);
        await expect.poll(height).toBe(initial + 80);
        await page.getByRole('button', { name: 'Reset tags height', exact: true }).tap();
        await expect.poll(height).toBe(initial);
        await expect(divider).toBeFocused();
    });
});

test('an invalid preference and blocked storage still allow resizing and reset', async ({ page }) => {
    await page.addInitScript(() => {
        const get = Storage.prototype.getItem;
        const put = Storage.prototype.setItem;
        const remove = Storage.prototype.removeItem;
        Storage.prototype.getItem = function (key) {
            return key.endsWith('sidebarTagsHeight') ? 'invalid' : get.call(this, key);
        };
        Storage.prototype.setItem = function (key, value) {
            if (key.endsWith('sidebarTagsHeight')) throw new Error('storage denied');
            put.call(this, key, value);
        };
        Storage.prototype.removeItem = function (key) {
            if (key.endsWith('sidebarTagsHeight')) throw new Error('storage denied');
            remove.call(this, key);
        };
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/next.html?demo=1');
    const divider = page.getByRole('separator', { name: 'Tags height', exact: true });
    const height = async () => Number(await divider.getAttribute('aria-valuenow'));
    await expect.poll(height).toBeGreaterThan(0);
    const initial = await height();
    await divider.press('ArrowDown');
    await expect.poll(height).toBe(initial - 10);
    await divider.dblclick();
    await expect.poll(height).toBe(initial);
    await expect(page.getByRole('button', { name: 'Reset tags height' })).toHaveCount(0);
});
