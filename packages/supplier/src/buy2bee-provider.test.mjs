import test from "node:test";
import assert from "node:assert/strict";
import { createSupplierAdapter, createGatedAdapter, assertAdapterShape } from "./index.mjs";
import {
  createBuy2beeSupplierAdapter,
  buy2beeUsdToMinor,
  buy2beeVariantId,
  parseBuy2beeVariantId,
  BUY2BEE_BASE_URL,
  BUY2BEE_ENDPOINTS,
} from "./buy2bee-provider.mjs";

// DB-free: every Buy2Bee response below is mocked, shaped like the
// PROVISIONAL REST map in buy2bee-provider.mjs. Buy2Bee publishes NO
// public API docs (verified 2026-11-10), so every path, the host and
// the Bearer auth scheme are provisional and flagged as such in the
// provider header — these tests pin the provisional shape only, and
// prove the fail-closed behaviour (no sandbox host => no order, no
// live order path anywhere). No live key, no live call, no money
// moves. Mock fixtures are labelled [TEST] and use NO real brand
// names: Buy2Bee is luxury-only, but this test catalog is generic
// test data, not a real brand catalog.

// Mock sandbox host used ONLY by tests (never a real host): orders
// go here and nowhere else.
const SANDBOX_HOST = "https://sandbox.buy2bee.test";

function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method ?? "GET";
    calls.push({ url, method, body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers ?? {} });
    const u = new URL(url);
    const path = u.pathname;
    const query = Object.fromEntries(u.searchParams.entries());
    for (const [match, handler] of routes) {
      if (typeof match === "string" ? path === match || path.endsWith(match) : match.test(`${method} ${path}`)) {
        const payload = typeof handler === "function" ? handler({ url, method, body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers ?? {}, calls, query }) : handler;
        return { status: payload.__status ?? 200, ok: true, json: async () => payload };
      }
    }
    throw new Error(`unmocked Buy2Bee call: ${method} ${url}`);
  };
  return { fetchImpl, calls };
}

const categoriesPayload = {
  success: true,
  data: [
    { id: "B2B-CAT-LUX-1", name: "Luxury Handbags" },
    { id: "B2B-CAT-LUX-2", name: "Designer Apparel" },
  ],
};

const productListPayload = {
  success: true,
  data: {
    products: [
      { id: "B2B-P-001", title: "[TEST] Leather Tote 1", status: "active" },
      { id: "B2B-P-002", title: "[TEST] Silk Scarf 2", status: "active" },
    ],
    total: 2,
  },
};

const productPayload = {
  success: true,
  data: { id: "B2B-P-001", title: "[TEST] Leather Tote 1", status: "active", currency: "USD" },
};

// Sizes are the variants. Prices exercise the converter: "249.00"
// -> 24900; "199.95" -> 19995; null -> skipped (no price); a
// variant with no stock row -> skipped (stock unknown).
const variantsPayload = {
  success: true,
  data: [
    { id: "B2B-V-001", sku: "B2B-SKU-001", price: "249.00", stock: 12, currency: "USD" },
    { id: "B2B-V-002", sku: "B2B-SKU-002", price: "199.95", stock: 0, currency: "USD" },
    { id: "B2B-V-003", sku: "B2B-SKU-003", price: null, stock: 5, currency: "USD" },
    { id: "B2B-V-004", sku: "B2B-SKU-004", price: "7.255", stock: 3, currency: "USD" },
  ],
};

const stockPayload = {
  success: true,
  data: [
    { id: "B2B-V-001", stock: 12 },
    { id: "B2B-V-002", stock: 0 },
    { id: "B2B-V-003", stock: 5 },
    { id: "B2B-V-004", stock: 3 },
  ],
};

const ratesPayload = {
  success: true,
  data: [
    { service: "Standard Shipping", cost: "8.99", days: "3-6 business days", currency: "USD" },
    { service: "Express Shipping", cost: "19.50", days: 2, currency: "USD" },
    { service: "Unpriced Option", cost: null, days: 4, currency: "USD" },
  ],
};

const orderCreatePayload = {
  success: true,
  data: { id: "B2B-ORD-1", status: "created" },
};

const orderPayload = {
  success: true,
  data: { id: "B2B-ORD-1", status: "processing" },
};

const trackingPayload = {
  success: true,
  data: {
    tracking_number: "TRK-B2B-1",
    events: [{ event: "Shipment departed", at: "2026-11-10 10:00:00", carrier: "DHL" }],
  },
};

function baseRoutes() {
  return [
    ["/api/v1/categories", categoriesPayload],
    ["/api/v1/products", productListPayload],
    [/^GET \/api\/v1\/products\/B2B-P-001$/, productPayload],
    ["/api/v1/products/B2B-P-001/variants", variantsPayload],
    ["/api/v1/products/B2B-P-001/stock", stockPayload],
    ["/api/v1/shipping/rates", ratesPayload],
    [/^POST \/api\/v1\/orders$/, orderCreatePayload],
    [/^GET \/api\/v1\/orders\/B2B-ORD-1$/, orderPayload],
    ["/api/v1/orders/B2B-ORD-1/tracking", trackingPayload],
  ];
}

function makeAdapter(routes = baseRoutes(), extra = {}) {
  const { fetchImpl, calls } = mockFetch(routes);
  const adapter = createBuy2beeSupplierAdapter({ apiKey: "test-key", fetchImpl, throttleMs: 0, sandboxBaseUrl: SANDBOX_HOST, ...extra });
  return { adapter, calls };
}

const orderInput = {
  idempotencyKey: "b2b-key-1",
  lines: [{ providerVariantId: buy2beeVariantId("B2B-P-001", "B2B-V-001"), quantity: 1 }],
  destinationCountry: "US",
  shippingProvince: "California",
  shippingCity: "Los Angeles",
  shippingCustomerName: "Test Buyer",
  shippingAddress: "123 Test St",
  shippingPostcode: "90001",
  shippingTelephone: "+1-555-0100",
};

test("buy2bee money: USD decimals convert to integer minor units by string parsing, never float math", () => {
  assert.equal(buy2beeUsdToMinor("12.34"), 1234);
  assert.equal(buy2beeUsdToMinor("249.00"), 24900);
  assert.equal(buy2beeUsdToMinor(6.2), 620);
  assert.equal(buy2beeUsdToMinor("7.255"), 726); // half-up on the third decimal
  assert.equal(buy2beeUsdToMinor("0.0000"), 0);
  assert.equal(buy2beeUsdToMinor("0.10"), 10);
  assert.equal(buy2beeUsdToMinor(null), null);
  assert.equal(buy2beeUsdToMinor(undefined), null);
  assert.equal(buy2beeUsdToMinor(""), null);
  assert.equal(buy2beeUsdToMinor("not-a-price"), null);
});

test("buy2bee adapter: implements all thirteen methods and builds fail-closed without an apiKey", async () => {
  assert.throws(() => createBuy2beeSupplierAdapter({}), (err) => err.code === "supplier_adapter_not_configured");
  assert.throws(() => createBuy2beeSupplierAdapter({ fetchImpl: async () => {} }), (err) => err.code === "supplier_adapter_not_configured");
  await assert.rejects(createSupplierAdapter("buy2bee"), (err) => err.code === "supplier_adapter_not_configured");
  const { adapter } = makeAdapter();
  assertAdapterShape(adapter);
  assert.equal(adapter.providerCode, "buy2bee");
  assert.equal(adapter.sandboxOnly, true);
});

test("buy2bee auth: the apiKey rides the Authorization Bearer header, never the URL", async () => {
  const { adapter, calls } = makeAdapter();
  const health = await adapter.health({});
  assert.equal(health.ok, true);
  assert.equal(health.provider, "buy2bee");
  const call = calls.find((c) => c.url.includes("/api/v1/categories"));
  assert.ok(call, "expected a categories call");
  assert.equal(call.headers.Authorization, "Bearer test-key");
  assert.ok(!call.url.includes("test-key"), "the key must never appear in the URL");
});

test("buy2bee provisional map: the endpoint paths are the documented provisional shape (unverified — see provider header)", () => {
  assert.equal(BUY2BEE_BASE_URL, "https://api.buy2bee.com");
  assert.equal(BUY2BEE_ENDPOINTS.products, "/api/v1/products");
  assert.equal(BUY2BEE_ENDPOINTS.product("B2B-P-001"), "/api/v1/products/B2B-P-001");
  assert.equal(BUY2BEE_ENDPOINTS.variants("B2B-P-001"), "/api/v1/products/B2B-P-001/variants");
  assert.equal(BUY2BEE_ENDPOINTS.stock("B2B-P-001"), "/api/v1/products/B2B-P-001/stock");
  assert.equal(BUY2BEE_ENDPOINTS.shippingRates, "/api/v1/shipping/rates");
  assert.equal(BUY2BEE_ENDPOINTS.orders, "/api/v1/orders");
  assert.equal(BUY2BEE_ENDPOINTS.order("B2B-ORD-1"), "/api/v1/orders/B2B-ORD-1");
  assert.equal(BUY2BEE_ENDPOINTS.tracking("B2B-ORD-1"), "/api/v1/orders/B2B-ORD-1/tracking");
});

test("buy2bee search: keyword + category params map products, total comes from the payload", async () => {
  const { adapter, calls } = makeAdapter();
  const page = await adapter.searchProducts({ query: "tote", categoryId: "B2B-CAT-LUX-1" });
  assert.equal(page.total, 2);
  assert.equal(page.products[0].providerProductId, "B2B-P-001");
  assert.equal(page.products[0].title, "[TEST] Leather Tote 1");
  assert.equal(page.products[0].status, "active");
  const call = calls.find((c) => c.url.includes("/api/v1/products?") || c.url.includes("/api/v1/products?"));
  assert.ok(call.url.includes("search=tote"), `query must be sent as search, got ${call.url}`);
  assert.ok(call.url.includes("category=B2B-CAT-LUX-1"), `category must be sent, got ${call.url}`);
});

test("buy2bee product + variants: size variants priced in minor units, unpriced variant skipped, stock from the stock endpoint", async () => {
  const { adapter } = makeAdapter();
  const product = await adapter.getProduct({ providerProductId: "B2B-P-001" });
  assert.equal(product.title, "[TEST] Leather Tote 1");
  assert.equal(product.status, "active");
  const variants = await adapter.getVariants({ providerProductId: "B2B-P-001" });
  // 24900 (stock 12), 19995 (stock 0 but listed), 726 (price "7.255", stock 3); null-price variant skipped.
  assert.equal(variants.length, 3);
  const v1 = variants.find((v) => v.providerVariantId === buy2beeVariantId("B2B-P-001", "B2B-V-001"));
  assert.equal(v1.priceMinor, 24900);
  assert.equal(v1.stock, 12);
  assert.equal(v1.sku, "B2B-SKU-001");
  assert.equal(v1.currency, "USD");
  const v2 = variants.find((v) => v.providerVariantId === buy2beeVariantId("B2B-P-001", "B2B-V-002"));
  assert.equal(v2.priceMinor, 19995);
  assert.equal(v2.stock, 0);
  const v4 = variants.find((v) => v.providerVariantId === buy2beeVariantId("B2B-P-001", "B2B-V-004"));
  assert.equal(v4.priceMinor, 726);
  assert.equal(v4.stock, 3);
  assert.deepEqual(adapter.skippedVariants, [
    { providerVariantId: buy2beeVariantId("B2B-P-001", "B2B-V-003"), reason: "buy2bee_variant_no_price" },
  ]);
  assert.deepEqual(parseBuy2beeVariantId(v1.providerVariantId), { productId: "B2B-P-001", variantId: "B2B-V-001" });
  assert.equal(parseBuy2beeVariantId("no-pipe"), null);
});

test("buy2bee availability: stock rows map in-stock and out-of-stock; an unknown variant refuses, never guessed", async () => {
  const { adapter } = makeAdapter();
  const [available] = await adapter.getAvailability({ variants: [{ providerVariantId: buy2beeVariantId("B2B-P-001", "B2B-V-001") }], destinationCountry: "US" });
  assert.equal(available.inStock, true);
  assert.equal(available.stock, 12);
  assert.equal(available.shipsFrom, "buy2bee");
  const [gone] = await adapter.getAvailability({ variants: [{ providerVariantId: buy2beeVariantId("B2B-P-001", "B2B-V-002") }], destinationCountry: "US" });
  assert.equal(gone.inStock, false);
  assert.equal(gone.stock, 0);
  await assert.rejects(
    adapter.getAvailability({ variants: [{ providerVariantId: buy2beeVariantId("B2B-P-001", "B2B-V-999") }], destinationCountry: "US" }),
    (err) => err.code === "supplier_buy2bee_error" && /unknown/.test(err.message),
  );
});

test("buy2bee freight: shipping rates map priced options, '3-6 business days' parses to 3, unpriced option skipped", async () => {
  const { adapter, calls } = makeAdapter();
  const quotes = await adapter.quoteFreight({ destinationCountry: "US", lines: [{ providerVariantId: buy2beeVariantId("B2B-P-001", "B2B-V-001"), quantity: 1 }] });
  assert.equal(quotes.length, 2);
  assert.equal(quotes[0].service, "Standard Shipping");
  assert.equal(quotes[0].costMinor, 899);
  assert.equal(quotes[0].days, 3);
  assert.equal(quotes[1].service, "Express Shipping");
  assert.equal(quotes[1].costMinor, 1950);
  assert.equal(quotes[1].days, 2);
  const call = calls.find((c) => c.url.includes("/api/v1/shipping/rates"));
  assert.ok(call.url.includes("country=US"));
  assert.ok(call.url.includes("product_id=B2B-P-001"));
  assert.ok(call.url.includes("variant_id=B2B-V-001"));
});

test("buy2bee createOrder: WITHOUT a sandbox host it refuses CONTRACT_ONLY and issues no order call", async () => {
  const { fetchImpl, calls } = mockFetch(baseRoutes());
  const adapter = createBuy2beeSupplierAdapter({ apiKey: "test-key", fetchImpl, throttleMs: 0 });
  await assert.rejects(
    adapter.createOrder(orderInput),
    (err) => err.code === "supplier_buy2bee_create_order_unverified",
  );
  assert.equal(calls.filter((c) => c.url.includes("/api/v1/orders")).length, 0);
});

test("buy2bee createOrder: WITH a sandbox host it posts to the sandbox only, is idempotent, never touches production", async () => {
  const { adapter, calls } = makeAdapter();
  const first = await adapter.createOrder(orderInput);
  const second = await adapter.createOrder(orderInput);
  assert.equal(first.providerOrderId, "B2B-ORD-1");
  assert.equal(first.providerOrderId, second.providerOrderId);
  assert.equal(first.effect, "created");
  assert.equal(first.externalNumber, "b2b-key-1");
  assert.equal(first.status, "created");
  const posts = calls.filter((c) => c.url.includes("/api/v1/orders") && c.method === "POST");
  assert.equal(posts.length, 1);
  assert.ok(posts[0].url.startsWith(`${SANDBOX_HOST}/api/v1/orders`), `order must go to the sandbox host, got ${posts[0].url}`);
  assert.equal(posts[0].body.client_reference, "b2b-key-1");
  assert.equal(posts[0].body.currency, "USD");
  assert.equal(posts[0].body.shipping.postcode, "90001");
  assert.equal(posts[0].body.shipping.telephone, "+1-555-0100");
  assert.deepEqual(posts[0].body.lines, [{ product_id: "B2B-P-001", variant_id: "B2B-V-001", quantity: 1 }]);
  assert.ok(!calls.some((c) => c.url.startsWith(`${BUY2BEE_BASE_URL}/api/v1/orders`) && c.method === "POST"), "no production order call");
});

test("buy2bee createOrder: out-of-stock line refuses before any order, missing telephone refuses too", async () => {
  const routes = baseRoutes().map(([p, h]) => (p === "/api/v1/products/B2B-P-001/stock"
    ? [p, { success: true, data: [{ id: "B2B-V-001", stock: 0 }] }]
    : [p, h]));
  const { adapter, calls } = makeAdapter(routes);
  await assert.rejects(adapter.createOrder(orderInput), (err) => err.code === "supplier_out_of_stock");
  assert.equal(calls.filter((c) => c.method === "POST" && c.url.includes("/api/v1/orders")).length, 0);

  const { adapter: adapter2 } = makeAdapter();
  const { shippingTelephone, ...noPhone } = orderInput;
  await assert.rejects(adapter2.createOrder(noPhone), (err) => err.code === "supplier_order_field_missing");
  await assert.rejects(adapter2.createOrder({ ...orderInput, idempotencyKey: "" }), (err) => err.code === "supplier_idempotency_required");
});

test("buy2bee createOrder: a transport failure after send is unknown effect, never failed", async () => {
  const { fetchImpl } = mockFetch([
    ["/api/v1/products/B2B-P-001/stock", stockPayload],
    [/^POST \/api\/v1\/orders$/, () => { throw new Error("socket hangup"); }],
  ]);
  const adapter = createBuy2beeSupplierAdapter({ apiKey: "test-key", fetchImpl, throttleMs: 0, sandboxBaseUrl: SANDBOX_HOST });
  await assert.rejects(adapter.createOrder(orderInput), (err) => err.code === "supplier_order_unknown_effect");
});

test("buy2bee order status + tracking: status and tracking events map, tracking number carried", async () => {
  const { adapter } = makeAdapter();
  const status = await adapter.getOrderStatus({ providerOrderId: "B2B-ORD-1" });
  assert.equal(status.status, "processing");
  const tracking = await adapter.getTracking({ providerOrderId: "B2B-ORD-1" });
  assert.equal(tracking.length, 1);
  assert.equal(tracking[0].event, "Shipment departed");
  assert.equal(tracking[0].at, "2026-11-10 10:00:00");
  assert.equal(tracking[0].trackingNumber, "TRK-B2B-1");
  assert.equal(tracking[0].carrier, "DHL");

  const routes = baseRoutes().map(([p, h]) =>
    (p === "/api/v1/orders/B2B-ORD-1/tracking" ? [p, { success: true, data: { tracking_number: null, events: [] } }] : [p, h]));
  const untracked = makeAdapter(routes);
  assert.deepEqual(await untracked.adapter.getTracking({ providerOrderId: "B2B-ORD-1" }), []);
});

test("buy2bee errors: an API error envelope and an HTTP 500 both surface as supplier_buy2bee_error", async () => {
  const { fetchImpl } = mockFetch([
    ["/api/v1/categories", { success: false, error: { message: "invalid api key" } }],
  ]);
  const adapter = createBuy2beeSupplierAdapter({ apiKey: "bad-key", fetchImpl, throttleMs: 0 });
  await assert.rejects(adapter.health({}), (err) => err.code === "supplier_buy2bee_error" && /invalid api key/.test(err.message));

  const { fetchImpl: fetch500 } = mockFetch([
    ["/api/v1/categories", { __status: 500, message: "Internal Server Error" }],
  ]);
  const adapter500 = createBuy2beeSupplierAdapter({ apiKey: "test-key", fetchImpl: fetch500, throttleMs: 0 });
  await assert.rejects(adapter500.health({}), (err) => err.code === "supplier_buy2bee_error" && /HTTP 500/.test(err.message));
});

test("buy2bee unsupported methods: balance, pay, cancel and dispute are named errors, never fabricated data", async () => {
  const { adapter } = makeAdapter();
  await assert.rejects(adapter.getBalance({}), (err) => err.code === "supplier_balance_unsupported");
  await assert.rejects(
    adapter.payOrder({ providerOrderId: "B2B-ORD-1", amountMinor: 24900, currency: "USD" }),
    (err) => err.code === "supplier_payment_unsupported",
  );
  await assert.rejects(adapter.cancelOrder({ providerOrderId: "B2B-ORD-1" }), (err) => err.code === "supplier_cancel_unsupported");
  await assert.rejects(adapter.openDispute({ providerOrderId: "B2B-ORD-1", reason: "damaged" }), (err) => err.code === "supplier_dispute_unsupported");
});

test("buy2bee gate: createOrder is refused when the create_order capability is unverified", async () => {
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

test("buy2bee health: categories probe on the provisional host reports ok", async () => {
  const { adapter, calls } = makeAdapter();
  const health = await adapter.health({});
  assert.equal(health.ok, true);
  assert.equal(health.provider, "buy2bee");
  assert.ok(calls.some((c) => c.url.includes("/api/v1/categories")));
});
