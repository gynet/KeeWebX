import { test, expect, type Page } from '@playwright/test';
import * as kdbx from '../../core/db/lib';
import { argon2 } from '../../core/db/test/test-support/argon2';
import { activateVaultUtility, pressCommand } from './vault-utilities';
import { vaultChoices, vaultPicker } from './vault-picker';

const password = 'Disposable toolbar fixture';
let source: Buffer;
test.beforeAll(async () => {
    kdbx.CryptoEngine.setArgon2Impl(argon2);
    const db = kdbx.Kdbx.create(new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)), 'Toolbar');
    db.header.kdfParameters!.set('M', kdbx.VarDictionary.ValueType.UInt64, kdbx.Int64.from(32 * 1024));
    db.header.kdfParameters!.set('I', kdbx.VarDictionary.ValueType.UInt64, kdbx.Int64.from(2));
    for (const title of ['Alpha account', 'Bravo account', 'Charlie account', 'Delta account', 'Echo account', 'Foxtrot account']) {
        const entry = db.createEntry(db.groups[0]);
        entry.fields.set('Title', title);
        entry.fields.set('UserName', 'fixture@example.test');
        entry.fields.set('Password', kdbx.ProtectedValue.fromString('toolbar-secret'));
        if (title.startsWith('Alpha')) entry.bgColor = '#ff8888';
    }
    source = Buffer.from(await db.save());
});
async function unlock(page: Page) {
    await page.locator('#open-file-input').setInputFiles({ name: 'Toolbar.kdbx', mimeType: 'application/octet-stream', buffer: source });
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    await expect(page.locator('.entry-row')).toHaveCount(6);
}
for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 1280, height: 800 }]) {
    test(`compact toolbar and live controls at ${viewport.width}px`, async ({ page }, info) => {
        await page.setViewportSize(viewport);
        await page.goto('/next.html'); await unlock(page);
        const controls = page.locator('.entry-list-controls');
        await expect(vaultPicker(page)).toHaveCount(0);
        await expect(controls.getByRole('button', { name: 'Password generator', exact: true })).toHaveCount(0);
        const measurements = await page.evaluate(() => {
            const bounds = (element: Element) => { const { x, y, width, height, bottom } = element.getBoundingClientRect(); return { x, y, width, height, bottom }; };
            const controls = document.querySelector('.entry-list-controls')!;
            return {
                toolbar: bounds(controls),
                rows: [...document.querySelectorAll('.entry-row')].map(bounds),
                targets: [...controls.querySelectorAll('input, select, button, summary')].filter(element => element.checkVisibility()).map(element => ({ label: element.getAttribute('aria-label') || element.textContent, ...bounds(element) })),
                listScroll: document.querySelector('.list')!.scrollTop,
                overflow: document.documentElement.scrollWidth > innerWidth
            };
        });
        expect(measurements.toolbar.height).toBeLessThanOrEqual(195);
        expect(measurements.listScroll).toBe(0);
        expect(measurements.overflow).toBe(false);
        expect(measurements.rows[2].bottom).toBeLessThan(viewport.height);
        for (const target of measurements.targets) {
            expect(target.height, target.label || '').toBeGreaterThanOrEqual(44);
            expect(target.width, target.label || '').toBeGreaterThanOrEqual(44);
            expect(target.x + target.width).toBeLessThanOrEqual(viewport.width);
        }
        await info.attach('toolbar-measurements', { body: JSON.stringify(measurements, null, 2), contentType: 'application/json' });
        await page.screenshot({ path: info.outputPath(`toolbar-${viewport.width}.png`) });
        await page.locator('#search').fill('Bravo');
        await expect(page.locator('.entry-row__title')).toHaveText(['Bravo account']);
        await page.locator('#search').fill('');
        const mobile = viewport.width <= 760;
        const toggle = page.locator('.search-options > summary');
        if (mobile) {
            expect(measurements.toolbar.height).toBeLessThanOrEqual(116);
            await expect(page.locator('.entry-sort')).toBeHidden();
            await toggle.click();
        }
        await page.getByRole('combobox', { name: 'Sort entries', exact: true }).selectOption('-title');
        await expect(page.locator('.entry-row__title').first()).toHaveText('Foxtrot account');
        await page.getByRole('combobox', { name: 'Filter by color', exact: true }).selectOption('red');
        await expect(page.locator('.entry-row__title')).toHaveText(['Alpha account']);
        await page.getByRole('combobox', { name: 'Filter by color', exact: true }).selectOption('');
        if (mobile) {
            await expect(page.locator('.search-options').getByLabel('Passwords', { exact: true })).toBeHidden();
            await page.locator('.search-options__fields > summary').click();
        } else await toggle.click();
        await page.locator('#search').fill('toolbar-secret');
        await expect(page.locator('.entry-row')).toHaveCount(0);
        await page.locator('.search-options').getByLabel('Passwords', { exact: true }).check();
        await expect(page.locator('.entry-row')).toHaveCount(6);
        await page.locator('.search-options').getByRole('button', { name: 'Reset search and filters', exact: true }).click();
        await expect(page.locator('#search')).toHaveValue('');
        await expect(page.locator('.search-options').getByLabel('Passwords', { exact: true })).not.toBeChecked();
        await page.locator('.search-options > summary').click();
        await page.getByRole('button', { name: 'Entry templates…', exact: true }).click();
        await page.getByRole('dialog', { name: 'Entry templates', exact: true }).getByRole('button', { name: 'Close', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Entry templates…', exact: true })).toBeFocused();
        await page.getByRole('button', { name: 'New entry', exact: true }).click();
        await expect(page.locator('.entry-editor')).toBeVisible();
        await page.locator('.entry-editor').getByRole('button', { name: 'Cancel', exact: true }).click();
        const tools = viewport.width < 760
            ? page.getByRole('group', { name: 'Vault tools', exact: true })
            : page.getByRole('navigation', { name: 'Vault', exact: true });
        const generator = tools.getByRole('button', { name: 'Password generator', exact: true });
        await expect(generator).toHaveCount(1);
        expect((await generator.boundingBox())!.height).toBeGreaterThanOrEqual(viewport.width < 760 ? 44 : 36);
        await generator.click();
        await expect(page.getByRole('dialog', { name: 'Generate password', exact: true })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
    });
}

test('320px toolbar fits two-line search options and template labels', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/next.html'); await unlock(page);
    const controls = page.locator('.entry-list-controls');
    const targets = [
        controls.locator('.search-options > summary'),
        controls.getByRole('button', { name: 'Entry templates…', exact: true })
    ];
    // Force the same word breaks as a wide fallback font without depending on installed fonts.
    for (const target of targets) {
        await target.evaluate(element => { element.style.wordSpacing = '5em'; });
    }
    expect((await controls.boundingBox())!.height).toBeLessThanOrEqual(116);
    for (const target of targets) {
        expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        expect(await target.evaluate(el => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true);
    }
});

test('multiple vaults expose scope and retain visible rows on the shortest phone', async ({ page }, info) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/next.html'); await unlock(page);
    await activateVaultUtility(page, 'Open another vault');
    const dialog = page.getByRole('dialog', { name: 'Open another vault', exact: true });
    await dialog.locator('#open-file-input').setInputFiles({ name: 'Second.kdbx', mimeType: 'application/octet-stream', buffer: source });
    await dialog.locator('#password').fill(password); await dialog.locator('#unlock').click();
    await expect(dialog).toHaveCount(0);
    const filter = vaultPicker(page);
    await expect(filter).toHaveText('All open vaults');
    await filter.click();
    const picker = page.getByRole('dialog', { name: 'Open vaults', exact: true });
    await expect(picker).toBeVisible();
    const sheet = (await picker.boundingBox())!;
    expect(sheet.y + sheet.height).toBeCloseTo(568, 0);
    await page.screenshot({ path: info.outputPath('vault-picker-mobile.png') });
    await expect(vaultChoices(page).first()).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await expect(filter).toBeFocused();
    await expect(page.getByRole('combobox', { name: 'New entry vault', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'New entry', exact: true })).toBeDisabled();
    const first = (await page.locator('.entry-row').first().boundingBox())!;
    expect(first.y + first.height).toBeLessThan(568);
    expect(await page.locator('.list').evaluate(element => element.scrollTop)).toBe(0);
    await page.screenshot({ path: info.outputPath('toolbar-multiple-320.png') });
    const results = page.locator('.list__results');
    const search = page.locator('#search');
    const options = page.locator('.search-options > summary');
    const positions = async () => Promise.all([search, options].map(async control => (await control.boundingBox())!.y));
    const initial = await positions();
    const last = page.locator('.entry-row').last();
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport({ ratio: 0.99 });
    expect(await results.evaluate(el => el.scrollTop)).toBeGreaterThan(100);
    expect(await positions()).toEqual(initial);
    await search.fill('account');
    await expect.poll(() => results.evaluate(el => el.scrollTop)).toBe(0);
    await expect(page.locator('.entry-row').first()).toBeInViewport({ ratio: 0.99 });
    await search.fill('');
    await options.click();
    await page.locator('.search-options__fields > summary').click();
    await page.locator('.search-options').getByLabel('Passwords', { exact: true }).check();
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport({ ratio: 0.99 });
    await options.click();
    await filter.press('ArrowDown');
    await expect(vaultChoices(page).first()).toBeFocused();
    await page.keyboard.press('End');
    await expect(vaultChoices(page).last()).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(filter).toHaveText('Second.kdbx');
    await expect(page.locator('.entry-row')).toHaveCount(6);
    await expect(page.getByRole('combobox', { name: 'New entry vault', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'New entry', exact: true })).toBeEnabled();

    // An open sheet becomes a popover on a wider display without changing scope.
    await filter.click();
    await expect(vaultChoices(page).last()).toHaveAttribute('aria-pressed', 'true');
    await page.setViewportSize({ width: 1024, height: 768 });
    await expect.poll(async () => (await picker.boundingBox())!.width).toBeLessThan(512);
    await expect.poll(async () => Math.abs((await picker.boundingBox())!.x - (await filter.boundingBox())!.x)).toBeLessThan(1);
    const title = (await filter.boundingBox())!;
    const menu = (await picker.boundingBox())!;
    expect(menu.y).toBeGreaterThanOrEqual(title.y + title.height);
    expect(menu.x + menu.width).toBeLessThanOrEqual(1024);
    await page.screenshot({ path: info.outputPath('vault-picker-tablet.png') });
    await page.mouse.click(2, 2);
    await expect(picker).toHaveCount(0);
    await expect(filter).toBeFocused();
    await expect(filter).toHaveText('Second.kdbx');
});

test('sidebar generator respects configured restrictions', async ({ page }) => {
    await page.route(url => url.pathname === '/toolbar-policy.json', route => route.fulfill({ json: { settings: { canOpenGenerator: false } } }));
    await page.goto('/next.html?config=/toolbar-policy.json'); await unlock(page);
    for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 800 });
        const tools = width === 390
            ? page.getByRole('group', { name: 'Vault tools', exact: true })
            : page.getByRole('navigation', { name: 'Vault', exact: true });
        await expect(tools).toBeVisible();
        await expect(page.getByRole('button', { name: 'Password generator', exact: true, includeHidden: true })).toHaveCount(0);
        await page.locator('body').click({ position: { x: 1, y: 1 } });
        await pressCommand(page, 'g');
        await expect(page.getByRole('dialog')).toHaveCount(0);
    }
});
