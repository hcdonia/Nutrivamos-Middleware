// No network or browser: load the exact Squarespace script, minus its HTML script tags.
// Run with: node --test scripts/test-checkout.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const file = path.join(__dirname, '..', 'squarespace-inject.js');
const source = fs.readFileSync(file, 'utf8')
  .replace(/^\s*<script>\s*/, '')
  .replace(/\s*<\/script>\s*$/, '');
const loaded = { exports: {} };
new Function('module', source)(loaded);
const { parseProducts, resolveProducts, addResolvedItems } = loaded.exports;

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const C = '33333333-3333-3333-3333-333333333333';
const catalog = {
  [A]: { itemId: 'item-a', sku: 'sku-a', name: 'A' },
  [B]: { itemId: 'item-b', sku: 'sku-b', name: 'B' },
  [C]: { itemId: 'item-c', sku: 'sku-c', name: 'C' },
};

test('strict parsing accepts valid variants and quantities', () => {
  assert.deepEqual(parseProducts(`${A.toUpperCase()}:1,${B}:20`), [
    { id: A, qty: 1 }, { id: B, qty: 20 },
  ]);
  const twenty = Array.from({ length: 20 }, (_, i) =>
    `00000000-0000-0000-0000-${String(i).padStart(12, '0')}:1`).join(',');
  assert.equal(parseProducts(twenty).length, 20);
});

test('strict parsing rejects malformed, duplicate, or oversized requests', () => {
  for (const raw of [
    null, '', 'not-a-uuid:1', `${A}`, `${A}:`, `${A}:2:3`, `${A}:2x`,
    `${A}:0`, `${A}:-1`, `${A}:1.5`, `${A}:01`, `${A}:Infinity`,
    `${A}:21`, `${A}:99999999999999999999999999999`, `${A}:1,`,
    `${A}:1,${A.toUpperCase()}:1`, `${A}:1${'x'.repeat(1024)}`,
  ]) {
    assert.throws(() => parseProducts(raw), `rejected ${String(raw).slice(0, 50)}`);
  }
  const twentyOne = Array.from({ length: 21 }, (_, i) =>
    `00000000-0000-0000-0000-${String(i).padStart(12, '0')}:1`).join(',');
  assert.throws(() => parseProducts(twentyOne), /Too many products/);
});

test('all requested variants must resolve before cart addition', () => {
  const requested = parseProducts(`${A}:1,${B}:2`);
  assert.deepEqual(resolveProducts(requested, catalog), [
    { itemId: 'item-a', sku: 'sku-a', qty: 1, name: 'A' },
    { itemId: 'item-b', sku: 'sku-b', qty: 2, name: 'B' },
  ]);
  assert.throws(() => resolveProducts(parseProducts(`${A}:1,${C}:1`), { [A]: catalog[A] }),
    /unavailable/);
});

test('cart additions stay sequential and require a cart token', async () => {
  const items = resolveProducts(parseProducts(`${A}:1,${B}:2,${C}:1`), catalog);
  const calls = [];
  const token = await addResolvedItems(items, async (id) => {
    calls.push(id);
    return { shoppingCart: { cartToken: 'cart-token' } };
  });
  assert.equal(token, 'cart-token');
  assert.deepEqual(calls, ['item-a', 'item-b', 'item-c']);

  calls.length = 0;
  await assert.rejects(addResolvedItems(items, async (id) => {
    calls.push(id);
    if (id === 'item-b') throw new Error('cart API failed');
    return { shoppingCart: { cartToken: 'cart-token' } };
  }), (error) => error.message === 'cart API failed' && error.itemsAdded === 1);
  assert.deepEqual(calls, ['item-a', 'item-b']);

  calls.length = 0;
  await assert.rejects(addResolvedItems(items, async (id) => {
    calls.push(id);
    return { shoppingCart: {} };
  }), /Cart confirmation missing/);
  assert.deepEqual(calls, ['item-a']);
});

async function runBrowserCheckout(products, browserCatalog, failingAdd) {
  const requests = [];
  const navigation = [];
  const saved = new Map();
  const storage = {
    getItem(key) { return saved.get(key) || null; },
    setItem(key, value) { saved.set(key, value); },
    removeItem(key) { saved.delete(key); },
  };
  const window = {
    location: {
      search: `?products=${products}&coupon=SAVE`,
      pathname: '/checkout',
      replace(url) { navigation.push(url); },
    },
    crypto: null,
  };
  const document = {
    cookie: 'crumb=test',
    body: { appendChild() {} },
    createElement() { return { style: {}, id: '', innerHTML: '' }; },
    getElementById() { return { textContent: '' }; },
  };
  async function mockFetch(url) {
    if (url.startsWith('https://raw.githubusercontent.com/')) {
      requests.push('catalog');
      return { ok: true, json: async () => browserCatalog };
    }
    if (url.startsWith('/api/commerce/shopping-cart/entries')) {
      const addCount = requests.filter((kind) => kind === 'add').length + 1;
      requests.push('add');
      if (addCount === failingAdd) return { ok: false, status: 503 };
      return { ok: true, json: async () => ({ shoppingCart: { cartToken: 'cart-token' } }) };
    }
    if (url.startsWith('/api/3/commerce/cart/')) {
      requests.push('coupon');
      return { ok: true, json: async () => ({}) };
    }
    throw new Error(`Unexpected URL: ${url}`);
  }
  const silentConsole = { log() {}, warn() {}, error() {} };
  new Function('window', 'document', 'sessionStorage', 'localStorage', 'fetch', 'history', 'console', source)(
    window, document, storage, storage, mockFetch, { replaceState() {} }, silentConsole,
  );
  for (let i = 0; i < 20 && navigation.length === 0; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { requests, navigation, saved };
}

function runPartialCartPage(search, saved) {
  const inserted = [];
  const document = {
    body: { firstChild: null, insertBefore(node) { inserted.push(node); } },
    createElement() { return { style: {}, setAttribute(name, value) { this[name] = value; } }; },
  };
  const window = { location: { pathname: '/cart', search } };
  const sessionStorage = {
    getItem(key) { return saved.get(key) || null; },
    removeItem(key) { saved.delete(key); },
  };
  new Function('window', 'document', 'sessionStorage', source)(window, document, sessionStorage);
  return inserted;
}

test('an unmapped item stops before any cart write', async () => {
  const result = await runBrowserCheckout(`${A}:1,${B}:1`, { [A]: catalog[A] });
  assert.deepEqual(result.requests, ['catalog']);
  assert.deepEqual(result.navigation, ['/shop']);
});

test('a later failed cart add opens cart review with a warning and no coupon or checkout', async () => {
  const partial = await runBrowserCheckout(`${A}:1,${B}:1,${C}:1`, catalog, 2);
  assert.deepEqual(partial.requests, ['catalog', 'add', 'add']);
  assert.deepEqual(partial.navigation, ['/cart?meta_checkout=partial']);
  const notices = runPartialCartPage('', partial.saved);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].role, 'alert');
  assert.match(notices[0].textContent, /Some items were added/);
  assert.match(notices[0].textContent, /review your cart/);
  assert.equal(partial.saved.has('nutrivamos_meta_partial_cart_v1'), false);

  const firstFailed = await runBrowserCheckout(`${A}:1,${B}:1`, catalog, 1);
  assert.deepEqual(firstFailed.requests, ['catalog', 'add']);
  assert.deepEqual(firstFailed.navigation, ['/shop']);

  const complete = await runBrowserCheckout(`${A}:1,${B}:1`, catalog);
  assert.deepEqual(complete.requests, ['catalog', 'add', 'add', 'coupon']);
  assert.deepEqual(complete.navigation, ['/checkout']);
});
