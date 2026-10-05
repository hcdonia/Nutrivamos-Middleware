<script>
/*
 * Nutrivamos x Meta Commerce Checkout Bridge
 *
 * Lives in Squarespace Code Injection (Settings > Advanced > Code Injection > HEADER).
 * Runs on every page load.
 *
 * Flow:
 *   1. Meta sends customer to /checkout?products=<uuid>:<qty>,...&coupon=<code>
 *   2. Squarespace 302-redirects /checkout -> /cart when cart is empty, STRIPPING the query string
 *   3. So we stash the raw query string in sessionStorage on the FIRST hit (any page)
 *   4. On the subsequent /cart load, we recover it, POST items to Squarespace cart API,
 *      apply coupon if present, then redirect to /checkout.
 */
(function () {
  'use strict';

  // Bound work from a checkout URL before reading the catalog or touching the cart.
  var MAX_PRODUCTS_PARAM_CHARS = 1024;
  var MAX_LINE_ITEMS = 20;
  var MAX_QUANTITY_PER_LINE = 20;
  var PRODUCT_TOKEN = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([1-9][0-9]*)$/i;

  function parseProducts(raw) {
    if (typeof raw !== 'string' || !raw || raw.length > MAX_PRODUCTS_PARAM_CHARS) {
      throw new Error('Invalid products parameter');
    }
    var tokens = raw.split(',');
    if (tokens.length > MAX_LINE_ITEMS) throw new Error('Too many products');

    var seen = new Set();
    return tokens.map(function (token) {
      var match = PRODUCT_TOKEN.exec(token);
      if (!match) throw new Error('Invalid product or quantity');
      var id = match[1].toLowerCase();
      var qty = Number(match[2]);
      if (!Number.isSafeInteger(qty) || qty > MAX_QUANTITY_PER_LINE) {
        throw new Error('Quantity exceeds checkout limit');
      }
      if (seen.has(id)) throw new Error('Duplicate product');
      seen.add(id);
      return { id: id, qty: qty };
    });
  }

  function resolveProducts(requested, catalog) {
    return requested.map(function (item) {
      var entry = catalog && catalog[item.id];
      if (!entry || typeof entry.itemId !== 'string' || typeof entry.sku !== 'string') {
        throw new Error('A requested product is unavailable');
      }
      return { itemId: entry.itemId, sku: entry.sku, qty: item.qty, name: entry.name };
    });
  }

  function addResolvedItems(items, addItem) {
    if (!items.length) return Promise.reject(new Error('No products to add'));
    var cartToken = null;
    var addedCount = 0;
    var sequence = Promise.resolve();
    items.forEach(function (item) {
      sequence = sequence.then(function () {
        return addItem(item.itemId, item.sku, item.qty).then(function (response) {
          var token = response && response.shoppingCart && response.shoppingCart.cartToken;
          if (typeof token !== 'string' || !token) throw new Error('Cart confirmation missing');
          cartToken = token;
          addedCount++;
        }).catch(function (err) {
          var failure = new Error(err && err.message ? err.message : 'Cart addition failed');
          failure.itemsAdded = addedCount;
          throw failure;
        });
      });
    });
    return sequence.then(function () { return cartToken; });
  }

  // The Node test removes only the surrounding script tags and loads these pure helpers.
  if (typeof window === 'undefined') {
    if (typeof module !== 'undefined') {
      module.exports = { parseProducts: parseProducts, resolveProducts: resolveProducts, addResolvedItems: addResolvedItems };
    }
    return;
  }

  var CATALOG_URL = 'https://raw.githubusercontent.com/hcdonia/Nutrivamos-Middleware/main/catalog.json';
  var CATALOG_CACHE_KEY = 'nutrivamos_meta_catalog_v1';
  var STASH_KEY = 'nutrivamos_meta_pending_v1';
  var PARTIAL_NOTICE_KEY = 'nutrivamos_meta_partial_cart_v1';
  var FALLBACK_REDIRECT = '/shop';
  var PARTIAL_CART_URL = '/cart?meta_checkout=partial';

  // Keep the cart visible after a partial add, with an explanation on arrival.
  var cartQuery = new URLSearchParams(window.location.search);
  var partialNoticeStashed = false;
  try { partialNoticeStashed = sessionStorage.getItem(PARTIAL_NOTICE_KEY) === '1'; } catch (e) {}
  if (/^\/cart\/?$/.test(window.location.pathname) && !cartQuery.has('products') &&
      (partialNoticeStashed || cartQuery.get('meta_checkout') === 'partial')) {
    try { sessionStorage.removeItem(PARTIAL_NOTICE_KEY); } catch (e) {}
    var warning = document.createElement('div');
    warning.setAttribute('role', 'alert');
    warning.textContent = 'Some items were added, but we could not add everything. Checkout was stopped. Please review your cart before continuing.';
    warning.style.cssText = 'position:sticky;top:0;z-index:2147483647;padding:16px;background:#fff3cd;color:#222;text-align:center;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;';
    function showPartialCartWarning() { document.body.insertBefore(warning, document.body.firstChild); }
    if (document.body) showPartialCartWarning();
    else document.addEventListener('DOMContentLoaded', showPartialCartWarning);
    return;
  }
  if (cartQuery.has('products')) {
    try { sessionStorage.removeItem(PARTIAL_NOTICE_KEY); } catch (e) {}
  }

  var rawSearch = window.location.search;
  var params = new URLSearchParams(rawSearch);

  if (params.has('products')) {
    // First hit: stash and continue. (Belt-and-suspenders in case Squarespace
    // ever starts redirecting /cart and we need to recover params on a follow-up page.)
    try { sessionStorage.setItem(STASH_KEY, rawSearch); } catch (e) {}
  } else {
    // No products in URL. Try to recover from sessionStorage, but only on /cart or /checkout.
    var path = window.location.pathname;
    if (!/^\/(cart|checkout)(\/|$)/.test(path)) return;
    var stashed = '';
    try { stashed = sessionStorage.getItem(STASH_KEY) || ''; } catch (e) {}
    if (!stashed) return;
    params = new URLSearchParams(stashed);
    if (!params.has('products')) return;
  }

  // Loading overlay
  var overlay = document.createElement('div');
  overlay.id = 'meta-checkout-overlay';
  overlay.style.cssText = [
    'position:fixed', 'top:0', 'left:0', 'width:100vw', 'height:100vh',
    'background:#fff', 'z-index:2147483647',
    'display:flex', 'flex-direction:column', 'align-items:center', 'justify-content:center',
    'font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif',
    'color:#222', 'text-align:center', 'padding:20px'
  ].join(';');
  overlay.innerHTML =
    '<div style="font-size:18px;margin-bottom:16px;">Loading your cart...</div>' +
    '<div id="meta-checkout-status" style="font-size:14px;color:#666;"></div>';
  function setStatus(text) {
    var el = document.getElementById('meta-checkout-status');
    if (el) el.textContent = text;
  }
  function appendOverlayWhenReady() {
    if (document.body) document.body.appendChild(overlay);
    else document.addEventListener('DOMContentLoaded', function () { document.body.appendChild(overlay); });
  }
  appendOverlayWhenReady();

  function getCrumb() {
    var m = document.cookie.match(/(?:^|;\s*)crumb=([^;]+)/);
    return m ? m[1] : '';
  }

  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function clearStash() {
    try { sessionStorage.removeItem(STASH_KEY); } catch (e) {}
  }

  function failHard(reason) {
    console.error('[meta-checkout]', reason);
    clearStash();
    window.location.replace(FALLBACK_REDIRECT);
  }

  function failPartial(reason) {
    console.error('[meta-checkout]', reason);
    clearStash();
    try { sessionStorage.setItem(PARTIAL_NOTICE_KEY, '1'); } catch (e) {}
    setStatus('Some items were added, but checkout was stopped. Please review your cart.');
    window.location.replace(PARTIAL_CART_URL);
  }

  function loadCatalog() {
    return fetch(CATALOG_URL, { cache: 'no-cache' })
      .then(function (res) {
        if (!res.ok) throw new Error('catalog HTTP ' + res.status);
        return res.json();
      })
      .then(function (catalog) {
        try { localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify(catalog)); } catch (e) {}
        return catalog;
      })
      .catch(function (err) {
        console.warn('[meta-checkout] Catalog fetch failed, using cached fallback:', err);
        try {
          var cached = localStorage.getItem(CATALOG_CACHE_KEY);
          if (cached) return JSON.parse(cached);
        } catch (e) {}
        throw new Error('No catalog available (fetch failed and no cache)');
      });
  }

  function addItemToCart(itemId, sku, qty) {
    var crumb = getCrumb();
    return fetch('/api/commerce/shopping-cart/entries?crumb=' + encodeURIComponent(crumb), {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'x-requested-with': 'XMLHttpRequest',
        'add-to-cart-id': uuid()
      },
      body: JSON.stringify({
        itemId: itemId,
        sku: sku,
        quantity: qty,
        additionalFields: 'null'
      })
    }).then(function (res) {
      if (!res.ok) throw new Error('add-to-cart HTTP ' + res.status);
      return res.json();
    });
  }

  function applyCoupon(cartToken, code) {
    var crumb = getCrumb();
    return fetch('/api/3/commerce/cart/' + encodeURIComponent(cartToken) + '/codes', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/plain, */*',
        'x-csrf-token': crumb
      },
      body: JSON.stringify({ giftOrPromoCode: code })
    }).then(function (res) {
      if (!res.ok) throw new Error('coupon HTTP ' + res.status);
      return res.json();
    });
  }

  var requestedItems;
  var couponCode = (params.get('coupon') || '').trim();
  try {
    if (params.getAll('products').length !== 1) throw new Error('Expected one products parameter');
    requestedItems = parseProducts(params.get('products'));
  } catch (err) {
    return failHard(err.message);
  }

  loadCatalog()
    .then(function (catalog) {
      var resolved = resolveProducts(requestedItems, catalog);
      setStatus('Adding ' + resolved.length + ' item' + (resolved.length === 1 ? '' : 's') + ' to your cart...');
      return addResolvedItems(resolved, addItemToCart);
    })
    .then(function (cartToken) {
      if (couponCode && cartToken) {
        setStatus('Applying discount code...');
        return applyCoupon(cartToken, couponCode)
          .then(function () {
            console.log('[meta-checkout] Coupon applied:', couponCode);
            return 'applied';
          })
          .catch(function (err) {
            console.warn('[meta-checkout] Coupon failed, will show as fallback:', err);
            return 'failed';
          });
      }
      return null;
    })
    .then(function (couponResult) {
      clearStash();
      try { history.replaceState({}, '', '/checkout'); } catch (e) {}

      if (couponResult === 'failed' && couponCode) {
        setStatus('Use code: ' + couponCode + ' at checkout');
        setTimeout(function () { window.location.replace('/checkout'); }, 2500);
        return;
      }

      window.location.replace('/checkout');
    })
    .catch(function (err) {
      var reason = 'Unexpected error: ' + (err && err.message ? err.message : err);
      if (err && err.itemsAdded > 0) failPartial(reason);
      else failHard(reason);
    });
})();
</script>
