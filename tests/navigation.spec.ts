import { test, expect } from '@playwright/test';
import { theSouledStoreLocators } from '../config/Locators';
import { config } from '../config/config';

test.describe('Navigation and Homepage Verification', () => {
  test('Homepage Brand Identity', async ({ page }) => {
  // The homepage shall load completely.
await page.goto(config.baseURL, { waitUntil: 'domcontentloaded' });

    // The brand logo shall be visible.
    const logo = page.locator(theSouledStoreLocators.nav.logo);
    await expect(logo).toBeVisible();

    // Selecting the brand logo shall navigate users to the homepage.
    await logo.click();
    await expect(page).toHaveURL(config.baseURL); // Verify navigation to base URL after clicking logo

    // The primary navigation shall provide access to the Men and Women shopping categories.
    const menCategory = page.locator(theSouledStoreLocators.nav.menCategory);
    await expect(menCategory).toBeVisible();
    const womenCategory = page.locator(theSouledStoreLocators.nav.womenCategory);
    await expect(womenCategory).toBeVisible();
});

  
  test('Social Media Navigation', async ({ page }) => {
  // Users shall be able to select the Instagram social media link.
    await page.goto(config.baseURL, { waitUntil: 'domcontentloaded' });
    const instagramLink = page.locator(theSouledStoreLocators.footer.instagramLink).first();
    await expect(instagramLink).toBeVisible();
    await instagramLink.scrollIntoViewIfNeeded();

    // The system shall open the official Instagram page of The Souled Store.
    const [popup] = await Promise.all([
      page.waitForEvent('popup'),
      instagramLink.click(),
    ]);
    await expect(popup).toHaveURL(/.*instagram\.com.*/i);
});

});
