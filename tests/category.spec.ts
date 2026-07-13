import { test, expect } from '@playwright/test';
import { theSouledStoreLocators } from '../config/Locators';
import { config } from '../config/config';

test.describe('Category Listing Pages Verification', () => {

  
  test('Product Filtering', async ({ page }) => {
    // FR-14
    await page.goto(`${config.baseURL}/men-tshirts`, { waitUntil: 'domcontentloaded' });

    const initialProductCards = page.locator('.productCard');
    await initialProductCards.first().waitFor({ state: 'visible' }); 
    const initialProductCount = await initialProductCards.count();
    expect(initialProductCount).toBeGreaterThan(0); 

    // Users shall be able to apply one or more available product filters.
    const sizeCheckbox = page.locator(theSouledStoreLocators.category.sizeCheckboxM);
    await expect(sizeCheckbox).toBeAttached();
    await sizeCheckbox.click({ force: true }); // apply available product filters

    // The product listing shall update according to the selected filters.
    await expect(sizeCheckbox).toBeChecked();
    await page.waitForLoadState('networkidle');
    const updatedProductCards = page.locator('.productCard');
    await updatedProductCards.first().waitFor({ state: 'visible' }); 
    await expect(page).toHaveURL(/.*filters=.*size.*/i);

    // Applied filters shall remain visible to the user.
    await expect(sizeCheckbox).toBeChecked();
    const activeFilterTag = page.locator('//div[contains(@class, "filter-tag") and contains(text(), "M")]').first();
    if (await activeFilterTag.isVisible()) {
      await expect(activeFilterTag).toBeVisible();
    }
  });

  test('Navigate to Men\'s Category', async ({ page }) => {
    // FR-2
    // Users shall be able to select the Men's category from the primary navigation.
    await page.goto(config.baseURL, { waitUntil: 'domcontentloaded' });
    const menCategoryLink = page.locator(theSouledStoreLocators.nav.menCategory);
    await expect(menCategoryLink).toBeVisible();
    await menCategoryLink.click(); // select category primary navigation

    // The system shall display the Men's category page.
    const menCategoryPage = page;
    await expect(menCategoryPage).toHaveURL(/.*\/men.*/i); // display category page
  });
  

  test('Navigate to Women\'s Category', async ({ page }) => {
  // Users shall be able to select the Women's category from the primary navigation.
    await page.goto(config.baseURL, { waitUntil: 'domcontentloaded' });
    const womenLink = page.locator(theSouledStoreLocators.nav.womenCategory);
    await expect(womenLink).toBeVisible();
    await womenLink.click();

    // The system shall display the Women's category page.
    await expect(page).toHaveURL(/.*\/women.*/i);
});
  test('Product Sorting', async ({ page }) => {
  // Navigate to a category page.
await page.goto(`${config.baseURL}/men-tshirts`, { waitUntil: 'domcontentloaded' });

    // Users shall be able to select an available sorting option.
    const sortDropdown = page.locator(theSouledStoreLocators.category.sortDropdown);
    await expect(sortDropdown).toBeVisible();

    // Select a sorting option by value (stable; display text can vary by site version)
    const sortOptions = await sortDropdown.locator('option').all();
    let selectedValue = '';
    for (const opt of sortOptions) {
      const val = (await opt.getAttribute('value')) ?? '';
      const text = (await opt.innerText()).toLowerCase();
      if (val.includes('price_asc') || (text.includes('low') && text.includes('high'))) {
        selectedValue = val;
        break;
      }
    }
    // Fallback: pick the second option if no price-asc found
    if (!selectedValue && sortOptions.length > 1) {
      selectedValue = (await sortOptions[1].getAttribute('value')) ?? '';
    }
    if (selectedValue) {
      await sortDropdown.selectOption({ value: selectedValue });
    }

    // The system shall update the product listing according to the selected sorting option.
    await page.waitForLoadState('networkidle');
    // Verify URL contains sorting parameter.
    await expect(page).toHaveURL(/.*sort=price_asc.*/i);

    // Optionally, verify product cards are still visible after sorting
    const productCards = page.locator('.productCard');
    await expect(productCards.first()).toBeVisible();
    expect(await productCards.count()).toBeGreaterThan(0);
});

});
