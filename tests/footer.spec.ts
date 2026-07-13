import { test, expect } from '@playwright/test';
import { theSouledStoreLocators } from '../config/Locators';
import { config } from '../config/config';

test.describe('Footer Links and Social Media Redirection', () => {

  test('Returns & Refunds Information', async ({ page }) => {
    // Users shall be able to access the Returns & Refunds page through the website footer.
    await page.goto(config.baseURL, { waitUntil: 'domcontentloaded' });
    const returnsLink = page.locator(theSouledStoreLocators.footer.returnsRefunds).first();
    await expect(returnsLink).toBeVisible();
    await returnsLink.scrollIntoViewIfNeeded();
    await returnsLink.click();

    // The system shall display the Returns & Refunds information page.
    await expect(page).toHaveURL(/.*\/faqs.*/i);
  });
  test('Navigate to Gift Vouchers', async ({ page }) => {
    // Users shall be able to locate the Gift Voucher option from the website footer.
    await page.goto(config.baseURL, { waitUntil: 'domcontentloaded' });
    const giftVoucherLink = page.locator(theSouledStoreLocators.footer.giftVouchers).first();
    await expect(giftVoucherLink).toBeVisible();
    await giftVoucherLink.scrollIntoViewIfNeeded();

    // Selecting the Gift Voucher option shall open the Gift Voucher page.
    await giftVoucherLink.click();
    await expect(page).toHaveURL(/.*\/gift-voucher.*/i);
  });

  test('FR-18: Social Media Navigation', async ({ page, context }) => {

    // FR-18
    await page.goto(config.baseURL, { waitUntil: 'domcontentloaded' });

    // Users shall be able to select the Instagram social media link.
    const instagramLink = page.locator(theSouledStoreLocators.footer.instagramLink).first();
    await expect(instagramLink).toBeVisible();
    await instagramLink.scrollIntoViewIfNeeded();

    // The system shall open the official Instagram page of The Souled Store.
    const [newPage] = await Promise.all([
      context.waitForEvent('page'),
      instagramLink.click(),
    ]);
    await newPage.waitForLoadState('load');
    await expect(newPage).toHaveURL(/.*instagram\.com\/thesouledstore.*/i);
    await newPage.close();

  });


});
