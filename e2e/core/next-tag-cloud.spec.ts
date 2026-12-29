import { expect, test, type Page } from '@playwright/test';
import { compactTagLimit } from '../../core/ui/src/tag-index';

test.use({ serviceWorkers: 'block' });

async function openTags(page: Page, width: number, height = width < 760 ? 720 : 900) {
    await page.setViewportSize({ width, height });
    await page.goto('/next.html?demo=1');
    await expect(page.locator('.entry-row').first()).toBeVisible();
    if (width < 760) await page.getByRole('button', { name: 'Browse vault', exact: true }).click();
    return page.getByRole('region', { name: 'Tags', exact: true });
}

for (const width of [320, 1280]) {
    test(`tag search keeps a rare selection available after collapsing at ${width}px`, async ({ page }) => {
        const tags = await openTags(page, width, 720);
        const heading = page.getByRole('heading', { name: 'Groups', exact: true });
        const groups = page.locator('#vault-sidebar-content .side__section-header').filter({ has: heading });
        await expect(heading).toBeVisible();
        await expect(groups.getByRole('button', { name: 'Manage groups', exact: true })).toHaveText('Manage');
        const chips = tags.locator('button.tag');
        await expect(chips).toHaveCount(compactTagLimit);
        // The six demo tags fit above the desktop toolbar. A narrow drawer may need to scroll.
        if (width === 320) await chips.last().scrollIntoViewIfNeeded();
        await expect(chips.last()).toBeInViewport({ ratio: 1 });
        const popular = await tags.locator('.tag-cloud__name').allTextContents();
        const all = tags.getByRole('button', { name: 'All tags', exact: true });
        await all.click();
        const search = tags.getByRole('searchbox');
        const rare = (await tags.locator('.tag-cloud__name').allTextContents()).find(name => !popular.includes(name))!;
        expect(rare).toBeTruthy();
        const top = (await search.boundingBox())!.y;
        await chips.last().scrollIntoViewIfNeeded();
        await expect(search).toBeInViewport({ ratio: 1 });
        await search.focus();
        await search.fill('no-such-tag-in-the-demo');
        await expect(tags.getByRole('status')).toHaveText('No matching tags');
        expect((await search.boundingBox())!.y).toBeCloseTo(top, 0);
        await search.press('Escape');
        await expect(search).toHaveValue('');
        await search.fill(rare.toUpperCase());
        const result = tags.getByRole('button', { name: rare, exact: true });
        const count = Number(await result.locator('.tag-cloud__count').innerText());
        expect(count).toBeGreaterThan(0);
        await result.click();
        await expect(page.locator('.entry-row')).toHaveCount(count);
        if (width < 760) await page.getByRole('button', { name: 'Browse vault', exact: true }).click();
        await tags.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(all).toBeFocused();
        await expect(chips).toHaveCount(compactTagLimit);
        await expect(result).toHaveAttribute('aria-pressed', 'true');
        await result.click();
        await expect(page.locator('.entry-row')).toHaveCount(21);
    });
}

test('Default dark softens tag dots over a shared neutral base and restores light colors', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
    const labels = (await openTags(page, 1280)).locator('button.tag .tag__text');
    await expect(labels).toHaveCount(compactTagLimit);
    const colors = () => labels.evaluateAll(elements => elements.map(element => {
        const { backgroundColor, backgroundImage } = getComputedStyle(element);
        return { dot: getComputedStyle(element, '::before').backgroundColor, backgroundColor, backgroundImage };
    }));
    const light = await colors();
    expect(new Set(light.map(tag => tag.dot)).size).toBeGreaterThan(1);

    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-kx-palette', 'dark');
    const dark = await colors();
    expect(new Set(dark.map(tag => tag.dot)).size).toBeGreaterThan(1);
    const spread = (value: string) => {
        const channels = value.match(/\d+/g)!.map(Number);
        return Math.max(...channels) - Math.min(...channels);
    };
    for (const [index, tag] of dark.entries()) {
        expect(spread(tag.dot)).toBeGreaterThan(0);
        expect(spread(tag.dot)).toBeLessThan(spread(light[index].dot));
        expect(tag.backgroundColor).toBe(dark[0].backgroundColor);
        expect(tag.backgroundImage).toContain('radial-gradient');
    }
    expect(dark[0].backgroundImage).toContain('gradient');

    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.locator('html')).toHaveAttribute('data-kx-palette', 'light');
    expect(await colors()).toEqual(light);
});

test('glass tags use solid surfaces for higher contrast', async ({ page, browserName }) => {
    const tags = await openTags(page, 1280);
    const label = tags.locator('button.tag .tag__text').first();
    await expect(label).toHaveCSS('background-image', /gradient/);
    if (browserName === 'chromium') {
        await page.emulateMedia({ contrast: 'more' });
        await expect(label).toHaveCSS('background-image', 'none');
        await expect(label).toHaveCSS('backdrop-filter', 'none');
        await expect(label).toHaveCSS('box-shadow', 'none');
    }
});

for (const width of [320, 1280]) {
    test(`pin, reorder and unpin tags without filtering entries at ${width}px`, async ({ page }) => {
        const tags = await openTags(page, width);
        const action = (name: string) => tags.getByRole('button', { name, exact: true });
        const names = tags.locator('.tag-cloud__name');
        const compact = await names.allTextContents();
        await action('All tags').click();
        const [first, second] = (await names.allTextContents()).filter(name => !compact.includes(name));
        const before = (await action(first).boundingBox())!.width;
        await expect(action('Pin ' + first)).toHaveCount(0);
        await action('Edit').click();
        await action('Pin ' + first).click();
        await action('Pin ' + second).click();
        await expect(action('Unpin ' + first)).toBeVisible();
        const firstRow = tags.locator('.tag-cloud__row').first();
        const rowHeight = async () => (await firstRow.boundingBox())!.height;
        expect(await rowHeight()).toBe((await action('Unpin ' + first).boundingBox())!.height);
        await expect(names.first()).toHaveText(first);
        await expect(names.nth(1)).toHaveText(second);
        expect(await rowHeight()).toBe((await action('Move ' + first + ' up').boundingBox())!.height);
        await expect(action('Move ' + first + ' up')).toBeDisabled();
        await action('Move ' + second + ' up').click();
        await expect(names.first()).toHaveText(second);
        await expect(names.nth(1)).toHaveText(first);
        await action('Done').click();
        expect((await action(first).boundingBox())!.width).toBe(before);
        await expect(action(first).locator('svg')).toHaveCount(0);
        await expect(action(first).locator('.tag__text')).toHaveAttribute('data-pinned', 'true');
        await action('Close').click();
        await expect(names.first()).toHaveText(second);
        await expect(names.nth(1)).toHaveText(first);
        await expect(page.locator('.entry-row')).toHaveCount(21);
        await openTags(page, width);
        await expect(names.first()).toHaveText(second);
        await expect(names.nth(1)).toHaveText(first);
        await action('All tags').click();
        await action('Edit').click();
        await action('Unpin ' + second).click();
        await action('Done').click();
        await action('Close').click();
        await expect(names.first()).toHaveText(first);
        await expect(names).toHaveCount(compactTagLimit);
        await expect(tags.locator('button.tag[aria-pressed=true]')).toHaveCount(0);
        expect(await tags.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    });
}

test('at capacity the active tag stays accessible and unpinning frees a slot', async ({ page }) => {
    const tags = await openTags(page, 1280);
    const action = (name: string) => tags.getByRole('button', { name, exact: true });
    await action('All tags').click();
    const names = await tags.locator('.tag-cloud__name').allTextContents();
    const pins = names.slice(0, compactTagLimit);
    await action('Edit').click();
    for (const tag of pins) await action('Pin ' + tag).click();
    const extra = names[compactTagLimit];
    await expect(action('Pin ' + extra)).toBeDisabled();
    await action('Done').click();
    await action(extra).click();
    await action('Close').click();
    await expect(tags.locator('.tag-cloud__name')).toHaveText([...pins, extra]);
    await action('All tags').click();
    await action('Edit').click();
    await action('Unpin ' + pins[0]).click();
    await expect(action('Pin ' + extra)).toBeEnabled();
    await action('Pin ' + extra).click();
    await action('Done').click();
    await action('Close').click();
    await expect(tags.locator('.tag-cloud__name')).toHaveText([...pins.slice(1), extra]);
    await expect(action(extra)).toHaveAttribute('aria-pressed', 'true');
});
