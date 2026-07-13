export const theSouledStoreLocators = {
  nav: {
    wishlistIcon: 'a#navbarDropdownuser:has(img[alt="wishlist"]):visible',
    logo: 'nav.navbar .icon-container a:visible',
    searchBox: 'input#search:visible',
    searchSubmit: 'span.search-icon:visible, button.search-btn:visible',
    cartButton: 'a#navbarDropdownuser:has(img[alt="Cart"]):visible',
    cartCount: 'a#navbarDropdownuser:has(img[alt="Cart"]):visible > div',
    menCategory: 'ul.top_nav a[href="/men"]:visible',
    womenCategory: 'ul.top_nav a[href="/women"]:visible',
    giftVouchers: 'a[href="/gift-voucher"]:visible, a[href="/giftvoucher"]:visible'
  },
  search: {
    productLink: 'xpath=(//a[contains(@href, "/product/")])[1]',
    productCards: 'xpath=(//*[contains(@class, "product-card") or contains(@href, "/product/")])[1]'
  },
  product: {

    wishlistHeartIcon: 'button.wishList_Btn:visible',
    title: 'xpath=(//h1[contains(@class, "product-title") or (self::h1 and not(contains(., "results for")) and not(contains(., "results")))])[1]',
    price: 'xpath=(//*[contains(@class, "product-price") or contains(@class, "price")])[1]',
    sizeOptions: 'xpath=(//ul[contains(@class, "sizelist")]/li[not(contains(@class, "outstock"))]//span[contains(@class, "sizetext")])[1]',
    addToCartButton: 'xpath=(//button[contains(@class, "btn-danger") or contains(text(), "ADD TO CART") or contains(text(), "Add to cart")])[1]',
    goToCartButton: 'xpath=(//a[contains(@class, "btn-primary") and @href="/cart"] | //a[contains(text(), "GO TO CART") or contains(text(), "Go to cart")])[1]',
    mainImage: '.VueCarousel-slide-active img, .product-images img, .pdp-images img, .image-gallery img, .pd-main-img img, .productImageMain img',
    thumbnailImages: '.VueCarousel-dot, .pdp-thumbnail img, .pd-thumbnails img, .thumbnail-list img, .product-thumb img, .carousel-item img, .productImages .swiper-slide img',
    zoomPreview: 'LOW_CONFIDENCE — No specific selector for zoom preview found in locators or context. Manual implementation required.',
    buyNowButton: 'xpath=(//button[contains(text(), "BUY NOW") or contains(text(), "Buy Now") or contains(@class, "buyNowBtn")])[1]',
  },
  cart: {
    itemContainer: 'xpath=(//*[contains(@class, "leftColBox")])[1]',
    itemTitle: 'xpath=(//*[contains(@class, "leftColBox")]//*[contains(@class, "productTitle")]/a)[1]',
    itemSize: 'xpath=(//*[contains(@class, "leftColBox")]//div[contains(text(), "Size:")] )[1]',
    itemQuantity: 'xpath=(//*[contains(@class, "leftColBox")]//div[contains(text(), "Qty: ") and not(contains(text(), "Size:"))])[1]',
    quantityOption: 'xpath=(//*[contains(@class, "leftColBox")]//div[contains(text(), "Qty:")])[1]',
    removeBtn: 'xpath=//*[contains(@class, "leftColBox")]//button[contains(text(), "REMOVE") or contains(., "REMOVE")]',
    placeOrderBtn: 'button[class*="placeOrderButton"]:visible, button:has-text("PLACE ORDER"):visible',
    popupDismissBtn: 'button[class*="btnNoFullPrice"]:visible, button:has-text("NO, I DON\'T WANT TO SAVE EXTRA"):visible',
    popupAcceptBtn: 'button[class*="btnDiscountedPrice"]:visible, button:has-text("YES, UNLOCK SPECIAL MEMBER PRICES"):visible',
    confirmRemoveYes: 'xpath=//button[normalize-space(.)="Yes" or normalize-space(.)="YES"]',
    emptyCartText: 'xpath=(//span[contains(@class, "emptyCartTitle")])[1]',
    continueShoppingBtn: 'xpath=(//*[local-name()="tspan" and text()="CONTINUE SHOPPING"])[1]',
    loginBtn: 'xpath=(//*[local-name()="tspan" and text()="LOGIN"])[1]',
    couponAccordion: 'xpath=(//*[contains(text(), "Apply Coupon")])[1]',
    couponInput: 'xpath=(//input[@placeholder="Enter Code Here"])[1]',
    couponApplyBtn: 'xpath=(//button[contains(text(), "Apply") or contains(text(), "APPLY")])[1]',
    membershipBanner: 'xpath=(//*[contains(text(), "You are missing out on")])[1]',
    membershipAddBtn: 'xpath=(//*[contains(text(), "You are missing out on")]/../..//button[contains(text(), "ADD") or contains(., "ADD")])[1]',
    quantityOptionValue: 'xpath=(//*[contains(@class, "leftColBox")]//*[contains(@class, "items")]/div[text()="{VALUE}"])[1]',
  },
  category: {
    sortDropdown: 'select.bundle-dropdown',
    sizeFilterSearch: '.filterCol input.filter-search[placeholder="Search for Size"]',
    sizeCheckboxM: 'xpath=(//div[contains(@class, "filterCol")]//div[contains(@class, "customcheckbox") and .//span[text()="M"]]/input)[1]'
  },
  footer: {
    returnsRefunds: 'a:has-text("Returns & Refunds"), a[href="/faqs"]',
    instagramLink: 'a[aria-label="Instagram"], a.instagram',
    giftVouchers: 'a[href="/gift-voucher"]:visible, a[href="/giftvoucher"]:visible',
  },
  wishlist: {
    emptyWishlistText: 'xpath=//*[contains(text(), "wishlist is lonely") or contains(text(), "Your wishlist is empty")]',
    removeItemBtn: 'button.cancel:visible',
    itemContainer: 'ul.wishList > li',
    pageTitle: 'div.rtitle:visible, .rtitle:visible',
  },
};
