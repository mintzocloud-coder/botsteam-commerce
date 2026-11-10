import test from "node:test";
import assert from "node:assert/strict";
import { createSupplierAdapter, createGatedAdapter, assertAdapterShape } from "./index.mjs";
import {
  createWholesale2bSupplierAdapter,
  wholesale2bUsdToMinor,
  wholesale2bVariantId,
  parseWholesale2bVariantId,
  WHOLESALE2B_BASE_URL,
} from "./wholesale2b-provider.mjs";

// DB-free: every Wholesale2B response below is mocked, shaped like
// the conventional REST/JSON contract the adapter documents in its
// header. NO wire detail is verified against the live Wholesale2B
// API — the official page publishes no endpoint reference, so every
// path, header and field here is an UNVERIFIED guess, flagged in
// wholesale2b-provider.mjs. No live key, no live call, no money
// moves. Auth is `Authorization: Bearer <apiKey>` (unverified).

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
    throw new Error(`unmocked Wholesale2B call: ${method} ${path}?${u.search}`);
  };
  return { fetchImpl, calls };
}

const productsPayload = {
  total: 2,
  products: [
    { id: "W2B-P-001", title: "[TEST] Wholesale2B Widget 1", status: "active" },
    { id: "W2B-P-002", title: "[TEST] Wholesale2B Widget 2", status: "active" },
  ],
};

const productPayload = {
  product: { id: "W2B-P-001", title: "[TEST] Wholesale2B Widget 1", status: "active" },
};

// Variant prices are plain USD decimals: 12.34 -> 1234; "7.255" ->
// 726 (half-up); numeric 6.2 -> 620. The "No price" variant is
// skipped; the "No stock" variant is skipped (stock unknown).
const variantsPayload = {
  variants: [
    { sku: "W2B-SKU-001", title: "Default", price: "12.34", stock: 42, supplier_name: "Acme Wholesale" },
    { sku: "W2B-SKU-002", title: "Deluxe", price: "7.255", stock: 0, supplier_name: "Acme Wholesale" },
    { sku: "W2B-SKU-003", title: "Numeric", price: 6.2, stock: 5, supplier_name: "Acme Wholesale" },
    { sku: "W2B-SKU-004", title: "No price", price: null, stock: 9, supplier_name: "Acme Wholesale" },
    { sku: "W2B-SKU-005", title: "No stock", price: "9.99", stock: null, supplier_name: "Acme Wholesale" },
  ],
};

const inventoryPayload = {
  inventory: [{ product_id: "W2B-P-001", variant_sku: "W2B-SKU-001", stock: 42, supplier_name: "Acme Wholesale" }],
};

const createOrderPayload = {
  order: { id: "W2B-ORD-1", client_reference: "key-1", status: "created" },
};

const orderPayload = {
  order: {
    id: "W2B-ORD-1", client_reference: "key-1", status: "processing",
    tracking_number: "TRK-W2B-1", carrier: "UPS",
    tracking_events: [{ event: "Shipment departed", at: "2026-11-10T10:00:00Z" }],
  },
};

const cancelPayload = { order: { id: "W2B-ORD-1", status: "cancelled" } };
const returnPayload = { return: { id: "W2B-RET-1", status: "opened" } };

function baseRoutes() {
  return [
    ["/v1/products", ({ query }) => {
      // /v1/products/{id} and /v1/products/{id}/variants are matched
      // by their own routes below; this route serves the list + the
      // health probe (per_page=1).
      if (query.per_page === "1" && !query.search && !query.category) return { total: 2, products: productsPayload.products };
      return productsPayload;
    }],
    [/^GET \/v1\/products\/[^/]+\/variants$/, variantsPayload],
    [/^GET \/v1\/products\/[^/]+$/, productPayload],
    ["/v1/inventory", inventoryPayload],
    ["/v1/orders", createOrderPayload],
    [/^GET \/v1\/orders\/[^/]+$/, orderPayload],
    [/^POST \/v1\/orders\/[^/]+\/cancel$/, cancelPayload],
    [/^POST \/v1\/orders\/[^/]+\/returns$/, returnPayload],
  ];
}

function makeAdapter(routes = baseRoutes(), extra = {}) {
  const { fetchImpl, calls } = mockFetch(routes);
  const adapter = createWholesale2bSupplierAdapter({ apiKey: "test-key", fetchImpl, throttleMs: 0, ...extra });
  return { adapter, calls };
}

const orderInput = {
  idempotencyKey: "key-1",
  lines: [{ providerVariantId: wholesale2bVariantId("W2B-P-001", "W2B-SKU-001"), quantity: 1 }],
  destinationCountry: "US",
  shippingProvince: "California",
  shippingCity: "Los Angeles",
  shippingCustomerName: "Test Buyer",
  shippingAddress: "123 Test St",
  shippingPostcode: "90001",
  shippingTelephone: "+1-555-0100",
};

test("wholesale2b money: USD decimals convert to integer minor units by string parsing, never float math", () => {
  assert.equal(wholesale2bUsdToMinor("12.34"), 1234);
  assert.equal(wholesale2bUsdToMinor("19.95"), 1995);
  assert.equal(wholesale2bUsdToMinor(6.2), 620);
  assert.equal(wholesale2bUsdToMinor("7.255"), 726); // half-up on the third decimal
  assert.equal(wholesale2bUsdToMinor("0.0000"), 0);
  assert.equal(wholesale2bUsdToMinor("0.10"), 10);
  assert.equal(wholesale2bUsdToMinor(null), null);
  assert.equal(wholesale2bUsdToMinor(undefined), null);
  assert.equal(wholesale2bUsdToMinor(""), null);
  assert.equal(wholesale2bUsdToMinor("not-a-price"), null);
});

test("wholesale2b adapter: implements all thirteen methods, CONTRACT_ONLY (no sandbox), fail-closed without credentials", async () => {
  assert.throws(() => createWholesale2bSupplierAdapter({}), (err) => err.code === "supplier_adapter_not_configured");
  assert.throws(() => createWholesale2bSupplierAdapter({ fetchImpl: async () => {} }), (err) => err.code === "supplier_adapter_not_configured");
  await assert.rejects(createSupplierAdapter("wholesale2b"), (err) => err.code === "supplier_adapter_not_configured");
  const { adapter } = makeAdapter();
  assertAdapterShape(adapter);
  assert.equal(adapter.providerCode, "wholesale2b");
  // No sandbox is documented for Wholesale2B, so this adapter is
  // NOT sandbox-only: createOrder is CONTRACT_ONLY instead.
  assert.equal(adapter.sandboxOnly, false);
  assert.equal(adapter.contractOnly, true);
  assert.ok(WHOLESALE2B_BASE_URL.startsWith("https://"));
});

test("wholesale2b auth: the API key rides the Authorization header on every call", async () => {
  const { adapter, calls } = makeAdapter();
  const health = await adapter.health({});
  assert.equal(health.ok, true);
  assert.equal(health.provider, "wholesale2b");
  assert.ok(calls.length > 0);
  assert.ok(calls.every((c) => c.headers.Authorization === "Bearer test-key"), "every call must carry the Bearer key");
  assert.ok(calls[0].url.startsWith(WHOLESALE2B_BASE_URL));
});

test("wholesale2b search: keyword search maps products; categoryId is an optional filter", async () => {
  const { adapter, calls } = makeAdapter();
  const page = await adapter.searchProducts({ query: "widget" });
  assert.equal(page.total, 2);
  assert.equal(page.products[0].providerProductId, "W2B-P-001");
  assert.equal(page.products[0].title, "[TEST] Wholesale2B Widget 1");
  assert.equal(page.products[0].status, "active");
  const call = calls.find((c) => c.url.includes("/v1/products?"));
  assert.ok(call.url.includes("search=widget"));
  const byCategory = await adapter.searchProducts({ query: "", categoryId: "CAT-9" });
  assert.equal(byCategory.products.length, 2);
  assert.ok(calls.some((c) => c.url.includes("category=CAT-9")));
});

test("wholesale2b product + variants: decimal prices convert, unpriced and stock-unknown variants skipped with reasons", async () => {
  const { adapter } = makeAdapter();
  const product = await adapter.getProduct({ providerProductId: "W2B-P-001" });
  assert.equal(product.title, "[TEST] Wholesale2B Widget 1");
  assert.equal(product.status, "active");
  const variants = await adapter.getVariants({ providerProductId: "W2B-P-001" });
  // 1234 (12.34, stock 42); 726 (7.255, stock 0 but listed); 620 (6.2, stock 5).
  // W2B-SKU-004 skipped (no price); W2B-SKU-005 skipped (stock unknown).
  assert.equal(variants.length, 3);
  const v1 = variants.find((v) => v.providerVariantId === wholesale2bVariantId("W2B-P-001", "W2B-SKU-001"));
  assert.equal(v1.priceMinor, 1234);
  assert.equal(v1.stock, 42);
  assert.equal(v1.sku, "W2B-SKU-001");
  assert.equal(v1.currency, "USD");
  const v2 = variants.find((v) => v.providerVariantId === wholesale2bVariantId("W2B-P-001", "W2B-SKU-002"));
  assert.equal(v2.priceMinor, 726);
  assert.equal(v2.stock, 0);
  const v3 = variants.find((v) => v.providerVariantId === wholesale2bVariantId("W2B-P-001", "W2B-SKU-003"));
  assert.equal(v3.priceMinor, 620);
  assert.equal(v3.stock, 5);
  assert.deepEqual(adapter.skippedVariants, [
    { providerVariantId: wholesale2bVariantId("W2B-P-001", "W2B-SKU-004"), reason: "wholesale2b_variant_no_price" },
    { providerVariantId: wholesale2bVariantId("W2B-P-001", "W2B-SKU-005"), reason: "wholesale2b_variant_stock_unknown" },
  ]);
  assert.deepEqual(parseWholesale2bVariantId(v1.providerVariantId), { productId: "W2B-P-001", variantSku: "W2B-SKU-001" });
  assert.equal(parseWholesale2bVariantId("no-pipe"), null);
});

test("wholesale2b availability: inventory maps in-stock, shipsFrom names the supplier", async () => {
  const { adapter } = makeAdapter();
  const [available] = await adapter.getAvailability({ variants: [{ providerVariantId: wholesale2bVariantId("W2B-P-001", "W2B-SKU-001") }], destinationCountry: "US" });
  assert.equal(available.inStock, true);
  assert.equal(available.stock, 42);
  assert.equal(available.shipsFrom, "Acme Wholesale");
});

test("wholesale2b availability: unknown stock refuses, never guessed", async () => {
  const routes = baseRoutes().map(([p, h]) => (p === "/v1/inventory"
    ? [p, { inventory: [{ product_id: "W2B-P-001", variant_sku: "W2B-SKU-001", stock: null, supplier_name: "Acme Wholesale" }] }]
    : [p, h]));
  const { adapter } = makeAdapter(routes);
  await assert.rejects(
    adapter.getAvailability({ variants: [{ providerVariantId: wholesale2bVariantId("W2B-P-001", "W2B-SKU-001") }], destinationCountry: "US" }),
    (err) => err.code === "supplier_wholesale2b_error" && /unknown/.test(err.message),
  );
});

test("wholesale2b unsupported methods: freight, balance and pay are named errors, never fabricated data", async () => {
  const { adapter } = makeAdapter();
  await assert.rejects(
    adapter.quoteFreight({ destinationCountry: "US", lines: [{ providerVariantId: wholesale2bVariantId("W2B-P-001", "W2B-SKU-001"), quantity: 1 }] }),
    (err) => err.code === "supplier_freight_unsupported",
  );
  await assert.rejects(adapter.getBalance({}), (err) => err.code === "supplier_balance_unsupported");
  await assert.rejects(
    adapter.payOrder({ providerOrderId: "W2B-ORD-1", amountMinor: 1234, currency: "USD" }),
    (err) => err.code === "supplier_payment_unsupported",
  );
});

test("wholesale2b createOrder: POST /v1/orders is idempotent on the key, no second order", async () => {
  const { adapter, calls } = makeAdapter();
  const first = await adapter.createOrder(orderInput);
  const second = await adapter.createOrder(orderInput);
  assert.equal(first.providerOrderId, "W2B-ORD-1");
  assert.equal(first.providerOrderId, second.providerOrderId);
  assert.equal(first.effect, "created");
  assert.equal(first.externalNumber, "key-1");
  assert.equal(first.status, "created");
  const creates = calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/orders"));
  assert.equal(creates.length, 1);
  assert.equal(creates[0].body.client_reference, "key-1");
  assert.equal(creates[0].body.shipping_country, "US");
  assert.equal(creates[0].body.shipping_postcode, "90001");
  assert.equal(creates[0].body.shipping_telephone, "+1-555-0100");
  assert.deepEqual(creates[0].body.lines, [{ product_id: "W2B-P-001", variant_sku: "W2B-SKU-001", quantity: 1 }]);
});

test("wholesale2b createOrder: out-of-stock line refuses before any order, missing postcode refuses too", async () => {
  const routes = baseRoutes().map(([p, h]) => (p === "/v1/inventory"
    ? [p, { inventory: [{ product_id: "W2B-P-001", variant_sku: "W2B-SKU-001", stock: 0, supplier_name: "Acme Wholesale" }] }]
    : [p, h]));
  const { adapter, calls } = makeAdapter(routes);
  await assert.rejects(adapter.createOrder(orderInput), (err) => err.code === "supplier_out_of_stock");
  assert.equal(calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/orders")).length, 0);

  const { adapter: adapter2 } = makeAdapter();
  const { shippingPostcode, ...noPostcode } = orderInput;
  await assert.rejects(adapter2.createOrder(noPostcode), (err) => err.code === "supplier_order_field_missing");
  await assert.rejects(adapter2.createOrder({ ...orderInput, idempotencyKey: "" }), (err) => err.code === "supplier_idempotency_required");
});

test("wholesale2b createOrder: a network failure after send reports unknown effect, never failed", async () => {
  const routes = baseRoutes().map(([p, h]) => (p === "/v1/orders"
    ? [p, () => { throw new Error("socket hang up"); }]
    : [p, h]));
  // mockFetch throws inside the handler before returning a response:
  // rawRequest wraps it as supplier_wholesale2b_unreachable, and
  // createOrder converts that to supplier_order_unknown_effect.
  const { fetchImpl } = mockFetch(routes);
  const adapter = createWholesale2bSupplierAdapter({ apiKey: "test-key", fetchImpl, throttleMs: 0 });
  await assert.rejects(adapter.createOrder(orderInput), (err) => err.code === "supplier_order_unknown_effect");
});

test("wholesale2b order status + tracking: GET /v1/orders/{id} maps status and tracking events", async () => {
  const { adapter } = makeAdapter();
  const status = await adapter.getOrderStatus({ providerOrderId: "W2B-ORD-1" });
  assert.equal(status.status, "processing");
  const tracking = await adapter.getTracking({ providerOrderId: "W2B-ORD-1" });
  assert.equal(tracking.length, 1);
  assert.equal(tracking[0].event, "Shipment departed");
  assert.equal(tracking[0].at, "2026-11-10T10:00:00Z");
  assert.equal(tracking[0].trackingNumber, "TRK-W2B-1");
  assert.equal(tracking[0].carrier, "UPS");

  const routes = baseRoutes().map(([p, h]) =>
    (typeof p === "object" && p.test("GET /v1/orders/x")
      ? [p, { order: { id: "W2B-ORD-1", client_reference: "key-1", status: "created" } }]
      : [p, h]));
  const untracked = makeAdapter(routes);
  assert.deepEqual(await untracked.adapter.getTracking({ providerOrderId: "W2B-ORD-1" }), []);
});

test("wholesale2b cancel + dispute: cancel posts, already-cancelled short-circuits, returns open a dispute", async () => {
  const { adapter, calls } = makeAdapter();
  const cancelled = await adapter.cancelOrder({ providerOrderId: "W2B-ORD-1" });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.alreadyCancelled, false);
  assert.ok(calls.some((c) => c.method === "POST" && c.url.endsWith("/v1/orders/W2B-ORD-1/cancel")));
  const dispute = await adapter.openDispute({ providerOrderId: "W2B-ORD-1", reason: "damaged in transit" });
  assert.equal(dispute.status, "opened");
  assert.equal(dispute.disputeId, "W2B-RET-1");
  assert.equal(dispute.providerOrderId, "W2B-ORD-1");
  const ret = calls.find((c) => c.url.endsWith("/v1/orders/W2B-ORD-1/returns"));
  assert.equal(ret.body.reason, "damaged in transit");

  const routes = baseRoutes().map(([p, h]) =>
    (typeof p === "object" && p.test("GET /v1/orders/x")
      ? [p, { order: { id: "W2B-ORD-1", client_reference: "key-1", status: "cancelled" } }]
      : [p, h]));
  const { adapter: adapter2, calls: calls2 } = makeAdapter(routes);
  const already = await adapter2.cancelOrder({ providerOrderId: "W2B-ORD-1" });
  assert.equal(already.status, "cancelled");
  assert.equal(already.alreadyCancelled, true);
  assert.equal(calls2.filter((c) => c.url.endsWith("/cancel")).length, 0);
});

test("wholesale2b gate: createOrder is refused when the create_order capability is unverified", async () => {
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

test("wholesale2b health: a products probe reports ok", async () => {
  const { adapter, calls } = makeAdapter();
  const health = await adapter.health({});
  assert.equal(health.ok, true);
  assert.equal(health.provider, "wholesale2b");
  assert.ok(calls.some((c) => c.url.includes("/v1/products?per_page=1")));
});

test("wholesale2b errors: a non-200 response surfaces as supplier_wholesale2b_error, never a silent empty result", async () => {
  const routes = [
    ["/v1/products", { __status: 401, error: { code: "unauthorized", message: "bad api key" } }],
  ];
  const { adapter } = makeAdapter(routes);
  await assert.rejects(adapter.health({}), (err) => err.code === "supplier_wholesale2b_error" && /bad api key/.test(err.message));
});
