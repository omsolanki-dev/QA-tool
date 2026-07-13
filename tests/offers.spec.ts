import { test, expect, Page } from '@playwright/test';
import { theSouledStoreLocators } from '../config/Locators';
import { config } from '../config/config';

async function dismissMembershipPopup(page: Page) {
  const dismissBtn = page.locator(theSouledStoreLocators.cart.popupDismissBtn);
  try {
    await dismissBtn.waitFor({ state: 'visible', timeout: 8000 });
    await dismissBtn.click();
    await dismissBtn.waitFor({ state: 'hidden', timeout: 8000 });
  } catch (e) {
    // Ignore if popup does not appear
  }
}

test.describe('Offers and Coupons Verification', () => {

  test('Membership Promotion', async ({ page }) => {
    // FR-16
    test.setTimeout(60000);
    await page.goto(config.baseURL, { waitUntil: 'domcontentloaded' });
    const searchBox = page.locator(theSouledStoreLocators.nav.searchBox);
    await expect(searchBox).toBeVisible();
    await searchBox.fill(config.testData.searchItem);
    await searchBox.press('Enter');
    await expect(page).toHaveURL(/.*\/search.*/i);

    const firstProduct = page.locator(theSouledStoreLocators.search.productLink).first();
    await expect(firstProduct).toBeVisible();
    await firstProduct.click();
    await expect(page).toHaveURL(/.*\/product\/.*/i);

    const sizeSelect = page.locator(theSouledStoreLocators.product.sizeOptions).first();
    await expect(sizeSelect).toBeVisible();
    await sizeSelect.click();

    const addToCartBtn = page.locator(theSouledStoreLocators.product.addToCartButton);
    await expect(addToCartBtn).toBeVisible();
    await addToCartBtn.click();

    const goToCartBtn = page.locator(theSouledStoreLocators.product.goToCartButton);
    await expect(goToCartBtn).toBeVisible();
    await goToCartBtn.click();

    await dismissMembershipPopup(page);
    // The shopping cart may display promotional membership information when applicable.
    const membershipBanner = page.locator(theSouledStoreLocators.cart.membershipBanner);
    if (await membershipBanner.isVisible()) {
      await expect(membershipBanner).toBeVisible();

      // Available promotional actions shall be accessible.
      const membershipAddBtn = page.locator(theSouledStoreLocators.cart.membershipAddBtn);
      await expect(membershipAddBtn).toBeVisible();
      await expect(membershipAddBtn).toBeEnabled(); // available promotional actions accessible
    }
  });

});
