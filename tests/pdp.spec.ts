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

test.describe('Product Detail Page Verification', () => {

  test('Product Size Selection', async ({ page }) => {
  // Available product sizes shall be displayed.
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

    // Users shall be able to select one available size.
    await sizeSelect.click();

    // The selected size shall remain highlighted or selected.
    const isSelected = await sizeSelect.evaluate(el => {
      const hasClass = (item: any) => /selected|active|current/i.test(item.className || '');
      const li = el.closest('li');
      return hasClass(el) || (el.parentElement ? hasClass(el.parentElement) : false) || (li ? hasClass(li) : false);
    });
    expect(isSelected).toBeTruthy();
  // FR-7
await expect(sizeSelect).toHaveClass(/selected|active/);
});

  test('Product Detail Page', async ({ page }) => {
  // Users shall be able to select a product from the search results.
    await page.goto(config.baseURL, { waitUntil: 'domcontentloaded' });
    const searchBox = page.locator(theSouledStoreLocators.nav.searchBox);
    await expect(searchBox).toBeVisible();
    await searchBox.fill(config.testData.searchItem);
    await searchBox.press('Enter');
    await expect(page).toHaveURL(/.*\/search.*/i);

    const firstProduct = page.locator(theSouledStoreLocators.search.productLink).first();
    await expect(firstProduct).toBeVisible();
    await firstProduct.click();

    // The system shall display the corresponding Product Detail Page (PDP).
    await expect(page).toHaveURL(/.*\/product\/.*/i);

    // Product information shall be visible.
    const productTitle = page.locator(theSouledStoreLocators.product.title);
    await expect(productTitle).toBeVisible();
  // FR-6
const buyNowBtn = page.locator(theSouledStoreLocators.product.buyNowButton);
    await expect(buyNowBtn).toBeVisible();
});
  test('Product Image Gallery', async ({ page }) => {
  // 1. Users shall open a Product Detail Page.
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

    // 2. Multiple product images shall be displayed.
    const mainImage = page.locator(theSouledStoreLocators.product.mainImage);
    await expect(mainImage).toBeVisible();

    const thumbnailImages = page.locator(theSouledStoreLocators.product.thumbnailImages);
    await expect(await thumbnailImages.count()).toBeGreaterThan(1);

    // 3. Selecting a thumbnail shall update the main product image.
    const initialMainImageSrc = await mainImage.getAttribute('src');
    const secondThumbnail = thumbnailImages.nth(1); // Select the second thumbnail
    await expect(secondThumbnail).toBeVisible();
    const secondThumbnailSrc = await secondThumbnail.getAttribute('src'); // Get src of the thumbnail to click
    await secondThumbnail.click();

    // Wait for the main image's src attribute to change
    // Use a web-first assertion to wait for the attribute to be different
    await expect(mainImage).not.toHaveAttribute('src', initialMainImageSrc || '', { timeout: 10000 });

    // Verify that the main image's src has indeed changed
    const updatedMainImageSrc = await mainImage.getAttribute('src');
    expect(updatedMainImageSrc).not.toEqual(initialMainImageSrc);
});

 
});
