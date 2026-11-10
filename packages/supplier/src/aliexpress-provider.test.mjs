import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createSupplierAdapter, createGatedAdapter, assertAdapterShape } from "./index.mjs";
import {
  createAliExpressSupplierAdapter,
  aliexpressUsdToMinor,
  aliexpressSign,
  aliexpressVariantId,
  parseAliExpressVariantId,
} from "./aliexpress-provider.mjs";

// DB-free: every AliExpress response below is mocked, shaped like
// the documented Dropshipping API payloads (Open Platform DS API,
// verified 2026-11-10): TOP envelope { "<method>_response": {...} },
// signed form POSTs to https://api-sg.aliexpress.com/sync. No live
// key, no live call, no money moves. Exact DS field names sit
// behind the developer login — the mocks use the documented alias
// set the adapter accepts, and the adapter header records what is
// unverified.

function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method ?? "GET";
    const params = opts.body ? Object.fromEntries(new URLSearchParams(opts.body).entries()) : {};
    calls.push({ url, method, params, headers: opts.headers ?? {} });
    const u = new URL(url);
    const path = u.pathname;
    const dsMethod = params.method ?? null;
    for (const [match, handler] of routes) {
      if (typeof match === "string" ? path === match || path.endsWith(match) : match(dsMethod, path)) {
        const payload = typeof handler === "function" ? handler({ url, method, params, calls }) : handler;
        return { status: payload.__status ?? 200, ok: true, json: async () => payload };
      }
    }
    throw new Error(`unmocked AliExpress call: ${method} ${path} method=${dsMethod}`);
  };
  return { fetchImpl, calls };
}

const searchPayload = {
  "aliexpress.ds.text.search_response": {
    result: {
      total_count: 2,
      products: [
        { product_id: "1005000000000001", product_title: "Luxury Frosted Phone Case" },
        { product_id: "1005000000000002", product_title: "Magnetic Phone Case" },
      ],
    },
  },
};

const healthSearchPayload = {
  "aliexpress.ds.text.search_response": { result: { total_count: 0, products: [] } },
};

// Prices: 1.09 -> 109; 7.255 -> 726 (half-up on third decimal);
// null price -> skipped; null stock -> skipped.
const productPayload = {
  "aliexpress.ds.product.get_response": {
    result: {
      product_id: "1005000000000001",
      product_title: "Luxury Frosted Phone Case",
      ae_item_sku: [
        { sku_id: "12000000000000001", sku_code: "AE-SKU-001", sku_price: "1.09", sku_stock: "872" },
        { sku_id: "12000000000000002", sku_code: "AE-SKU-002", sku_price: "7.255", sku_stock: "0" },
        { sku_id: "12000000000000003", sku_code: "AE-SKU-003", sku_price: null, sku_stock: "12" },
        { sku_id: "12000000000000004", sku_code: "AE-SKU-004", sku_price: "2.50", sku_stock: null },
      ],
    },
  },
};

const freightPayload = {
  "aliexpress.ds.freight.query_response": {
    result: {
      freight_list: [
        { service_name: "AliExpress Selection Standard Shipping", freight_amount: "1.99", delivery_time: "8-13" },
        { service_name: "AliExpress Premium Shipping", freight_amount: "5.50", delivery_time: "5" },
        { service_name: "Unpriced Option", freight_amount: null, delivery_time: "9" },
      ],
    },
  },
};

const orderPayload = {
  "aliexpress.trade.ds.order.get_response": {
    result: { order: { order_id: "AE-ORD-1", order_status: "WAIT_SELLER_SEND_GOODS" } },
  },
};

const trackingPayload = {
  "aliexpress.logistics.ds.trackinginfo.query_response": {
    result: {
      tracking_number: "AE-TRK-1",
      tracking_info: [{ event: "Shipment departed", time: "2026-11-10 10:00:00" }],
    },
  },
};

function baseRoutes() {
  return [
    [(dsMethod) => dsMethod === "aliexpress.ds.text.search", ({ params }) =>
      params.keywords === "test" ? healthSearchPayload : searchPayload],
    [(dsMethod) => dsMethod === "aliexpress.ds.product.get", productPayload],
    [(dsMethod) => dsMethod === "aliexpress.ds.freight.query", freightPayload],
    [(dsMethod) => dsMethod === "aliexpress.trade.ds.order.get", orderPayload],
    [(dsMethod) => dsMethod === "aliexpress.logistics.ds.trackinginfo.query", trackingPayload],
    ["/auth/token/refresh", { access_token: "tok-2", refresh_token: "ref-2" }],
  ];
}

function makeAdapter(routes = baseRoutes(), extra = {}) {
  const { fetchImpl, calls } = mockFetch(routes);
  const adapter = createAliExpressSupplierAdapter({
    appKey: "app-1", appSecret: "sec-1", accessToken: "tok-0", fetchImpl, throttleMs: 0, ...extra,
  });
  return { adapter, calls };
}

test("aliexpress money: USD decimals convert to integer minor units by string parsing, never float math", () => {
  assert.equal(aliexpressUsdToMinor("12.34"), 1234);
  assert.equal(aliexpressUsdToMinor("1.09"), 109);
  assert.equal(aliexpressUsdToMinor(6.2), 620);
  assert.equal(aliexpressUsdToMinor("7.255"), 726); // half-up on the third decimal
  assert.equal(aliexpressUsdToMinor("0.0000"), 0);
  assert.equal(aliexpressUsdToMinor(null), null);
  assert.equal(aliexpressUsdToMinor(undefined), null);
  assert.equal(aliexpressUsdToMinor(""), null);
  assert.equal(aliexpressUsdToMinor("not-a-price"), null);
});

test("aliexpress signing: HMAC-MD5 over sorted key+value, uppercase hex, sign key excluded", () => {
  const params = { method: "aliexpress.ds.text.search", app_key: "app-1", b: "2", a: "1" };
  const expected = createHmac("md5", "sec-1").update("a1app_keyapp-1b2methodaliexpress.ds.text.search", "utf8").digest("hex").toUpperCase();
  assert.equal(aliexpressSign(params, "sec-1"), expected);
  assert.match(aliexpressSign(params, "sec-1"), /^[0-9A-F]{32}$/);
  // A pre-existing sign value must not change the signature.
  assert.equal(aliexpressSign({ ...params, sign: "DEADBEEF" }, "sec-1"), expected);
});

test("aliexpress adapter: implements all thirteen methods and builds fail-closed without credentials", async () => {
  assert.throws(() => createAliExpressSupplierAdapter({}), (err) => err.code === "supplier_adapter_not_configured");
  assert.throws(() => createAliExpressSupplierAdapter({ appKey: "app-1" }), (err) => err.code === "supplier_adapter_not_configured");
  assert.throws(() => createAliExpressSupplierAdapter({ appKey: "app-1", appSecret: "sec-1" }), (err) => err.code === "supplier_adapter_not_configured");
  assert.throws(() => createAliExpressSupplierAdapter({ accessToken: "tok-0" }), (err) => err.code === "supplier_adapter_not_configured");
  assert.throws(() => createAliExpressSupplierAdapter({ appKey: "app-1", appSecret: "sec-1", fetchImpl: async () => {} }), (err) => err.code === "supplier_adapter_not_configured");
  await assert.rejects(createSupplierAdapter("aliexpress"), (err) => err.code === "supplier_adapter_not_configured");
  const { adapter } = makeAdapter();
  assertAdapterShape(adapter);
  assert.equal(adapter.providerCode, "aliexpress");
  assert.equal(adapter.contractOnlyOrder, true);
  assert.equal(adapter.sandboxOnly, false);
});

test("aliexpress auth: every call is a signed form POST with app_key, session and sign_method=hmac", async () => {
  const { adapter, calls } = makeAdapter();
  const health = await adapter.health({});
  assert.equal(health.ok, true);
  assert.equal(health.provider, "aliexpress");
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call.url.startsWith("https://api-sg.aliexpress.com/sync"), "DS calls go to the /sync gateway");
  assert.equal(call.method, "POST");
  assert.equal(call.params.method, "aliexpress.ds.text.search");
  assert.equal(call.params.app_key, "app-1");
  assert.equal(call.params.session, "tok-0");
  assert.equal(call.params.sign_method, "hmac");
  assert.equal(call.params.format, "json");
  assert.equal(call.params.v, "2.0");
  assert.match(call.params.sign, /^[0-9A-F]{32}$/);
  const { sign: _sent, ...unsigned } = call.params;
  assert.equal(call.params.sign, aliexpressSign(unsigned, "sec-1"), "signature must verify against the sent params");
});

test("aliexpress auth: an expired session refreshes the token once and retries", async () => {
  let productCalls = 0;
  const routes = [
    [(dsMethod) => dsMethod === "aliexpress.ds.product.get", () => {
      productCalls += 1;
      return productCalls === 1
        ? { error_response: { code: "27", msg: "Invalid session: token expired" } }
        : productPayload;
    }],
    ...baseRoutes(),
  ];
  const { fetchImpl, calls } = mockFetch(routes);
  const adapter = createAliExpressSupplierAdapter({
    appKey: "app-1", appSecret: "sec-1", accessToken: "tok-stale", refreshToken: "ref-0", fetchImpl, throttleMs: 0,
  });
  const product = await adapter.getProduct({ providerProductId: "1005000000000001" });
  assert.equal(product.title, "Luxury Frosted Phone Case");
  assert.ok(calls.some((c) => c.url.endsWith("/auth/token/refresh")), "expected a token refresh call");
  const retried = calls.filter((c) => c.params.method === "aliexpress.ds.product.get");
  assert.equal(retried.length, 2);
  assert.equal(retried[1].params.session, "tok-2", "retry uses the refreshed token");
});

test("aliexpress auth: an expired session with no refresh token refuses as re-authorize, never a silent loop", async () => {
  const routes = [
    [(dsMethod) => dsMethod === "aliexpress.ds.product.get", { error_response: { code: "27", msg: "Invalid session: token expired" } }],
    ...baseRoutes(),
  ];
  const { adapter, calls } = makeAdapter(routes);
  await assert.rejects(
    adapter.getProduct({ providerProductId: "1005000000000001" }),
    (err) => err.code === "supplier_aliexpress_error" && /Invalid session/.test(err.message),
  );
  assert.equal(calls.filter((c) => c.params.method === "aliexpress.ds.product.get").length, 1);
});

test("aliexpress search: ds.text.search maps products by keyword; an empty query refuses", async () => {
  const { adapter, calls } = makeAdapter();
  await assert.rejects(
    adapter.searchProducts({ query: "   " }),
    (err) => err.code === "supplier_aliexpress_search_needs_query",
  );
  await assert.rejects(
    adapter.searchProducts({}),
    (err) => err.code === "supplier_aliexpress_search_needs_query",
  );
  const page = await adapter.searchProducts({ query: "phone case" });
  assert.equal(page.total, 2);
  assert.equal(page.products[0].providerProductId, "1005000000000001");
  assert.equal(page.products[0].title, "Luxury Frosted Phone Case");
  assert.equal(page.products[0].status, "active");
  const call = calls.find((c) => c.params.method === "aliexpress.ds.text.search" && c.params.keywords === "phone case");
  assert.ok(call, "expected a ds.text.search call with the keyword");
  assert.equal(call.params.page_size, "20");
});

test("aliexpress product + variants: ds.product.get maps every SKU, unpriced and stock-unknown variants skipped", async () => {
  const { adapter } = makeAdapter();
  const product = await adapter.getProduct({ providerProductId: "1005000000000001" });
  assert.equal(product.title, "Luxury Frosted Phone Case");
  assert.equal(product.status, "active");
  const variants = await adapter.getVariants({ providerProductId: "1005000000000001" });
  assert.equal(variants.length, 2);
  const first = variants.find((v) => v.providerVariantId === aliexpressVariantId("1005000000000001", "12000000000000001"));
  assert.equal(first.priceMinor, 109);
  assert.equal(first.stock, 872);
  assert.equal(first.sku, "AE-SKU-001");
  assert.equal(first.currency, "USD");
  const second = variants.find((v) => v.providerVariantId === aliexpressVariantId("1005000000000001", "12000000000000002"));
  assert.equal(second.priceMinor, 726);
  assert.equal(second.stock, 0);
  assert.deepEqual(adapter.skippedVariants, [
    { providerVariantId: aliexpressVariantId("1005000000000001", "12000000000000003"), reason: "aliexpress_variant_no_price" },
    { providerVariantId: aliexpressVariantId("1005000000000001", "12000000000000004"), reason: "aliexpress_variant_stock_unknown" },
  ]);
  assert.equal(parseAliExpressVariantId(first.providerVariantId).skuId, "12000000000000001");
  assert.equal(parseAliExpressVariantId(first.providerVariantId).productId, "1005000000000001");
});

test("aliexpress availability: ds.product.get maps in-stock and out-of-stock, shipsFrom falls back to the platform, never a guessed country", async () => {
  const { adapter } = makeAdapter();
  const [available] = await adapter.getAvailability({ variants: [{ providerVariantId: aliexpressVariantId("1005000000000001", "12000000000000001") }], destinationCountry: "US" });
  assert.equal(available.inStock, true);
  assert.equal(available.stock, 872);
  assert.equal(available.shipsFrom, "AliExpress");
  const [gone] = await adapter.getAvailability({ variants: [{ providerVariantId: aliexpressVariantId("1005000000000001", "12000000000000002") }], destinationCountry: "US" });
  assert.equal(gone.inStock, false);
  assert.equal(gone.stock, 0);
});

test("aliexpress freight: ds.freight.query maps priced options, parses '8-13' to 8, skips the unpriced option", async () => {
  const { adapter, calls } = makeAdapter();
  const quotes = await adapter.quoteFreight({ destinationCountry: "US", lines: [{ providerVariantId: aliexpressVariantId("1005000000000001", "12000000000000001"), quantity: 1 }] });
  assert.equal(quotes.length, 2);
  assert.equal(quotes[0].service, "AliExpress Selection Standard Shipping");
  assert.equal(quotes[0].costMinor, 199);
  assert.equal(quotes[0].days, 8);
  assert.equal(quotes[1].costMinor, 550);
  assert.equal(quotes[1].days, 5);
  const call = calls.find((c) => c.params.method === "aliexpress.ds.freight.query");
  assert.equal(call.params.ship_to_country, "US");
  assert.equal(call.params.product_id, "1005000000000001");
  assert.equal(call.params.sku_id, "12000000000000001");
});

test("aliexpress freight: no priced option refuses with freight unavailable, never zero", async () => {
  const emptyFreight = [
    [(dsMethod) => dsMethod === "aliexpress.ds.freight.query", { "aliexpress.ds.freight.query_response": { result: { freight_list: [{ service_name: "Unpriced", freight_amount: null, delivery_time: "9" }] } } }],
    ...baseRoutes(),
  ];
  const { adapter } = makeAdapter(emptyFreight);
  await assert.rejects(
    adapter.quoteFreight({ destinationCountry: "US", lines: [{ providerVariantId: aliexpressVariantId("1005000000000001", "12000000000000001"), quantity: 1 }] }),
    (err) => err.code === "supplier_freight_unavailable",
  );
});

test("aliexpress createOrder: CONTRACT_ONLY — no sandbox exists, so it always refuses and never calls placeorder", async () => {
  const { adapter, calls } = makeAdapter();
  await assert.rejects(
    adapter.createOrder({
      idempotencyKey: "ae-key-1",
      lines: [{ providerVariantId: aliexpressVariantId("1005000000000001", "12000000000000001"), quantity: 1 }],
      destinationCountry: "US",
    }),
    (err) => err.code === "supplier_order_sandbox_unavailable" && /no sandbox/i.test(err.message),
  );
  await assert.rejects(
    adapter.createOrder({ lines: [] }),
    (err) => err.code === "supplier_idempotency_required",
  );
  assert.equal(calls.filter((c) => c.params.method === "aliexpress.trade.buy.placeorder").length, 0, "placeorder must never be called");
  assert.equal(calls.length, 0, "a refused createOrder issues no AliExpress call at all");
});

test("aliexpress order status + tracking: ds order get and ds trackinginfo map the order", async () => {
  const { adapter } = makeAdapter();
  const status = await adapter.getOrderStatus({ providerOrderId: "AE-ORD-1" });
  assert.equal(status.status, "WAIT_SELLER_SEND_GOODS");
  const tracking = await adapter.getTracking({ providerOrderId: "AE-ORD-1" });
  assert.equal(tracking.length, 1);
  assert.equal(tracking[0].event, "Shipment departed");
  assert.equal(tracking[0].at, "2026-11-10 10:00:00");
  assert.equal(tracking[0].trackingNumber, "AE-TRK-1");

  const routes = [
    [(dsMethod) => dsMethod === "aliexpress.logistics.ds.trackinginfo.query", { "aliexpress.logistics.ds.trackinginfo.query_response": { result: { tracking_number: null, tracking_info: [] } } }],
    ...baseRoutes(),
  ];
  const untracked = makeAdapter(routes);
  assert.deepEqual(await untracked.adapter.getTracking({ providerOrderId: "AE-ORD-1" }), []);
});

test("aliexpress unsupported methods: balance, pay, cancel and dispute are named errors, never fabricated data", async () => {
  const { adapter } = makeAdapter();
  await assert.rejects(adapter.getBalance({}), (err) => err.code === "supplier_balance_unsupported");
  await assert.rejects(
    adapter.payOrder({ providerOrderId: "AE-ORD-1", amountMinor: 109, currency: "USD" }),
    (err) => err.code === "supplier_payment_unsupported",
  );
  await assert.rejects(adapter.cancelOrder({ providerOrderId: "AE-ORD-1" }), (err) => err.code === "supplier_cancel_unsupported");
  await assert.rejects(adapter.openDispute({ providerOrderId: "AE-ORD-1", reason: "damaged" }), (err) => err.code === "supplier_dispute_unsupported");
});

test("aliexpress errors: error_response surfaces as supplier_aliexpress_error; an unrecognised envelope refuses", async () => {
  const errorRoutes = [
    [(dsMethod) => dsMethod === "aliexpress.ds.product.get", { error_response: { code: "15", msg: "Remote service error" } }],
    ...baseRoutes(),
  ];
  const { adapter } = makeAdapter(errorRoutes);
  await assert.rejects(
    adapter.getProduct({ providerProductId: "1005000000000001" }),
    (err) => err.code === "supplier_aliexpress_error" && /Remote service error/.test(err.message),
  );

  const weirdRoutes = [
    [(dsMethod) => dsMethod === "aliexpress.ds.product.get", { something_else: true }],
    ...baseRoutes(),
  ];
  const weird = makeAdapter(weirdRoutes);
  await assert.rejects(
    weird.adapter.getProduct({ providerProductId: "1005000000000001" }),
    (err) => err.code === "supplier_aliexpress_error" && /unrecognised response envelope/.test(err.message),
  );
});

test("aliexpress gate: createOrder is refused when the create_order capability is unverified", async () => {
  const { adapter } = makeAdapter();
  const gated = createGatedAdapter(adapter, async (capability) => {
    if (capability !== "health") {
      const error = new Error(`${capability} is unverified for this supplier`);
      error.code = "capability_not_verified";
      throw error;
    }
  });
  await assert.rejects(
    gated.createOrder({
      idempotencyKey: "ae-key-1",
      lines: [{ providerVariantId: aliexpressVariantId("1005000000000001", "12000000000000001"), quantity: 1 }],
      destinationCountry: "US",
    }),
    (err) => err.code === "capability_not_verified",
  );
  const health = await gated.health({});
  assert.equal(health.ok, true);
});

test("aliexpress health: ds.text.search on the /sync gateway reports ok", async () => {
  const { adapter, calls } = makeAdapter();
  const health = await adapter.health({});
  assert.equal(health.ok, true);
  assert.equal(health.provider, "aliexpress");
  assert.ok(calls.some((c) => c.params.method === "aliexpress.ds.text.search"));
});
