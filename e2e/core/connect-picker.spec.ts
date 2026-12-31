import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';

test.use({ hasTouch: true, viewport: { width: 320, height: 640 } });

// A local view fixture only. The real closed picker and signed sessions are covered by firefox.cjs.
for (const status of ['current', 'conflict', 'unknown']) {
    test('narrow Connect picker · ' + status, async ({ page }) => {
        await page.setContent('<meta name="viewport" content="width=device-width"><div id="choices"></div><output></output>');
        const directory = resolve(__dirname, '../../scripts/connect-beta');
        await page.addStyleTag({ path: resolve(directory, 'styles.css') });
        const code = execFileSync('bun', ['build', resolve(directory, 'picker.ts'), '--target=browser'], { encoding: 'utf8' });
        // Open the isolated fixture's shadow root for layout assertions and touch hit testing.
        await page.addScriptTag({ type: 'module', content: code + `
            const host = document.getElementById('choices');
            host.attachShadow = () => Element.prototype.attachShadow.call(host, { mode: 'open' });
            const picker = new LoginPicker();
            const sources = ['One', 'Two'].map(name => ({ provider: { name }, vaultName: name + ' vault' }));
            const account = { status: '${status}', username: 'long'.repeat(24), title: '<b>Account</b>',
                vaultName: sources[0].vaultName, sources, recommended: '${status}' === 'current' ? sources[0] : undefined };
            picker.render({ checking: false, accounts: [account] }, (group, row) => {
                if (group === account && sources.includes(row)) document.querySelector('output').textContent = row.provider.name;
                picker.clear();
            });
        ` });
        const picker = page.locator('#choices');
        await expect(picker.getByText('<b>Account</b>')).toBeVisible();
        await expect(picker.locator('b')).toHaveCount(0);
        const ready = status === 'current';
        await expect(picker.getByRole('button')).toHaveCount(ready ? 1 : 0);
        if (status === 'conflict') await expect(picker.locator('.warning')).toContainText('Conflicting');
        if (status === 'unknown') await expect(picker.locator('.review-note')).toContainText('which copy is newer');
        await picker.locator('summary').tap();
        await expect(page.locator('output')).toBeEmpty();
        const button = picker.getByRole('button', { name: /Two/ });
        expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await button.tap();
        await expect(page.locator('output')).toHaveText('Two');
        await expect(picker.locator('article')).toHaveCount(0);
    });
}
