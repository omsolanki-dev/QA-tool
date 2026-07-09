import { config } from '../config/config';
import { theSouledStoreLocators } from '../config/Locators';
import { test, expect, Page } from '@playwright/test';

async function dismissMembershipPopup(page: Page) {
  const dismissBtn = page.locator(theSouledStoreLocators.cart.popupDismissBtn);
  try {
    await dismissBtn.waitFor({ state: 'visible', timeout: 2000 });
    await dismissBtn.click();
    await dismissBtn.waitFor({ state: 'hidden', timeout: 2000 });
  } catch (e) { /* Popup did not appear */ }
}

  test('Wishlist Operations', async ({ page }) => {
await page.goto(config.baseURL, { waitUntil: 'domcontentloaded' });
    await dismissMembershipPopup(page);

    // 1. Users shall be able to select the Wishlist heart icon from a product card or PDP.
    const searchBox = page.locator(theSouledStoreLocators.nav.searchBox);
    await expect(searchBox).toBeVisible();
    await searchBox.fill(config.testData.searchItem);
    await searchBox.press('Enter');
    await expect(page).toHaveURL(/.*\/search.*/i);

    const firstProduct = page.locator(theSouledStoreLocators.search.productLink).first();
    await expect(firstProduct).toBeVisible();
    await firstProduct.click();
    await expect(page).toHaveURL(/.*\/product\/.*/i);

    const wishlistHeartIcon = page.locator(theSouledStoreLocators.product.wishlistHeartIcon);
    await expect(wishlistHeartIcon).toBeVisible();
    await wishlistHeartIcon.click();

    // 2. The selected product shall be saved to the user's wishlist page.
    // 3. Accessing the Wishlist page shall display the added product.
    const wishlistIcon = page.locator(theSouledStoreLocators.nav.wishlistIcon);
    await expect(wishlistIcon).toBeVisible();
    await wishlistIcon.click();
    await expect(page).toHaveURL(/.*\/mywishlist.*/i);

    const wishlistPageTitle = page.locator(theSouledStoreLocators.wishlist.pageTitle);
    await expect(wishlistPageTitle).toBeVisible();
    await expect(wishlistPageTitle).toContainText('Wishlist');

    const wishlistItem = page.locator(theSouledStoreLocators.wishlist.itemContainer).first();
    await expect(wishlistItem).toBeVisible();

    // 4. Selecting the remove action from the Wishlist page shall immediately clear the product.
    const removeItemBtn = page.locator(theSouledStoreLocators.wishlist.removeItemBtn).first();
    await expect(removeItemBtn).toBeVisible();
    await removeItemBtn.click();

    const emptyWishlistText = page.locator(theSouledStoreLocators.wishlist.emptyWishlistText);
    await expect(emptyWishlistText).toBeVisible();
    await expect(emptyWishlistText).toContainText('wishlist is lonely');
});
