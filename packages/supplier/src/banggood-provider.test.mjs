import test from "node:test";
import assert from "node:assert/strict";
import { createSupplierAdapter, createGatedAdapter, assertAdapterShape } from "./index.mjs";
import {
  createBanggoodSupplierAdapter,
  banggoodUsdToMinor,
  banggoodCountryName,
  banggoodVariantId,
  parseBanggoodVariantId,
} from "./banggood-provider.mjs";

// DB-free: every Banggood response below is mocked, shaped like the
// real Open Platform v1 payloads (api.banggood.com docs, verified
// 2026-11-10). No live key, no live call, no money moves. Success
// is code 0; the token rides the `access_token` query parameter.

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
    throw new Error(`unmocked Banggood call: ${method} ${path}?${u.search}`);
  };
  return { fetchImpl, calls };
}

const categoryPayload = {
  code: 0, page: 1, page_total: 1, cat_total: 2, page_size: 500, lang: "en",
  cat_list: [
    { cat_id: "1753", cat_name: "RC Cars", parent_id: "1696" },
    { cat_id: "22", cat_name: "iPod accessories", parent_id: "1696" },
  ],
};

const productListPayload = {
  code: 0, page: 1, page_total: 1, product_total: 2, page_size: 20, lang: "en",
  product_list: [
    { product_id: "1083552", cat_id: "1753", product_name: "WLtoys RC Car", img: "https://img1.banggood.com/thu/view", meta_desc: "WLtoys RC Car", add_date: "2016-09-01 09:59:40", modify_date: "2016-09-01 09:59:53" },
    { product_id: "1083553", cat_id: "1753", product_name: "WLtoys RC Truck", img: "https://img1.banggood.com/thu/view", meta_desc: "WLtoys RC Truck", add_date: "2016-09-01 09:59:40", modify_date: "2016-09-01 09:59:53" },
  ],
};

// Price = warehouse_price + poa_price (doc formula). CN warehouse
// 19.95 + Pure white 0.0000 = 19.95; CN + Black 7.255 = 27.21
// (half-up on the third decimal via the minor-unit adder).
const productInfoPayload = {
  code: 0, weight: 0.65, product_name: "Digoo Series Goods", lang: "en",
  poa_list: [
    { option_id: 1, option_name: "Color", option_values: [
      { poa_id: "15219", poa_name: "Pure white", poa: "POA1072154", poa_price: "0.0000" },
      { poa_id: "15220", poa_name: "Black", poa: "POA1072155", poa_price: "7.255" },
      { poa_id: "15221", poa_name: "No price", poa: "POA1072156", poa_price: null },
    ] },
  ],
  warehouse_list: [
    { warehouse: "CN", warehouse_price: 19.95 },
    { warehouse: "USA", warehouse_price: "22.50" },
  ],
  image_list: {},
  description: "Test product.",
};

const stocksPayload = {
  code: 0, lang: "en",
  stocks: [
    { warehouse: "CN", stock_list: [
      { poa_id: "15219", poa: "POA1072154", stock: "556", stock_msg: "In stock, usually dispatched in 1 business day" },
      { poa_id: "15220", poa: "POA1072155", stock: "0", stock_msg: "Out of stock" },
      { poa_id: "15221", poa: "POA1072156", stock: "12", stock_msg: "In stock" },
    ] },
    { warehouse: "USA", stock_list: [
      { poa_id: "15219", poa: "POA1072154", stock: "10", stock_msg: "In stock" },
      { poa_id: "15220", poa: "POA1072155", stock: "4", stock_msg: "In stock" },
      { poa_id: "15221", poa: "POA1072156", stock: "3", stock_msg: "In stock" },
    ] },
  ],
};

const shipmentsPayload = {
  code: 0, currency: "USD", lang: "en",
  shipment_list: [
    { shipmethod_code: "cndhl_cndhl", shipmethod_name: "Expedited Shipping Service", shipday: "5-8 business days", shipfee: "10.92" },
    { shipmethod_code: "airmail_airmail", shipmethod_name: "Standard Shipping", shipday: "12", shipfee: "3.50" },
    { shipmethod_code: "free_free", shipmethod_name: "Unpriced Option", shipday: "9", shipfee: null },
  ],
};

const importOrderPayload = {
  code: 0, sale_record_id: "key-1", product_total: 1, success_total: 1, failure_total: 0, lang: "en",
};

const orderInfoPayload = {
  code: 0, lang: "en",
  sale_record_id_list: [
    { sale_record_id: "key-1", order_list: [
      { order_id: "BG-ORD-1", status: "Payment Pending", currency: "USD", shipmethod_code: "airmail_airmail", total_amount: "23.45", sub_amount: "19.95", ds_discount: "0", shipfee: "3.50", product_list: [{ product_id: "1083552", warehouse: "CN", quantity: "1", poa_id: "15219" }] },
    ], user_info: { delivery_country: "united states", delivery_name: "Test Buyer", delivery_street_address: "123 Test St", delivery_street_address2: "", delivery_state: "California", delivery_city: "Los Angeles" } },
  ],
};

const orderHistoryPayload = {
  code: 0, track_number: "TRK-BG-1", lang: "en",
  order_history: [{ status: "Payment Pending", date_add: "2016-09-17 03:29:30" }],
};

const trackInfoPayload = {
  code: 0, lang: "en",
  track_info: [{ event: "Shipment departed", time: "2016-09-18 10:00:00" }],
};

function baseRoutes() {
  return [
    ["/getAccessToken", { code: 0, access_token: "tok-1", expires_in: 7200 }],
    ["/cgi-bin/category/info", categoryPayload],
    ["/product/getProductList", productListPayload],
    ["/product/getProductInfo", productInfoPayload],
    ["/product/getStocks", stocksPayload],
    ["/product/getShipments", shipmentsPayload],
    ["/order/importOrder", importOrderPayload],
    ["/order/getOrderInfo", orderInfoPayload],
    ["/order/getOrderHistory", orderHistoryPayload],
    ["/order/getTrackInfo", trackInfoPayload],
  ];
}

function makeAdapter(routes = baseRoutes(), extra = {}) {
  const { fetchImpl, calls } = mockFetch(routes);
  const adapter = createBanggoodSupplierAdapter({ accessToken: "tok-0", fetchImpl, throttleMs: 0, ...extra });
  return { adapter, calls };
}

const orderInput = {
  idempotencyKey: "key-1",
  lines: [{ providerVariantId: banggoodVariantId("1083552", "CN", "15219"), quantity: 1 }],
  destinationCountry: "US",
  shippingProvince: "California",
  shippingCity: "Los Angeles",
  shippingCustomerName: "Test Buyer",
  shippingAddress: "123 Test St",
  shippingPostcode: "90001",
  shippingTelephone: "+1-555-0100",
  logisticName: "airmail_airmail",
};

test("banggood money: USD decimals convert to integer minor units by string parsing, never float math", () => {
  assert.equal(banggoodUsdToMinor("12.34"), 1234);
  assert.equal(banggoodUsdToMinor("19.95"), 1995);
  assert.equal(banggoodUsdToMinor(6.2), 620);
  assert.equal(banggoodUsdToMinor("7.255"), 726); // half-up on the third decimal
  assert.equal(banggoodUsdToMinor("0.0000"), 0);
  assert.equal(banggoodUsdToMinor("0.10"), 10);
  assert.equal(banggoodUsdToMinor(null), null);
  assert.equal(banggoodUsdToMinor(undefined), null);
  assert.equal(banggoodUsdToMinor(""), null);
  assert.equal(banggoodUsdToMinor("not-a-price"), null);
});

test("banggood adapter: implements all thirteen methods and builds fail-closed without credentials", async () => {
  assert.throws(() => createBanggoodSupplierAdapter({}), (err) => err.code === "supplier_adapter_not_configured");
  assert.throws(() => createBanggoodSupplierAdapter({ appId: "only-id" }), (err) => err.code === "supplier_adapter_not_configured");
  assert.throws(() => createBanggoodSupplierAdapter({ fetchImpl: async () => {} }), (err) => err.code === "supplier_adapter_not_configured");
  await assert.rejects(createSupplierAdapter("banggood"), (err) => err.code === "supplier_adapter_not_configured");
  const { adapter } = makeAdapter();
  assertAdapterShape(adapter);
  assert.equal(adapter.providerCode, "banggood");
  assert.equal(adapter.sandboxOnly, true);
});

test("banggood auth: appId+appSecret are exchanged at /getAccessToken, token rides the access_token query param", async () => {
  const { fetchImpl, calls } = mockFetch(baseRoutes());
  const adapter = createBanggoodSupplierAdapter({ appId: "app-1", appSecret: "sec-1", fetchImpl, throttleMs: 0 });
  const health = await adapter.health({});
  assert.equal(health.ok, true);
  assert.equal(health.provider, "banggood");
  const exchange = calls.find((c) => c.url.includes("/getAccessToken"));
  assert.ok(exchange, "expected a getAccessToken call");
  assert.ok(exchange.url.includes("app_id=app-1"), "app_id must be a query param");
  assert.ok(exchange.url.includes("app_secret=sec-1"), "app_secret must be a query param");
  const authed = calls.find((c) => c.url.includes("/cgi-bin/category/info"));
  assert.ok(authed.url.includes("access_token=tok-1"), "business calls carry access_token as a query param");
  assert.equal(authed.headers["CJ-Access-Token"], undefined);
});

test("banggood auth: an expired token (21020) re-exchanges once and retries", async () => {
  let infoCalls = 0;
  const routes = [
    ["/product/getProductInfo", () => {
      infoCalls += 1;
      return infoCalls === 1
        ? { code: 21020, msg: "Expired TOKEN", lang: "en" }
        : productInfoPayload;
    }],
    ...baseRoutes().filter(([p]) => p !== "/product/getProductInfo"),
  ];
  const { fetchImpl, calls } = mockFetch(routes);
  const adapter = createBanggoodSupplierAdapter({ appId: "app-1", appSecret: "sec-1", accessToken: "tok-stale", fetchImpl, throttleMs: 0 });
  const product = await adapter.getProduct({ providerProductId: "1083552" });
  assert.equal(product.title, "Digoo Series Goods");
  assert.ok(calls.some((c) => c.url.includes("/getAccessToken")), "expected a re-exchange call");
  const retried = calls.filter((c) => c.url.includes("/product/getProductInfo"));
  assert.equal(retried.length, 2);
  assert.ok(retried[1].url.includes("access_token=tok-1"), "retry uses the fresh token");
});

test("banggood search: GetProductList maps products by category; without a categoryId it refuses (no keyword search)", async () => {
  const { adapter, calls } = makeAdapter();
  await assert.rejects(
    adapter.searchProducts({ query: "rc car" }),
    (err) => err.code === "supplier_banggood_search_needs_category",
  );
  const page = await adapter.searchProducts({ categoryId: "1753" });
  assert.equal(page.total, 2);
  assert.equal(page.products[0].providerProductId, "1083552");
  assert.equal(page.products[0].title, "WLtoys RC Car");
  assert.equal(page.products[0].status, "active");
  const call = calls.find((c) => c.url.includes("/product/getProductList"));
  assert.ok(call.url.includes("cat_id=1753"));
});

test("banggood product + variants: warehouse_price + poa_price per variant, unpriced variant skipped, stock from getStocks", async () => {
  const { adapter } = makeAdapter();
  const product = await adapter.getProduct({ providerProductId: "1083552" });
  assert.equal(product.title, "Digoo Series Goods");
  assert.equal(product.status, "active");
  const variants = await adapter.getVariants({ providerProductId: "1083552" });
  // CN: 1995+0=1995 (poa 15219), 1995+726=2721 (poa 15220, stock 0 but listed), poa 15221 skipped (no price)
  // USA: 2250+0=2250, 2250+726=2976, poa 15221 skipped (no price)
  assert.equal(variants.length, 4);
  const cnWhite = variants.find((v) => v.providerVariantId === banggoodVariantId("1083552", "CN", "15219"));
  assert.equal(cnWhite.priceMinor, 1995);
  assert.equal(cnWhite.stock, 556);
  assert.equal(cnWhite.sku, "POA1072154");
  assert.equal(cnWhite.currency, "USD");
  const cnBlack = variants.find((v) => v.providerVariantId === banggoodVariantId("1083552", "CN", "15220"));
  assert.equal(cnBlack.priceMinor, 2721);
  assert.equal(cnBlack.stock, 0);
  const usaWhite = variants.find((v) => v.providerVariantId === banggoodVariantId("1083552", "USA", "15219"));
  assert.equal(usaWhite.priceMinor, 2250);
  assert.equal(usaWhite.stock, 10);
  assert.deepEqual(adapter.skippedVariants, [
    { providerVariantId: banggoodVariantId("1083552", "CN", "15221"), reason: "banggood_variant_no_price" },
    { providerVariantId: banggoodVariantId("1083552", "USA", "15221"), reason: "banggood_variant_no_price" },
  ]);
  assert.equal(parseBanggoodVariantId(cnWhite.providerVariantId).warehouse, "CN");
  assert.equal(parseBanggoodVariantId(cnWhite.providerVariantId).poaId, "15219");
});

test("banggood availability: getStocks maps in-stock and out-of-stock, shipsFrom names the warehouse", async () => {
  const { adapter } = makeAdapter();
  const [available] = await adapter.getAvailability({ variants: [{ providerVariantId: banggoodVariantId("1083552", "CN", "15219") }], destinationCountry: "US" });
  assert.equal(available.inStock, true);
  assert.equal(available.stock, 556);
  assert.equal(available.shipsFrom, "CN");
  const [gone] = await adapter.getAvailability({ variants: [{ providerVariantId: banggoodVariantId("1083552", "CN", "15220") }], destinationCountry: "US" });
  assert.equal(gone.inStock, false);
  assert.equal(gone.stock, 0);
});

test("banggood freight: GetShipments maps priced options, parses '5-8 business days' to 5, skips the unpriced option", async () => {
  const { adapter, calls } = makeAdapter();
  const quotes = await adapter.quoteFreight({ destinationCountry: "US", lines: [{ providerVariantId: banggoodVariantId("1083552", "CN", "15219"), quantity: 1 }] });
  assert.equal(quotes.length, 2);
  assert.equal(quotes[0].service, "Expedited Shipping Service");
  assert.equal(quotes[0].costMinor, 1092);
  assert.equal(quotes[0].days, 5);
  assert.equal(quotes[1].costMinor, 350);
  assert.equal(quotes[1].days, 12);
  const call = calls.find((c) => c.url.includes("/product/getShipments"));
  assert.ok(call.url.includes("country=united+states") || call.url.includes("country=united%20states"), `country must be the Banggood English name, got ${call.url}`);
  assert.ok(call.url.includes("warehouse=CN"));
  assert.ok(call.url.includes("poa_id=15219"));
  assert.equal(banggoodCountryName("US"), "united states");
  assert.equal(banggoodCountryName("GB"), "united kingdom");
  assert.equal(banggoodCountryName("XX"), null);
  await assert.rejects(
    adapter.quoteFreight({ destinationCountry: "XX", lines: [{ providerVariantId: banggoodVariantId("1083552", "CN", "15219"), quantity: 1 }] }),
    (err) => err.code === "supplier_banggood_country_unsupported",
  );
});

test("banggood createOrder: ImportOrder goes to the apibeta TEST host only, is idempotent on the key, no second import", async () => {
  const { adapter, calls } = makeAdapter();
  const first = await adapter.createOrder(orderInput);
  const second = await adapter.createOrder(orderInput);
  assert.equal(first.providerOrderId, "key-1");
  assert.equal(first.providerOrderId, second.providerOrderId);
  assert.equal(first.effect, "created");
  assert.equal(first.externalNumber, "key-1");
  assert.equal(first.status, "imported"); // imported, NOT paid: payment is on banggood.com
  const imports = calls.filter((c) => c.url.includes("/order/importOrder"));
  assert.equal(imports.length, 1);
  assert.ok(imports[0].url.startsWith("https://apibeta.banggood.com"), "ImportOrder must use the test host, never production");
  assert.ok(imports[0].url.includes("apiTest=1"), "ImportOrder must carry apiTest=1");
  assert.equal(imports[0].method, "POST");
  assert.equal(imports[0].body.sale_record_id, "key-1");
  assert.equal(imports[0].body.delivery_country, "united states");
  assert.equal(imports[0].body.delivery_postcode, "90001");
  assert.equal(imports[0].body.delivery_telephone, "+1-555-0100");
  assert.deepEqual(imports[0].body.product_list, [{ product_id: "1083552", poa_id: "15219", quantity: 1, Warehouse: "CN", shipmethod_code: "airmail_airmail" }]);
  assert.ok(!calls.some((c) => c.url.startsWith("https://api.banggood.com/order/importOrder")), "no production ImportOrder call");
});

test("banggood createOrder: out-of-stock line refuses before any import, missing telephone refuses too", async () => {
  const routes = baseRoutes().map(([p, h]) => (p === "/product/getStocks"
    ? [p, { code: 0, lang: "en", stocks: [{ warehouse: "CN", stock_list: [{ poa_id: "15219", poa: "POA1072154", stock: "0", stock_msg: "Out of stock" }] }] }]
    : [p, h]));
  const { adapter, calls } = makeAdapter(routes);
  await assert.rejects(adapter.createOrder(orderInput), (err) => err.code === "supplier_out_of_stock");
  assert.equal(calls.filter((c) => c.url.includes("/order/importOrder")).length, 0);

  const { adapter: adapter2 } = makeAdapter();
  const { shippingTelephone, ...noPhone } = orderInput;
  await assert.rejects(adapter2.createOrder(noPhone), (err) => err.code === "supplier_order_field_missing");
  await assert.rejects(adapter2.createOrder({ ...orderInput, idempotencyKey: "" }), (err) => err.code === "supplier_idempotency_required");
});

test("banggood createOrder: a failed import (failure_total > 0) refuses with the Banggood error", async () => {
  const routes = baseRoutes().map(([p, h]) => (p === "/order/importOrder"
    ? [p, { code: 0, sale_record_id: "key-1", product_total: 1, success_total: 0, failure_total: 1, failure_list: [{ product_id: "1083552", poa_id: "15219", warehouse: "CN", quantity: 1, shipmethod_code: "airmail_airmail", error_desc: "Error poa" }], lang: "en" }]
    : [p, h]));
  const { adapter } = makeAdapter(routes);
  await assert.rejects(adapter.createOrder(orderInput), (err) => err.code === "supplier_banggood_error" && /Error poa/.test(err.message));
});

test("banggood order status + tracking: GetOrderInfo resolves the order, GetTrackInfo maps events", async () => {
  const { adapter } = makeAdapter();
  const status = await adapter.getOrderStatus({ providerOrderId: "key-1" });
  assert.equal(status.status, "Payment Pending");
  const tracking = await adapter.getTracking({ providerOrderId: "key-1" });
  assert.equal(tracking.length, 1);
  assert.equal(tracking[0].event, "Shipment departed");
  assert.equal(tracking[0].at, "2016-09-18 10:00:00");
  assert.equal(tracking[0].trackingNumber, "TRK-BG-1");

  const routes = baseRoutes().map(([p, h]) =>
    (p === "/order/getTrackInfo" ? [p, { code: 0, lang: "en", track_info: [] }] : [p, h]));
  const untracked = makeAdapter(routes);
  assert.deepEqual(await untracked.adapter.getTracking({ providerOrderId: "key-1" }), []);
});

test("banggood unsupported methods: balance, pay, cancel and dispute are named errors, never fabricated data", async () => {
  const { adapter } = makeAdapter();
  await assert.rejects(adapter.getBalance({}), (err) => err.code === "supplier_balance_unsupported");
  await assert.rejects(
    adapter.payOrder({ providerOrderId: "key-1", amountMinor: 2345, currency: "USD" }),
    (err) => err.code === "supplier_payment_unsupported",
  );
  await assert.rejects(adapter.cancelOrder({ providerOrderId: "key-1" }), (err) => err.code === "supplier_cancel_unsupported");
  await assert.rejects(adapter.openDispute({ providerOrderId: "key-1", reason: "damaged" }), (err) => err.code === "supplier_dispute_unsupported");
});

test("banggood gate: createOrder is refused when the create_order capability is unverified", async () => {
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

test("banggood health: GetCategoryList on the production path reports ok", async () => {
  const { adapter, calls } = makeAdapter();
  const health = await adapter.health({});
  assert.equal(health.ok, true);
  assert.equal(health.provider, "banggood");
  assert.ok(calls.some((c) => c.url.includes("/cgi-bin/category/info")));
});
