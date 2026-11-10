import test from "node:test";
import assert from "node:assert/strict";
import { createSupplierAdapter, createGatedAdapter, assertAdapterShape } from "./index.mjs";
import {
  createDobaSupplierAdapter,
  dobaUsdToMinor,
  dobaVariantId,
  parseDobaVariantId,
} from "./doba-provider.mjs";

// DB-free: every Doba response below is mocked. The payload shapes
// are the adapter's ASSUMED conventional REST v2.0 shapes (see the
// header of doba-provider.mjs): Doba publishes no public endpoint
// reference, so no mock below is a verified Doba payload — the
// tests prove the adapter's wire shape, money handling and gate
// behaviour only. No live key, no live call, no money moves.
// The mock base URL is a non-routable example host; the mock fetch
// never touches the network. Auth is OAuth 2.0 Bearer (per
// doba.com: "industry-standard OAuth 2.0").

const BASE_URL = "https://api.test.doba.example";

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
    throw new Error(`unmocked Doba call: ${method} ${path}?${u.search}`);
  };
  return { fetchImpl, calls };
}

const categoriesPayload = {
  data: {
    categories: [
      { id: "DOBA-CAT-100", name: "Home & Garden" },
      { id: "DOBA-CAT-200", name: "Electronics" },
    ],
    total: 2,
  },
};

const productListPayload = {
  data: {
    products: [
      { id: "DOBA-P-001", title: "Ceramic Vase Set", status: "active" },
      { id: "DOBA-P-002", title: "Wooden Wall Shelf", status: "active" },
    ],
    total: 2,
  },
};

// Price is per variant, USD decimals. "12.345" -> 1235 (half-up on
// the third decimal via the minor-unit converter); the third
// variant has no price and is skipped; the fourth has no stock.
const productDetailPayload = {
  data: {
    id: "DOBA-P-001",
    title: "Ceramic Vase Set",
    status: "active",
    variants: [
      { sku: "DOBA-SKU-001", price: "12.34", stock: 25, warehouse: "US-CA" },
      { sku: "DOBA-SKU-002", price: "12.345", stock: 0, warehouse: "US-CA" },
      { sku: "DOBA-SKU-003", price: null, stock: 9, warehouse: "US-CA" },
      { sku: "DOBA-SKU-004", price: "9.99", stock: null, warehouse: "US-CA" },
    ],
  },
};

const inventoryPayload = {
  data: { product_id: "DOBA-P-001", sku: "DOBA-SKU-001", stock: 25, in_stock: true, warehouse: "US-CA" },
};

const quotesPayload = {
  data: {
    currency: "USD",
    quotes: [
      { service: "Standard Ground", cost: "4.95", currency: "USD", days: 5 },
      { service: "Expedited", cost: "12.50", currency: "USD", days: 2 },
      { service: "Unpriced Option", cost: null, currency: "USD", days: 4 },
    ],
  },
};

const createOrderPayload = {
  data: { order_id: "DOBA-ORD-1", reference: "key-1", status: "created" },
};

const orderDetailPayload = {
  data: { order_id: "DOBA-ORD-1", reference: "key-1", status: "processing" },
};

const trackingPayload = {
  data: {
    tracking_number: "TRK-DOBA-1",
    carrier: "UPS",
    tracking_url: "https://example.invalid/track/TRK-DOBA-1",
    events: [{ event: "Shipment departed", at: "2026-11-10T10:00:00Z" }],
  },
};

function baseRoutes() {
  return [
    ["/oauth/token", { access_token: "tok-1", token_type: "Bearer", expires_in: 3600 }],
    ["/v2/categories", categoriesPayload],
    ["/v2/products", productListPayload],
    ["/v2/products/DOBA-P-001", productDetailPayload],
    ["/v2/inventory", inventoryPayload],
    ["/v2/shipping/quotes", quotesPayload],
    ["/v2/orders", createOrderPayload],
    ["/v2/orders/DOBA-ORD-1", orderDetailPayload],
    ["/v2/orders/DOBA-ORD-1/tracking", trackingPayload],
    ["/v2/orders/DOBA-ORD-1/cancel", { data: { order_id: "DOBA-ORD-1", status: "cancelled" } }],
  ];
}

function makeAdapter(routes = baseRoutes(), extra = {}) {
  const { fetchImpl, calls } = mockFetch(routes);
  const adapter = createDobaSupplierAdapter({ accessToken: "tok-0", baseUrl: BASE_URL, fetchImpl, throttleMs: 0, ...extra });
  return { adapter, calls };
}

const orderInput = {
  idempotencyKey: "key-1",
  lines: [{ providerVariantId: dobaVariantId("DOBA-P-001", "DOBA-SKU-001"), quantity: 1 }],
  destinationCountry: "US",
  shippingProvince: "California",
  shippingCity: "Los Angeles",
  shippingCustomerName: "Test Buyer",
  shippingAddress: "123 Test St",
  shippingPostcode: "90001",
  shippingTelephone: "+1-555-0100",
  logisticName: "Standard Ground",
};

test("doba money: USD decimals convert to integer minor units by string parsing, never float math", () => {
  assert.equal(dobaUsdToMinor("12.34"), 1234);
  assert.equal(dobaUsdToMinor("12.345"), 1235); // half-up on the third decimal
  assert.equal(dobaUsdToMinor("7.255"), 726);
  assert.equal(dobaUsdToMinor(6.2), 620);
  assert.equal(dobaUsdToMinor("0.10"), 10);
  assert.equal(dobaUsdToMinor(null), null);
  assert.equal(dobaUsdToMinor(undefined), null);
  assert.equal(dobaUsdToMinor(""), null);
  assert.equal(dobaUsdToMinor("not-a-price"), null);
});

test("doba adapter: implements all thirteen methods and builds fail-closed without credentials or baseUrl", async () => {
  assert.throws(() => createDobaSupplierAdapter({}), (err) => err.code === "supplier_adapter_not_configured");
  assert.throws(() => createDobaSupplierAdapter({ apiKey: "only-key" }), (err) => err.code === "supplier_adapter_not_configured");
  assert.throws(() => createDobaSupplierAdapter({ apiKey: "k", apiSecret: "s" }), (err) => err.code === "supplier_adapter_not_configured", "no baseUrl: Doba publishes none publicly, so it must be passed");
  assert.throws(() => createDobaSupplierAdapter({ accessToken: "tok-0", fetchImpl: async () => {} }), (err) => err.code === "supplier_adapter_not_configured");
  await assert.rejects(createSupplierAdapter("doba"), (err) => err.code === "supplier_adapter_not_configured");
  const { adapter } = makeAdapter();
  assertAdapterShape(adapter);
  assert.equal(adapter.providerCode, "doba");
  // No Doba sandbox is documented publicly: there is no sandbox
  // mode, and every path is CONTRACT_ONLY until live-verified.
  assert.equal(adapter.sandboxOnly, false);
  assert.equal(adapter.contractOnly, true);
  assert.equal(adapter.pathsUnverified, true);
});

test("doba auth: apiKey+apiSecret are exchanged at /oauth/token, business calls carry a Bearer token", async () => {
  const { fetchImpl, calls } = mockFetch(baseRoutes());
  const adapter = createDobaSupplierAdapter({ apiKey: "key-1", apiSecret: "sec-1", baseUrl: BASE_URL, fetchImpl, throttleMs: 0 });
  const health = await adapter.health({});
  assert.equal(health.ok, true);
  assert.equal(health.provider, "doba");
  const exchange = calls.find((c) => c.url.includes("/oauth/token"));
  assert.ok(exchange, "expected an /oauth/token call");
  assert.equal(exchange.method, "POST");
  assert.equal(exchange.body.grant_type, "client_credentials");
  assert.equal(exchange.body.client_id, "key-1");
  assert.equal(exchange.body.client_secret, "sec-1");
  const authed = calls.find((c) => c.url.includes("/v2/categories"));
  assert.ok(authed.headers.Authorization === "Bearer tok-1", "business calls carry the OAuth 2.0 Bearer token");
});

test("doba auth: a 401 re-exchanges once and retries", async () => {
  let detailCalls = 0;
  const routes = [
    ["/v2/products/DOBA-P-001", () => {
      detailCalls += 1;
      return detailCalls === 1 ? { __status: 401, error: { code: "unauthorized", message: "token expired" } } : productDetailPayload;
    }],
    ...baseRoutes().filter(([p]) => p !== "/v2/products/DOBA-P-001"),
  ];
  const { fetchImpl, calls } = mockFetch(routes);
  const adapter = createDobaSupplierAdapter({ apiKey: "key-1", apiSecret: "sec-1", accessToken: "tok-stale", baseUrl: BASE_URL, fetchImpl, throttleMs: 0 });
  const product = await adapter.getProduct({ providerProductId: "DOBA-P-001" });
  assert.equal(product.title, "Ceramic Vase Set");
  assert.ok(calls.some((c) => c.url.includes("/oauth/token")), "expected a re-exchange call");
  const retried = calls.filter((c) => c.url.includes("/v2/products/DOBA-P-001"));
  assert.equal(retried.length, 2);
  assert.equal(retried[1].headers.Authorization, "Bearer tok-1");
});

test("doba search: /v2/products maps products and passes the keyword query", async () => {
  const { adapter, calls } = makeAdapter();
  const page = await adapter.searchProducts({ query: "vase" });
  assert.equal(page.total, 2);
  assert.equal(page.products[0].providerProductId, "DOBA-P-001");
  assert.equal(page.products[0].title, "Ceramic Vase Set");
  assert.equal(page.products[0].status, "active");
  const call = calls.find((c) => c.url.includes("/v2/products?") || c.url.includes("/v2/products"));
  assert.ok(call.url.includes("search=vase"), `keyword must be sent as the search param, got ${call.url}`);
});

test("doba product + variants: prices convert to minor units, unpriced and stock-unknown variants are skipped with reasons", async () => {
  const { adapter } = makeAdapter();
  const product = await adapter.getProduct({ providerProductId: "DOBA-P-001" });
  assert.equal(product.title, "Ceramic Vase Set");
  assert.equal(product.status, "active");
  const variants = await adapter.getVariants({ providerProductId: "DOBA-P-001" });
  // SKU-001: 1234 minor, stock 25. SKU-002: "12.345" -> 1235 minor, stock 0 but listed.
  // SKU-003 skipped (no price); SKU-004 skipped (stock unknown).
  assert.equal(variants.length, 2);
  const first = variants.find((v) => v.providerVariantId === dobaVariantId("DOBA-P-001", "DOBA-SKU-001"));
  assert.equal(first.priceMinor, 1234);
  assert.equal(first.stock, 25);
  assert.equal(first.sku, "DOBA-SKU-001");
  assert.equal(first.currency, "USD");
  const second = variants.find((v) => v.providerVariantId === dobaVariantId("DOBA-P-001", "DOBA-SKU-002"));
  assert.equal(second.priceMinor, 1235);
  assert.equal(second.stock, 0);
  assert.deepEqual(adapter.skippedVariants, [
    { providerVariantId: dobaVariantId("DOBA-P-001", "DOBA-SKU-003"), reason: "doba_variant_no_price" },
    { providerVariantId: dobaVariantId("DOBA-P-001", "DOBA-SKU-004"), reason: "doba_variant_stock_unknown" },
  ]);
  assert.deepEqual(parseDobaVariantId(first.providerVariantId), { productId: "DOBA-P-001", sku: "DOBA-SKU-001" });
  assert.equal(parseDobaVariantId("no-pipe"), null);
});

test("doba availability: /v2/inventory maps stock and the US warehouse", async () => {
  const { adapter, calls } = makeAdapter();
  const [available] = await adapter.getAvailability({ variants: [{ providerVariantId: dobaVariantId("DOBA-P-001", "DOBA-SKU-001") }], destinationCountry: "US" });
  assert.equal(available.inStock, true);
  assert.equal(available.stock, 25);
  assert.equal(available.shipsFrom, "US-CA");
  const call = calls.find((c) => c.url.includes("/v2/inventory"));
  assert.ok(call.url.includes("sku=DOBA-SKU-001"));
  assert.ok(call.url.includes("product_id=DOBA-P-001"));
});

test("doba freight: /v2/shipping/quotes maps priced options, skips the unpriced option", async () => {
  const { adapter, calls } = makeAdapter();
  const quotes = await adapter.quoteFreight({ destinationCountry: "US", lines: [{ providerVariantId: dobaVariantId("DOBA-P-001", "DOBA-SKU-001"), quantity: 1 }] });
  assert.equal(quotes.length, 2);
  assert.equal(quotes[0].service, "Standard Ground");
  assert.equal(quotes[0].costMinor, 495);
  assert.equal(quotes[0].days, 5);
  assert.equal(quotes[1].costMinor, 1250);
  assert.equal(quotes[1].days, 2);
  const call = calls.find((c) => c.url.includes("/v2/shipping/quotes"));
  assert.equal(call.method, "POST");
  assert.equal(call.body.destination_country, "US");
  assert.deepEqual(call.body.items, [{ product_id: "DOBA-P-001", sku: "DOBA-SKU-001", quantity: 1 }]);
});

test("doba createOrder: POST /v2/orders is idempotent on the key, no second order call", async () => {
  const { adapter, calls } = makeAdapter();
  const first = await adapter.createOrder(orderInput);
  const second = await adapter.createOrder(orderInput);
  assert.equal(first.providerOrderId, "DOBA-ORD-1");
  assert.equal(first.providerOrderId, second.providerOrderId);
  assert.equal(first.effect, "created");
  assert.equal(first.externalNumber, "key-1");
  assert.equal(first.status, "created");
  const created = calls.filter((c) => c.url.includes("/v2/orders") && c.method === "POST" && !c.url.includes("/cancel"));
  assert.equal(created.length, 1);
  assert.equal(created[0].body.reference, "key-1");
  assert.equal(created[0].body.shipping_country, "US");
  assert.equal(created[0].body.shipping_postcode, "90001");
  assert.equal(created[0].body.shipping_telephone, "+1-555-0100");
  assert.deepEqual(created[0].body.items, [{ product_id: "DOBA-P-001", sku: "DOBA-SKU-001", quantity: 1 }]);
});

test("doba createOrder: out-of-stock line refuses before any order call, missing postcode refuses too", async () => {
  const routes = baseRoutes().map(([p, h]) => (p === "/v2/inventory"
    ? [p, { data: { product_id: "DOBA-P-001", sku: "DOBA-SKU-001", stock: 0, in_stock: false, warehouse: "US-CA" } }]
    : [p, h]));
  const { adapter, calls } = makeAdapter(routes);
  await assert.rejects(adapter.createOrder(orderInput), (err) => err.code === "supplier_out_of_stock");
  assert.equal(calls.filter((c) => c.url.endsWith("/v2/orders") && c.method === "POST").length, 0);

  const { adapter: adapter2 } = makeAdapter();
  const { shippingPostcode, ...noPostcode } = orderInput;
  await assert.rejects(adapter2.createOrder(noPostcode), (err) => err.code === "supplier_order_field_missing");
  await assert.rejects(adapter2.createOrder({ ...orderInput, idempotencyKey: "" }), (err) => err.code === "supplier_idempotency_required");
});

test("doba createOrder: a network failure after send is unknown effect, never failed", async () => {
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.pathname === "/v2/orders" && opts.method === "POST") throw new Error("socket hang up");
    if (u.pathname === "/v2/inventory") return { status: 200, json: async () => inventoryPayload };
    if (u.pathname === "/oauth/token") return { status: 200, json: async () => ({ access_token: "tok-1", expires_in: 3600 }) };
    throw new Error(`unmocked Doba call: ${opts.method ?? "GET"} ${u.pathname}`);
  };
  const adapter = createDobaSupplierAdapter({ accessToken: "tok-0", baseUrl: BASE_URL, fetchImpl, throttleMs: 0 });
  await assert.rejects(
    adapter.createOrder(orderInput),
    (err) => err.code === "supplier_order_unknown_effect",
  );
});

test("doba order status + tracking: /v2/orders/{id} and /tracking map status, carrier and events", async () => {
  const { adapter } = makeAdapter();
  const status = await adapter.getOrderStatus({ providerOrderId: "DOBA-ORD-1" });
  assert.equal(status.status, "processing");
  const tracking = await adapter.getTracking({ providerOrderId: "DOBA-ORD-1" });
  assert.equal(tracking.length, 1);
  assert.equal(tracking[0].event, "Shipment departed");
  assert.equal(tracking[0].at, "2026-11-10T10:00:00Z");
  assert.equal(tracking[0].trackingNumber, "TRK-DOBA-1");
  assert.equal(tracking[0].carrier, "UPS");

  const routes = baseRoutes().map(([p, h]) =>
    (p === "/v2/orders/DOBA-ORD-1/tracking" ? [p, { data: { tracking_number: null, carrier: null, events: [] } }] : [p, h]));
  const untracked = makeAdapter(routes);
  assert.deepEqual(await untracked.adapter.getTracking({ providerOrderId: "DOBA-ORD-1" }), []);
});

test("doba cancel: already-cancelled short-circuits, otherwise POST /v2/orders/{id}/cancel", async () => {
  const { adapter, calls } = makeAdapter();
  const cancelled = await adapter.cancelOrder({ providerOrderId: "DOBA-ORD-1" });
  assert.deepEqual(cancelled, { providerOrderId: "DOBA-ORD-1", status: "cancelled", alreadyCancelled: false });
  assert.ok(calls.some((c) => c.url.includes("/v2/orders/DOBA-ORD-1/cancel") && c.method === "POST"));

  const routes = baseRoutes().map(([p, h]) => (p === "/v2/orders/DOBA-ORD-1"
    ? [p, { data: { order_id: "DOBA-ORD-1", status: "cancelled" } }]
    : [p, h]));
  const again = makeAdapter(routes);
  const already = await again.adapter.cancelOrder({ providerOrderId: "DOBA-ORD-1" });
  assert.deepEqual(already, { providerOrderId: "DOBA-ORD-1", status: "cancelled", alreadyCancelled: true });
  assert.equal(again.calls.filter((c) => c.url.includes("/cancel")).length, 0);
});

test("doba unsupported methods: balance, pay and dispute are named errors, never fabricated data", async () => {
  const { adapter } = makeAdapter();
  await assert.rejects(adapter.getBalance({}), (err) => err.code === "supplier_balance_unsupported");
  await assert.rejects(
    adapter.payOrder({ providerOrderId: "DOBA-ORD-1", amountMinor: 1234, currency: "USD" }),
    (err) => err.code === "supplier_payment_unsupported",
  );
  await assert.rejects(adapter.openDispute({ providerOrderId: "DOBA-ORD-1", reason: "damaged" }), (err) => err.code === "supplier_dispute_unsupported");
});

test("doba gate: createOrder is refused when the create_order capability is unverified", async () => {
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

test("doba health: /v2/categories on the (assumed) base URL reports ok", async () => {
  const { adapter, calls } = makeAdapter();
  const health = await adapter.health({});
  assert.equal(health.ok, true);
  assert.equal(health.provider, "doba");
  assert.ok(calls.some((c) => c.url.startsWith(`${BASE_URL}/v2/categories`)));
});
