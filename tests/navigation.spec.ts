import { test, expect } from '@playwright/test';
import { theSouledStoreLocators } from '../config/Locators';
import { config } from '../config/config';

test.describe('Navigation and Homepage Verification', () => {
  test('Homepage Brand Identity', async ({ page }) => {
  // FR-1
await page.goto(config.baseURL);
await page.waitForLoadState('domcontentloaded');
await page.waitForLoadState('networkidle');

await expect(page).toHaveURL(config.baseURL);

const brandLogo = page.getByRole('img', { name: /brand logo/i });
await expect(brandLogo).toBeVisible();

const primaryNav = page.getByRole('navigation');
await expect(primaryNav).toBeVisible();
});
});