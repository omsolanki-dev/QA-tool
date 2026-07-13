import { test, expect, Page } from '@playwright/test';
import { theSouledStoreLocators } from '../config/Locators';
import { config } from '../config/config';

async function dismissMembershipPopup(page: Page) {
  const dismissBtn = page.locator(theSouledStoreLocators.cart.popupDismissBtn);
  try {
    // Wait for the popup to become visible (up to 5 seconds)
    await dismissBtn.waitFor({ state: 'visible', timeout: 5000 });
    await dismissBtn.click();
    // Wait for the popup to disappear
    await dismissBtn.waitFor({ state: 'hidden', timeout: 5000 });
  } catch (e) {
    // Ignore timeout error if popup does not appear
  }
}

test.describe('Shopping Cart Operations', () => {

  test('Add Product to Cart', async ({ page }) => {
  // Users shall be able to select an available product.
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
    const productTitle = page.locator(theSouledStoreLocators.product.title);
    await expect(productTitle).toBeVisible();
    const sizeSelect = page.locator(theSouledStoreLocators.product.sizeOptions).first();
    await expect(sizeSelect).toBeVisible();
    await sizeSelect.click();

    // Users shall be able to add the product to the cart.
    const addToCartBtn = page.locator(theSouledStoreLocators.product.addToCartButton);
    await expect(addToCartBtn).toBeVisible();
    await addToCartBtn.click();

    // The system shall confirm that the product has been successfully added.
    const goToCartBtn = page.locator(theSouledStoreLocators.product.goToCartButton);
    await expect(goToCartBtn).toBeVisible();
  // TODO: Manual implementation required for FR-09
});

  test('Empty Shopping Cart', async ({ page }) => {
  // Users shall be able to access the shopping cart.
    await page.goto(`${config.baseURL}/cart`, { waitUntil: 'domcontentloaded' });
    await dismissMembershipPopup(page);

    // The system shall display an appropriate empty cart message.
    const emptyCartText = page.locator(theSouledStoreLocators.cart.emptyCartText);
    await expect(emptyCartText).toBeVisible();
    await expect(emptyCartText).toContainText('Your shopping cart is empty');

    // The cart page shall provide actions to continue shopping and log in.
    const continueShoppingBtn = page.locator(theSouledStoreLocators.cart.continueShoppingBtn);
    await expect(continueShoppingBtn).toBeVisible();
    const loginBtn = page.locator(theSouledStoreLocators.cart.loginBtn);
    await expect(loginBtn).toBeVisible();
});

  test('Remove Product from Cart', async ({ page }) => {
    // FR-12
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

    const productTitle = page.locator(theSouledStoreLocators.product.title);
    await expect(productTitle).toBeVisible();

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
    // Replaced hard wait with waiting for the item container to be visible
    const itemContainer = page.locator(theSouledStoreLocators.cart.itemContainer);
    await expect(itemContainer).toBeVisible();

    const confirmRemoveYesBtn = page.locator(theSouledStoreLocators.cart.confirmRemoveYes).first();
    const emptyCartText = page.locator(theSouledStoreLocators.cart.emptyCartText);

    const allRemoveBtns = page.locator(theSouledStoreLocators.cart.removeBtn);
    await allRemoveBtns.first().waitFor({ state: 'visible', timeout: 15000 });
    let itemCount = await allRemoveBtns.count();
    while (itemCount > 0) {
      const firstRemoveBtn = allRemoveBtns.first();

      // Users shall be able to remove products from the cart.
      let dialogVisible = false;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await firstRemoveBtn.click({ timeout: 4000 });
          await confirmRemoveYesBtn.waitFor({ state: 'visible', timeout: 3000 });
          dialogVisible = true;
          break;
        } catch (err) {
          await dismissMembershipPopup(page);
        }
      }

      if (dialogVisible) {
        // If confirmation is required, the system shall complete the removal after confirmation.
        let yesClicked = false;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            await confirmRemoveYesBtn.click({ timeout: 3000 }); // confirmation required system complete removal after
            await confirmRemoveYesBtn.waitFor({ state: 'hidden', timeout: 5000 });
            yesClicked = true;
            break;
          } catch (e) {
            // Retry clicking Yes if it was a hydration miss
          }
        }
        if (!yesClicked) {
          try {
            await confirmRemoveYesBtn.click({ force: true });
            await confirmRemoveYesBtn.waitFor({ state: 'hidden', timeout: 5000 });
          } catch (e: any) {
            console.error('Confirmation click failed:', e.message || e);
          }
        }
      }

      // The shopping cart shall update immediately after removal.
      await expect(allRemoveBtns).toHaveCount(itemCount - 1, { timeout: 15000 });
      itemCount = await allRemoveBtns.count();
    }

    // If no products remain, the system shall display the empty cart state.
    await expect(emptyCartText).toBeVisible();
    await expect(emptyCartText).toContainText('Your shopping cart is empty');
    await expect(confirmRemoveYesBtn).toBeHidden();
  });

  test('Cart Item Quantity', async ({ page }) => {
    // FR-11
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
    const productTitle = page.locator(theSouledStoreLocators.product.title);
    await expect(productTitle).toBeVisible();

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

    // The shopping cart shall display the current quantity of each item.
    const itemQuantityDisplay = page.locator(theSouledStoreLocators.cart.itemQuantity);
    await expect(itemQuantityDisplay).toBeVisible();
    await expect(itemQuantityDisplay).toBeEnabled();

    // Users shall be able to modify the quantity of eligible products.
    const quantityOptionSelector = page.locator(theSouledStoreLocators.cart.quantityOption);
    await expect(quantityOptionSelector).toBeVisible();

    let quantityClicked = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await quantityOptionSelector.click({ timeout: 4000 }); // modify quantity eligible products
        quantityClicked = true;
        break;
      } catch (err) {
        await dismissMembershipPopup(page);
      }
    }
    if (!quantityClicked) {
      await quantityOptionSelector.click({ force: true });
    }

    const newQuantityValue = '2';
    const quantityOptionToSelect = page.locator(theSouledStoreLocators.cart.quantityOptionValue.replace('{VALUE}', newQuantityValue));
    await expect(quantityOptionToSelect).toBeVisible();

    let optionClicked = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await quantityOptionToSelect.click({ timeout: 4000 });
        optionClicked = true;
        break;
      } catch (err) {
        await dismissMembershipPopup(page);
      }
    }
    if (!optionClicked) {
      await quantityOptionToSelect.click({ force: true });
    }

    // The updated quantity shall be reflected in the shopping cart.
    await expect(itemQuantityDisplay).toContainText(`Qty: ${newQuantityValue}`);
    await expect(quantityOptionSelector).toBeEnabled();
  });

  test('Cart Item Listing', async ({ page }) => {
    // FR-10
    // Products added to the shopping cart shall remain available during the active session.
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
    const productTitleLocator = page.locator(theSouledStoreLocators.product.title);
    await expect(productTitleLocator).toBeVisible();
    const productTitleText = await productTitleLocator.textContent();

    const sizeSelect = page.locator(theSouledStoreLocators.product.sizeOptions).first();
    await expect(sizeSelect).toBeVisible();
    await sizeSelect.click();
    const selectedSizeText = await sizeSelect.textContent();

    const addToCartBtn = page.locator(theSouledStoreLocators.product.addToCartButton);
    await expect(addToCartBtn).toBeVisible();
    await addToCartBtn.click();

    const goToCartBtn = page.locator(theSouledStoreLocators.product.goToCartButton);
    await expect(goToCartBtn).toBeVisible();
    await goToCartBtn.click();

    await dismissMembershipPopup(page);

    // The shopping cart shall display the added products.
    const itemContainer = page.locator(theSouledStoreLocators.cart.itemContainer).first();
    await expect(itemContainer).toBeVisible();

    // Product details displayed in the cart shall correspond to the selected product.
    const itemTitle = page.locator(theSouledStoreLocators.cart.itemTitle).first();
    await expect(itemTitle).toBeVisible();
    await expect(itemTitle).toContainText(productTitleText || '');

    const itemSize = page.locator(theSouledStoreLocators.cart.itemSize).first();
    await expect(itemSize).toBeVisible();
    await expect(itemSize).toContainText(`Size: ${selectedSizeText}`);

    // Products added to the shopping cart shall remain available during the active session.
    await page.reload({ waitUntil: 'networkidle' });
    await dismissMembershipPopup(page); // Dismiss popup again after reload
    await expect(itemContainer).toBeVisible(); // Verify item is still visible after reload - products added shopping cart remain available active session
    await expect(itemTitle).toContainText(productTitleText || ''); // Re-verify details
    await page.reload();
    await expect(itemContainer).toBeVisible();
  });
});

  test('Coupon Validation', async ({ page }) => {
    // FR-15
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
    // Replaced hard wait with waiting for the coupon accordion to be visible
    const couponAccordion = page.locator(theSouledStoreLocators.cart.couponAccordion);
    await expect(couponAccordion).toBeVisible();

    // Users shall be able to enter a coupon code.
    try {
      await couponAccordion.click({ timeout: 5000 });
    } catch (e) {
      await dismissMembershipPopup(page);
      await couponAccordion.click();
    }

    const couponInput = page.locator(theSouledStoreLocators.cart.couponInput);
    await expect(couponInput).toBeVisible();
    await couponInput.fill('INVALID100');

    // The system shall validate the coupon.
    const couponApplyBtn = page.locator(theSouledStoreLocators.cart.couponApplyBtn);
    await expect(couponApplyBtn).toBeVisible();
    await couponApplyBtn.click(); // system validate coupon

    // Invalid coupon codes shall display an appropriate validation message.
    const errorMsg = page.locator('.text-danger, .error, :text("not valid")').first();
    await expect(errorMsg).toBeVisible();
    await expect(couponApplyBtn).toBeEnabled();
  });
