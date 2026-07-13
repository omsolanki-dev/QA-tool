import { test, expect, Page } from '@playwright/test';
import { theSouledStoreLocators } from '../config/Locators';
import { config } from '../config/config';

async function dismissMembershipPopup(page: Page) {
  const dismissBtn = page.locator(theSouledStoreLocators.cart.popupDismissBtn);
  try {
    await dismissBtn.waitFor({ state: 'visible', timeout: 2000 });
    await dismissBtn.click();
    await dismissBtn.waitFor({ state: 'hidden', timeout: 2000 });
  } catch (e) {
    // Ignore if popup does not appear
  }
}

test.describe('Search and Product Browse Verification', () => {
  
  test('Product Search', async ({ page }) => {
    // FR-5
    // Users shall be able to enter a product search query.
    await page.goto(config.baseURL, { waitUntil: 'domcontentloaded' });
    const searchBox = page.locator(theSouledStoreLocators.nav.searchBox);
    await expect(searchBox).toBeVisible();
    await searchBox.fill(config.testData.searchItem);

    // Users shall be able to submit the search.
    await searchBox.press('Enter');

    // The system shall display matching search results.
    await expect(page).toHaveURL(/.*\/search.*/i);

    // The displayed products shall be relevant to the entered search query.
    const firstProductLink = page.locator(theSouledStoreLocators.search.productLink).first();
    await expect(firstProductLink).toBeVisible();
    await expect(firstProductLink).toContainText(config.testData.searchItem, { ignoreCase: true }); // displayed products relevant entered search query

    // The entered search query shall remain visible after the search.
    await expect(searchBox).toHaveValue(config.testData.searchItem);

    const productCards = page.locator(theSouledStoreLocators.search.productCards);
    await expect(productCards.first()).toContainText(config.testData.searchItem, { ignoreCase: true });
  });

});
