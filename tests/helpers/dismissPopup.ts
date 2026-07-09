import { Page } from '@playwright/test';
import { theSouledStoreLocators } from '../../config/Locators';

/**
 * Dismisses the membership/price unlock popup if it appears.
 * Safely swallows timeout errors if the popup never shows.
 */
export async function dismissMembershipPopup(page: Page): Promise<void> {
  const dismissBtn = page.locator(theSouledStoreLocators.cart.popupDismissBtn);
  try {
    await dismissBtn.waitFor({ state: 'visible', timeout: 5000 });
    await dismissBtn.click();
    await dismissBtn.waitFor({ state: 'hidden', timeout: 5000 });
  } catch (e) {
    // Popup did not appear — ignore
  }
}
