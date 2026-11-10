import test from "node:test";
import assert from "node:assert/strict";
import { createSupplierAdapter, createGatedAdapter, assertAdapterShape } from "./index.mjs";
import {
  createTopdawgSupplierAdapter,
  topdawgUsdToMinor,
  topdawgVariantId,
  parseTopdawgVariantId,
  TOPDAWG_TEST_BASE_URL,
  TOPDAWG_TEST_ENDPOINTS,
  TOPDAWG_TOKEN_VALIDITY_DAYS,
} from "./topdawg-provider.mjs";

// DB-free: every TopDawg response below is mocked. The endpoint
// paths and payload shapes are the TEST FIXTURE from
// topdawg-provider.mjs (TOPDAWG_TEST_ENDPOINTS on the reserved
// .invalid host) — they are NOT TopDawg's real API, which TopDawg
// does not document publicly. No live key, no live call, no money
// moves. The point of these tests is the adapter logic (money
// math, variant building, idempotency, unknown-effect handling,
// fail-closed refusals); the endpoint map itself is the one
// unverified piece and is supplied by the caller.

const STOCK = {
  "TD-P-001|TD-V-001": { stock: "42", shipsFrom: "US-FL" },
  "TD-P-001|TD-V-002": { stock: "0", shipsFrom: "US-FL" },
  "TD-P-001|TD-V-003": { stock: "12", shipsFrom: "US-FL" },
  "TD-P-001|TD-V-004": { stock: null, shipsFrom: "US-FL" },
};

const VARIANTS = [
  { id: "TD-V-001", productId: "TD-P-001", sku: "TD-SKU-001", price: "19.95", currency: "USD", stock: "42", shipsFrom: "US-FL" },
  { id: "TD-V-002", productId: "TD-P-001", sku: "TD-SKU-002", price: "7.255", currency: "USD", stock: "0", shipsFrom: "US-FL" },
  { id: "TD-V-003", productId: "TD-P-001", sku: "TD-SKU-003", price: null, currency: "USD", stock: "12", shipsFrom: "US-FL" },
  { id: "TD-V-004", productId: "TD-P-001", sku: "TD-SKU-004", price: "6.2", currency: "USD", stock: null, shipsFrom: "US-FL" },
];

function mockFetch(overrides = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method ?? "GET";
    calls.push({ url, method, body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers ?? {} });
    const u = new URL(url);
    const path = u.pathname;
    const json = (payload, status = 200) => ({ status, ok: status >= 200 && status < 300, json: async () => payload });
    if (overrides[path]) return json(await overrides[path]({ url, method, u, calls }));
    if (path === "/__test__/health") return json({ ok: true });
    if (path === "/__test__/products/search") {
      return json({
        products: [
          { id: "TD-P-001", title: "TopDawg Test Garden Hose", status: "active" },
          { id: "TD-P-002", title: "TopDawg Test Pet Bed", status: "active" },
        ],
        total: 2,
      });
    }
    if (path === "/__test__/products/TD-P-001/variants") return json({ variants: VARIANTS });
    if (path === "/__test__/products/TD-P-001") {
      return json({ id: "TD-P-001", title: "TopDawg Test Garden Hose", status: "active" });
    }
    if (path.startsWith("/__test__/products/") && !path.endsWith("/variants")) {
      return json({}); // unknown product id: no id, no title
    }
    if (path === "/__test__/availability") {
      const wanted = u.searchParams.getAll("variant");
      return json({
        availability: wanted
          .filter((v) => STOCK[v])
          .map((v) => ({ variantId: v, stock: STOCK[v].stock, shipsFrom: STOCK[v].shipsFrom })),
      });
    }
    if (path === "/__test__/orders" && method === "POST") {
      return json({ orderId: "TD-ORD-1", status: "created" });
    }
    if (path === "/__test__/orders/TD-ORD-1/tracking") {
      return json({
        events: [
          { event: "Label created", at: "2026-11-10 10:00:00", trackingNumber: "TRK-TD-1", carrier: "UPS", trackingUrl: null },
        ],
      });
    }
    if (path === "/__test__/orders/TD-ORD-1") {
      return json({ orderId: "TD-ORD-1", status: "processing" });
    }
    throw new Error(`unmocked TopDawg call: ${method} ${path}?${u.search}`);
  };
  return { fetchImpl, calls };
}

function makeAdapter(overrides = {}, extra = {}) {
  const { fetchImpl, calls } = mockFetch(overrides);
  const adapter = createTopdawgSupplierAdapter({
    apiToken: "test-token",
    baseUrl: TOPDAWG_TEST_BASE_URL,
    endpoints: TOPDAWG_TEST_ENDPOINTS,
    authScheme: "Bearer",
    fetchImpl,
    throttleMs: 0,
    ...extra,
  });
  return { adapter, calls };
}

const orderInput = {
  idempotencyKey: "td-key-1",
  lines: [{ providerVariantId: topdawgVariantId("TD-P-001", "TD-V-001"), quantity: 1 }],
  destinationCountry: "US",
  shippingProvince: "Florida",
  shippingCity: "Fort Lauderdale",
  shippingCustomerName: "Test Buyer",
  shippingAddress: "1 Test St",
  shippingPostcode: "33301",
  shippingTelephone: "+1-555-0100",
};

test("topdawg money: USD decimals convert to integer minor units by string parsing, never float math", () => {
  assert.equal(topdawgUsdToMinor("12.34"), 1234);
  assert.equal(topdawgUsdToMinor("19.95"), 1995);
  assert.equal(topdawgUsdToMinor(6.2), 620);
  assert.equal(topdawgUsdToMinor("7.255"), 726); // half-up on the third decimal
  assert.equal(topdawgUsdToMinor("0.0000"), 0);
  assert.equal(topdawgUsdToMinor("0.10"), 10);
  assert.equal(topdawgUsdToMinor("-1.25"), -125);
  assert.equal(topdawgUsdToMinor(null), null);
  assert.equal(topdawgUsdToMinor(undefined), null);
  assert.equal(topdawgUsdToMinor(""), null);
  assert.equal(topdawgUsdToMinor("not-a-price"), null);
});

test("topdawg adapter: implements all thirteen methods and builds fail-closed without credentials", async () => {
  assert.throws(() => createTopdawgSupplierAdapter({}), (err) => err.code === "supplier_adapter_not_configured");
  assert.throws(() => createTopdawgSupplierAdapter({ baseUrl: TOPDAWG_TEST_BASE_URL }), (err) => err.code === "supplier_adapter_not_configured");
  assert.throws(() => createTopdawgSupplierAdapter({ fetchImpl: async () => {} }), (err) => err.code === "supplier_adapter_not_configured");
  await assert.rejects(createSupplierAdapter("topdawg"), (err) => err.code === "supplier_adapter_not_configured");
  const { adapter } = makeAdapter();
  assertAdapterShape(adapter);
  assert.equal(adapter.providerCode, "topdawg");
  assert.equal(adapter.sandboxOnly, true);
  // Token validity is a verified official fact (Privacy Policy,
  // last modified 2025-08-01): at most 1 year, rotate annually.
  assert.equal(TOPDAWG_TOKEN_VALIDITY_DAYS, 365);
});

test("topdawg api undocumented: without a verified endpoint map no HTTP call is attempted at all", async () => {
  let fetchCalls = 0;
  const adapter = createTopdawgSupplierAdapter({
    apiToken: "test-token",
    fetchImpl: async () => { fetchCalls += 1; throw new Error("must not be called"); },
    throttleMs: 0,
  });
  for (const [name, input] of [
    ["health", {}],
    ["searchProducts", { query: "hose" }],
    ["getProduct", { providerProductId: "TD-P-001" }],
    ["getVariants", { providerProductId: "TD-P-001" }],
    ["getAvailability", { variants: [{ providerVariantId: topdawgVariantId("TD-P-001", "TD-V-001") }], destinationCountry: "US" }],
    ["createOrder", orderInput],
    ["getOrderStatus", { providerOrderId: "TD-ORD-1" }],
    ["getTracking", { providerOrderId: "TD-ORD-1" }],
  ]) {
    await assert.rejects(adapter[name](input), (err) => err.code === "supplier_topdawg_api_undocumented");
  }
  assert.equal(fetchCalls, 0, "no HTTP call may be attempted without a verified endpoint map");
});

test("topdawg auth: the caller-supplied scheme rides the Authorization header on the test host", async () => {
  const { adapter, calls } = makeAdapter();
  const health = await adapter.health({});
  assert.equal(health.ok, true);
  assert.equal(health.provider, "topdawg");
  const call = calls.find((c) => c.url.includes("/__test__/health"));
  assert.ok(call.url.startsWith("https://topdawg.test.invalid"), "test calls use the reserved .invalid host, never a real host");
  assert.equal(call.headers.Authorization, "Bearer test-token");
});

test("topdawg search + product: the test map lists products and fetches one by id", async () => {
  const { adapter, calls } = makeAdapter();
  const page = await adapter.searchProducts({ query: "garden hose" });
  assert.equal(page.total, 2);
  assert.equal(page.products[0].providerProductId, "TD-P-001");
  assert.equal(page.products[0].title, "TopDawg Test Garden Hose");
  assert.equal(page.products[0].status, "active");
  const call = calls.find((c) => c.url.includes("/__test__/products/search"));
  assert.ok(call.url.includes("q=garden+hose") || call.url.includes("q=garden%20hose"));
  const product = await adapter.getProduct({ providerProductId: "TD-P-001" });
  assert.equal(product.title, "TopDawg Test Garden Hose");
  await assert.rejects(
    adapter.getProduct({ providerProductId: "TD-P-404" }),
    (err) => err.code === "supplier_product_not_found",
  );
});

test("topdawg variants: priced variants map, unpriced and stock-unknown variants are skipped with reasons", async () => {
  const { adapter } = makeAdapter();
  const variants = await adapter.getVariants({ providerProductId: "TD-P-001" });
  // TD-V-001: "19.95" -> 1995, stock 42. TD-V-002: "7.255" -> 726, stock 0 but listed.
  // TD-V-003 skipped (no price), TD-V-004 skipped (stock unknown).
  assert.equal(variants.length, 2);
  const first = variants.find((v) => v.providerVariantId === topdawgVariantId("TD-P-001", "TD-V-001"));
  assert.equal(first.priceMinor, 1995);
  assert.equal(first.stock, 42);
  assert.equal(first.sku, "TD-SKU-001");
  assert.equal(first.currency, "USD");
  const second = variants.find((v) => v.providerVariantId === topdawgVariantId("TD-P-001", "TD-V-002"));
  assert.equal(second.priceMinor, 726);
  assert.equal(second.stock, 0);
  assert.deepEqual(adapter.skippedVariants, [
    { providerVariantId: topdawgVariantId("TD-P-001", "TD-V-003"), reason: "topdawg_variant_no_price" },
    { providerVariantId: topdawgVariantId("TD-P-001", "TD-V-004"), reason: "topdawg_variant_stock_unknown" },
  ]);
  assert.equal(parseTopdawgVariantId(first.providerVariantId).productId, "TD-P-001");
  assert.equal(parseTopdawgVariantId(first.providerVariantId).variantId, "TD-V-001");
});

test("topdawg availability: in-stock and out-of-stock map, shipsFrom names the US warehouse, unknown stock refuses", async () => {
  const { adapter } = makeAdapter();
  const [available] = await adapter.getAvailability({ variants: [{ providerVariantId: topdawgVariantId("TD-P-001", "TD-V-001") }], destinationCountry: "US" });
  assert.equal(available.inStock, true);
  assert.equal(available.stock, 42);
  assert.equal(available.shipsFrom, "US-FL");
  const [gone] = await adapter.getAvailability({ variants: [{ providerVariantId: topdawgVariantId("TD-P-001", "TD-V-002") }], destinationCountry: "US" });
  assert.equal(gone.inStock, false);
  assert.equal(gone.stock, 0);
  await assert.rejects(
    adapter.getAvailability({ variants: [{ providerVariantId: topdawgVariantId("TD-P-001", "TD-V-404") }], destinationCountry: "US" }),
    (err) => err.code === "supplier_topdawg_error" && /unknown/.test(err.message),
  );
});

test("topdawg createOrder: posts to the test map only, is idempotent on the key, no second order", async () => {
  const { adapter, calls } = makeAdapter();
  const first = await adapter.createOrder(orderInput);
  const second = await adapter.createOrder(orderInput);
  assert.equal(first.providerOrderId, "TD-ORD-1");
  assert.equal(first.providerOrderId, second.providerOrderId);
  assert.equal(first.effect, "created");
  assert.equal(first.externalNumber, "td-key-1");
  assert.equal(first.status, "created");
  const created = calls.filter((c) => c.url.includes("/__test__/orders") && c.method === "POST");
  assert.equal(created.length, 1);
  assert.ok(created[0].url.startsWith("https://topdawg.test.invalid"), "orders go to the test host only");
  assert.equal(created[0].body.idempotencyKey, "td-key-1");
  assert.equal(created[0].body.shippingPostcode, "33301");
  assert.equal(created[0].body.shippingTelephone, "+1-555-0100");
  assert.deepEqual(created[0].body.lines, [{ productId: "TD-P-001", variantId: "TD-V-001", quantity: 1 }]);
  assert.ok(!calls.some((c) => c.url.includes("topdawg.com")), "no call ever touches topdawg.com");
});

test("topdawg createOrder: out-of-stock line refuses before any order, missing telephone refuses too", async () => {
  const { adapter, calls } = makeAdapter({
    "/__test__/availability": async () => ({
      availability: [{ variantId: topdawgVariantId("TD-P-001", "TD-V-001"), stock: "0", shipsFrom: "US-FL" }],
    }),
  });
  await assert.rejects(adapter.createOrder(orderInput), (err) => err.code === "supplier_out_of_stock");
  assert.equal(calls.filter((c) => c.url.includes("/__test__/orders") && c.method === "POST").length, 0);

  const { adapter: adapter2 } = makeAdapter();
  const { shippingTelephone, ...noPhone } = orderInput;
  await assert.rejects(adapter2.createOrder(noPhone), (err) => err.code === "supplier_order_field_missing");
  await assert.rejects(adapter2.createOrder({ ...orderInput, idempotencyKey: "" }), (err) => err.code === "supplier_idempotency_required");
});

test("topdawg createOrder: a transport failure after send is UNKNOWN effect, never FAILED", async () => {
  const { fetchImpl } = mockFetch({
    "/__test__/orders": async () => { throw new Error("connection reset"); },
  });
  const adapter = createTopdawgSupplierAdapter({
    apiToken: "test-token",
    baseUrl: TOPDAWG_TEST_BASE_URL,
    endpoints: TOPDAWG_TEST_ENDPOINTS,
    authScheme: "Bearer",
    fetchImpl,
    throttleMs: 0,
  });
  await assert.rejects(adapter.createOrder(orderInput), (err) => err.code === "supplier_order_unknown_effect");
});

test("topdawg order status + tracking: status resolves, tracking maps events with carrier", async () => {
  const { adapter } = makeAdapter();
  const status = await adapter.getOrderStatus({ providerOrderId: "TD-ORD-1" });
  assert.equal(status.status, "processing");
  const tracking = await adapter.getTracking({ providerOrderId: "TD-ORD-1" });
  assert.equal(tracking.length, 1);
  assert.equal(tracking[0].event, "Label created");
  assert.equal(tracking[0].at, "2026-11-10 10:00:00");
  assert.equal(tracking[0].trackingNumber, "TRK-TD-1");
  assert.equal(tracking[0].carrier, "UPS");

  const empty = makeAdapter({
    "/__test__/orders/TD-ORD-1/tracking": async () => ({ events: [] }),
  });
  assert.deepEqual(await empty.adapter.getTracking({ providerOrderId: "TD-ORD-1" }), []);
});

test("topdawg undocumented methods: freight, balance, pay, cancel and dispute are named errors even with a map", async () => {
  const { adapter } = makeAdapter();
  await assert.rejects(
    adapter.quoteFreight({ destinationCountry: "US", lines: [{ providerVariantId: topdawgVariantId("TD-P-001", "TD-V-001"), quantity: 1 }] }),
    (err) => err.code === "supplier_topdawg_api_undocumented" && /freight/.test(err.message),
  );
  await assert.rejects(adapter.getBalance({}), (err) => err.code === "supplier_topdawg_api_undocumented");
  await assert.rejects(
    adapter.payOrder({ providerOrderId: "TD-ORD-1", amountMinor: 1995, currency: "USD" }),
    (err) => err.code === "supplier_topdawg_api_undocumented",
  );
  await assert.rejects(adapter.cancelOrder({ providerOrderId: "TD-ORD-1" }), (err) => err.code === "supplier_topdawg_api_undocumented");
  await assert.rejects(adapter.openDispute({ providerOrderId: "TD-ORD-1", reason: "damaged" }), (err) => err.code === "supplier_topdawg_api_undocumented");
});

test("topdawg gate: createOrder is refused when the create_order capability is unverified", async () => {
  const { adapter } = makeAdapter();
  const gated = createGatedAdapter(adapter, async (capability) => {
    if (capability !== "health") {
      const error = new Error(`${capability} is unverified for this supplier`);
      error.code = "capability_not_verified";
      throw error;
    }
  });
  await assert.rejects(gated.createOrder(orderInput), (err) => err.code === "capability_not_verified");
  const health = await gated.health({});
  assert.equal(health.ok, true);
});
