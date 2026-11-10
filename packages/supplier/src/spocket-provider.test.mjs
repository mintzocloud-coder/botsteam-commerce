import test from "node:test";
import assert from "node:assert/strict";
import { createSupplierAdapter, assertAdapterShape } from "./index.mjs";
import {
  createSpocketSupplierAdapter,
  spocketUsdToMinor,
  spocketVariantId,
  parseSpocketVariantId,
  SPOCKET_BASE_URL,
} from "./spocket-provider.mjs";

// DB-free: every Spocket response below is mocked. The payload
// shapes follow the third-party integration guides (RapidDev,
// Apr–Jul 2026) — the official docs at developers.spocket.co
// could not be fetched on 2026-11-10, so every path/field here
// is THIRD-PARTY-ATTRIBUTED and UNVERIFIED (see
// spocket-provider.mjs header). No live key, no live call, no
// money moves. Auth is a Bearer token on every call.

function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method ?? "GET";
    calls.push({ url, method, body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers ?? {} });
    const u = new URL(url);
    // Strip the /api/v1 base prefix so routes read like the API docs.
    const path = u.pathname.replace(/^\/api\/v1/, "") || "/";
    const query = Object.fromEntries(u.searchParams.entries());
    for (const [match, handler] of routes) {
      if (typeof match === "string" ? path === match || path.endsWith(match) : match.test(`${method} ${path}`)) {
        const payload = typeof handler === "function" ? handler({ url, method, body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers ?? {}, calls, query }) : handler;
        return { status: payload.__status ?? 200, ok: true, json: async () => payload };
      }
    }
    throw new Error(`unmocked Spocket call: ${method} ${path}?${u.search}`);
  };
  return { fetchImpl, calls };
}

// Spocket-shaped fixtures (guide-attributed fields: id, title,
// price = supplier cost, retail_price = suggested retail,
// inventory, ship_from_us, processing_time in days, variants).
const PRODUCT_LIST = {
  total_count: 2,
  products: [
    { id: "SP-1001", title: "[TEST] Spocket Tee", price: "12.34", retail_price: "24.99", inventory: 40, ship_from_us: true, processing_time: 2 },
    { id: "SP-1002", title: "[TEST] Spocket Mug", price: 8.5, retail_price: "19.99", inventory: 0, ship_from_us: true, processing_time: 3 },
  ],
};

// Variants: Black priced "7.255" (3 decimals -> 726 half-up),
// White priced 6.2 (numeric -> 620), No-price variant skipped.
const PRODUCT_WITH_VARIANTS = {
  id: "SP-1001",
  title: "[TEST] Spocket Tee",
  price: "12.34",
  retail_price: "24.99",
  inventory: 40,
  ship_from_us: true,
  processing_time: 2,
  variants: [
    { id: "SP-V-1", sku: "SP-SKU-1", price: "7.255", inventory: 12 },
    { id: "SP-V-2", sku: "SP-SKU-2", price: 6.2, inventory: 0 },
    { id: "SP-V-3", sku: "SP-SKU-3", price: null, inventory: 5 },
  ],
};

const PRODUCT_NO_VARIANTS = {
  id: "SP-1002",
  title: "[TEST] Spocket Mug",
  price: 8.5,
  retail_price: "19.99",
  inventory: 0,
  ship_from_us: true,
  processing_time: 3,
};

const PRODUCT_STOCK_UNKNOWN = {
  id: "SP-1003",
  title: "[TEST] Spocket Mystery",
  price: "5.00",
  retail_price: "9.99",
  // no inventory field anywhere: stock is UNKNOWN, never guessed
  ship_from_us: true,
  processing_time: 2,
};

const ORDER_PAYLOAD = {
  id: "SP-ORD-1",
  status: "shipped",
  tracking_number: "1ZTESTTRACK",
  carrier: "UPS",
  updated_at: "2026-11-10T10:00:00Z",
};

function routesFor() {
  return [
    ["/products", ({ query }) => {
      if (query.limit === "1") return { total_count: 2, products: [PRODUCT_LIST.products[0]] };
      return PRODUCT_LIST;
    }],
    [/^GET \/products\/SP-1001$/, () => PRODUCT_WITH_VARIANTS],
    [/^GET \/products\/SP-1002$/, () => PRODUCT_NO_VARIANTS],
    [/^GET \/products\/SP-1003$/, () => PRODUCT_STOCK_UNKNOWN],
    [/^GET \/products\/SP-9999$/, () => ({ __status: 404, message: "product not found" })],
    [/^GET \/orders\/SP-ORD-1$/, () => ORDER_PAYLOAD],
    [/^GET \/orders\/SP-ORD-404$/, () => ({ __status: 404, message: "order not found" })],
  ];
}

function makeAdapter(extra = {}) {
  const { fetchImpl } = mockFetch(routesFor());
  return createSpocketSupplierAdapter({ apiKey: "test-api-key", fetchImpl, throttleMs: 0, ...extra });
}

test("spocket money: decimal-string parsing only, never float math", () => {
  assert.equal(spocketUsdToMinor("12.34"), 1234);
  assert.equal(spocketUsdToMinor("7.255"), 726);
  assert.equal(spocketUsdToMinor(6.2), 620);
  assert.equal(spocketUsdToMinor("8.50"), 850);
  assert.equal(spocketUsdToMinor(null), null);
  assert.equal(spocketUsdToMinor(""), null);
  assert.equal(spocketUsdToMinor("not-a-price"), null);
  assert.equal(spocketUsdToMinor("-1.50"), -150);
});

test("spocket variant ids: product|variant round-trips, '-' means no variant", () => {
  assert.equal(spocketVariantId("SP-1001", "SP-V-1"), "SP-1001|SP-V-1");
  assert.deepEqual(parseSpocketVariantId("SP-1001|SP-V-1"), { productId: "SP-1001", variantId: "SP-V-1" });
  assert.deepEqual(parseSpocketVariantId("SP-1002|-"), { productId: "SP-1002", variantId: null });
  assert.equal(parseSpocketVariantId(""), null);
});

test("spocket adapter: builds with an apiKey, refuses without credentials, exposes all 13 methods", async () => {
  await assert.rejects(
    createSupplierAdapter("spocket"),
    (err) => err.code === "supplier_adapter_not_configured",
  );
  const adapter = await createSupplierAdapter("spocket", { accessToken: "test-token", fetchImpl: async () => { throw new Error("no network in this test"); }, throttleMs: 0 });
  assert.equal(adapter.providerCode, "spocket");
  assert.equal(adapter.sandboxOnly, false);
  assert.equal(adapter.contractOnly, true);
  assertAdapterShape(adapter);
});

test("spocket adapter: default base URL is the guide-attributed app host", () => {
  assert.equal(SPOCKET_BASE_URL, "https://app.spocket.co/api/v1");
});

test("spocket health: a 1-row product probe reports ok, with a Bearer token", async () => {
  const { fetchImpl, calls } = mockFetch(routesFor());
  const adapter = createSpocketSupplierAdapter({ apiKey: "test-api-key", fetchImpl, throttleMs: 0 });
  const health = await adapter.health();
  assert.equal(health.ok, true);
  assert.equal(health.provider, "spocket");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.Authorization, "Bearer test-api-key");
  assert.ok(calls[0].url.startsWith("https://app.spocket.co/api/v1/products"));
});

test("spocket search: keyword search works, total comes from total_count", async () => {
  const adapter = makeAdapter();
  const { products, total } = await adapter.searchProducts({ query: "tee", size: 20 });
  assert.equal(total, 2);
  assert.equal(products.length, 2);
  assert.equal(products[0].providerProductId, "SP-1001");
  assert.equal(products[0].title, "[TEST] Spocket Tee");
  assert.equal(products[0].status, "active");
});

test("spocket getProduct: returns the product, unknown id is not found", async () => {
  const adapter = makeAdapter();
  const product = await adapter.getProduct({ providerProductId: "SP-1001" });
  assert.equal(product.providerProductId, "SP-1001");
  assert.equal(product.title, "[TEST] Spocket Tee");
  await assert.rejects(
    adapter.getProduct({ providerProductId: "SP-9999" }),
    (err) => err.code === "supplier_product_not_found",
  );
});

test("spocket getVariants: priced variants only, 3-decimal price rounds half-up, unpriced variant is skipped not zeroed", async () => {
  const adapter = makeAdapter();
  const variants = await adapter.getVariants({ providerProductId: "SP-1001" });
  assert.equal(variants.length, 2);
  assert.equal(variants[0].providerVariantId, "SP-1001|SP-V-1");
  assert.equal(variants[0].priceMinor, 726); // "7.255" half-up
  assert.equal(variants[0].stock, 12);
  assert.equal(variants[0].currency, "USD");
  assert.equal(variants[1].providerVariantId, "SP-1001|SP-V-2");
  assert.equal(variants[1].priceMinor, 620); // numeric 6.2
  assert.equal(variants[1].stock, 0);
  assert.deepEqual(adapter.skippedVariants, [
    { providerVariantId: "SP-1001|SP-V-3", reason: "spocket_variant_no_price" },
  ]);
});

test("spocket getVariants: a product with no variants array prices at product level", async () => {
  const adapter = makeAdapter();
  const variants = await adapter.getVariants({ providerProductId: "SP-1002" });
  assert.equal(variants.length, 1);
  assert.equal(variants[0].providerVariantId, "SP-1002|-");
  assert.equal(variants[0].priceMinor, 850);
  assert.equal(variants[0].stock, 0);
  assert.deepEqual(adapter.skippedVariants, []);
});

test("spocket getVariants: a product with no stock figure is skipped, never guessed", async () => {
  const adapter = makeAdapter();
  const variants = await adapter.getVariants({ providerProductId: "SP-1003" });
  assert.equal(variants.length, 0);
  assert.deepEqual(adapter.skippedVariants, [
    { providerVariantId: "SP-1003|-", reason: "spocket_variant_stock_unknown" },
  ]);
});

test("spocket getAvailability: in stock and out of stock, ships-from from the ship_from_us flag", async () => {
  const adapter = makeAdapter();
  const [inStock, outOfStock] = await adapter.getAvailability({
    variants: [{ providerVariantId: "SP-1001|SP-V-1" }, { providerVariantId: "SP-1002|-" }],
    destinationCountry: "US",
  });
  assert.equal(inStock.inStock, true);
  assert.equal(inStock.stock, 12);
  assert.equal(inStock.shipsFrom, "US");
  assert.equal(outOfStock.inStock, false);
  assert.equal(outOfStock.stock, 0);
  assert.equal(outOfStock.shipsFrom, "US");
});

test("spocket getAvailability: unknown stock refuses, never guesses", async () => {
  const adapter = makeAdapter();
  await assert.rejects(
    adapter.getAvailability({ variants: [{ providerVariantId: "SP-1003|-" }], destinationCountry: "US" }),
    (err) => err.code === "supplier_spocket_error" && /unknown/.test(err.message),
  );
});

test("spocket freight: no freight endpoint exists — refused, never guessed", async () => {
  const adapter = makeAdapter();
  await assert.rejects(
    adapter.quoteFreight({ destinationCountry: "US", lines: [{ providerVariantId: "SP-1001|SP-V-1", quantity: 1 }] }),
    (err) => err.code === "supplier_freight_unavailable",
  );
});

test("spocket balance: no wallet endpoint exists — refused, never faked", async () => {
  const adapter = makeAdapter();
  await assert.rejects(
    adapter.getBalance({}),
    (err) => err.code === "supplier_balance_unsupported",
  );
});

test("spocket createOrder: CONTRACT_ONLY — refuses without placing an order, and validates the idempotency key first", async () => {
  const { fetchImpl, calls } = mockFetch(routesFor());
  const adapter = createSpocketSupplierAdapter({ apiKey: "test-api-key", fetchImpl, throttleMs: 0 });
  await assert.rejects(
    adapter.createOrder({ lines: [{ providerVariantId: "SP-1001|SP-V-1", quantity: 1 }], destinationCountry: "US" }),
    (err) => err.code === "supplier_idempotency_required",
  );
  const callsBefore = calls.length;
  await assert.rejects(
    adapter.createOrder({
      idempotencyKey: "spocket-demo-key-1",
      lines: [{ providerVariantId: "SP-1001|SP-V-1", quantity: 1 }],
      destinationCountry: "US",
      currency: "USD",
    }),
    (err) => err.code === "supplier_spocket_order_unverified",
  );
  assert.equal(calls.length, callsBefore, "the refused createOrder issued no HTTP call at all");
});

test("spocket pay/cancel/dispute: no endpoints exist — refused, never faked", async () => {
  const adapter = makeAdapter();
  await assert.rejects(
    adapter.payOrder({ providerOrderId: "SP-ORD-1", amountMinor: 1000, currency: "USD" }),
    (err) => err.code === "supplier_payment_unsupported",
  );
  await assert.rejects(
    adapter.cancelOrder({ providerOrderId: "SP-ORD-1" }),
    (err) => err.code === "supplier_cancel_unsupported",
  );
  await assert.rejects(
    adapter.openDispute({ providerOrderId: "SP-ORD-1", reason: "damaged" }),
    (err) => err.code === "supplier_dispute_unsupported",
  );
});

test("spocket order status + tracking: read from the mocked order", async () => {
  const adapter = makeAdapter();
  const status = await adapter.getOrderStatus({ providerOrderId: "SP-ORD-1" });
  assert.equal(status.status, "shipped");
  const [event] = await adapter.getTracking({ providerOrderId: "SP-ORD-1" });
  assert.equal(event.trackingNumber, "1ZTESTTRACK");
  assert.equal(event.carrier, "UPS");
  assert.equal(event.providerOrderId, "SP-ORD-1");
  await assert.rejects(
    adapter.getOrderStatus({ providerOrderId: "SP-ORD-404" }),
    (err) => err.code === "supplier_order_not_found",
  );
});

test("spocket errors: 401 is an auth error, an unreachable host is unreachable", async () => {
  const { fetchImpl } = mockFetch([
    [/^GET \/products$/, () => ({ __status: 401, message: "unauthorized" })],
  ]);
  const adapter = createSpocketSupplierAdapter({ apiKey: "bad-key", fetchImpl, throttleMs: 0 });
  await assert.rejects(
    adapter.health(),
    (err) => err.code === "supplier_spocket_auth_error",
  );
  const down = createSpocketSupplierAdapter({
    apiKey: "test-api-key",
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
    throttleMs: 0,
  });
  await assert.rejects(
    down.health(),
    (err) => err.code === "supplier_spocket_unreachable",
  );
});
