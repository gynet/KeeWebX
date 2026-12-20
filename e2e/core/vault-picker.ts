import { expect, type Page } from '@playwright/test';

export const vaultPicker = (page: Page) => page.locator('.vault-picker__trigger');
export const vaultChoices = (page: Page) => page.locator('dialog.vault-picker .vault-picker__option');

export async function pickVault(page: Page, label: string) {
    const trigger = vaultPicker(page);
    await trigger.click();
    await vaultChoices(page).filter({ hasText: label }).click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
}
