import { expect, type Locator } from '@playwright/test';

/** Check the visible geometry without Playwright moving the control first. */
export async function visibleCenter(control: Locator) {
    await expect(control).toBeInViewport({ ratio: 1 });
    const result = await control.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
        const hit = document.elementFromPoint(x, y);
        return { x, y, coveredBy: el.contains(hit) ? null : hit?.tagName ?? 'outside viewport' };
    });
    expect(result.coveredBy, String(control)).toBeNull();
    return result;
}

export async function tapVisibleCenter(control: Locator) {
    const { x, y } = await visibleCenter(control);
    await control.page().touchscreen.tap(x, y);
}
