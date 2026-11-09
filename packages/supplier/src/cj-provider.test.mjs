import test from "node:test";
import assert from "node:assert/strict";
import { createSupplierAdapter, createGatedAdapter, assertAdapterShape } from "./index.mjs";
import { createCjSupplierAdapter, cjUsdToMinor } from "./cj-provider.mjs";

// DB-free: every CJ response below is mocked, shaped like the real
// CJ API 2.0 payloads (developers.cjdropshipping.com, verified
// 2026-11-10). No live key, no live call, no money moves.

function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method ?? "GET";
    calls.push({ url, method, body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers ?? {} });
    const path = String(url).replace("https://developers.cjdropshipping.com/api2.0/v1", "");
    for (const [match, handler] of routes) {
      if (typeof match === "string" ? path.startsWith(match) : match.test(`${method} ${path}`)) {
        const payload = typeof handler === "function" ? handler({ url, method, body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers ?? {}, calls }) : handler;
        return { status: payload.__status ?? 200, ok: true, json: async () => payload };
      }
    }
    throw new Error(`unmocked CJ call: ${method} ${path}`);
  };
  return { fetchImpl, calls };
}

const listV2Payload = {
  code: 200,
  message: "success",
  data: {
    total: 2,
    list: [
      { id: "1001", nameEn: "Test Tee", sku: "SPU-TEE", sellPrice: "12.34", categoryId: "cat-1", saleStatus: 3, warehouseInventoryNum: 50, deliveryCycle: 5 },
      { id: "1002", nameEn: "Old Mug", sku: "SPU-MUG", sellPrice: "4.50", categoryId: "cat-2", saleStatus: 1, warehouseInventoryNum: 0, deliveryCycle: 7 },
    ],
  },
};

const queryPayload = {
  code: 200,
  message: "success",
  data: {
    pid: "1001",
    productNameEn: "Test Tee",
    productSku: "SPU-TEE",
    sellPrice: "12.34",
    categoryId: "cat-1",
    variants: [
      { vid: "v1", variantNameEn: "Black S", variantSku: "SKU-1", variantSellPrice: "9.99", variantKey: "Black-S" },
      { vid: "v2", variantNameEn: "Black M", variantSku: "SKU-2", variantSellPrice: null, variantKey: "Black-M" },
      { vid: "v3", variantNameEn: "Black L", variantSku: "SKU-3", variantSellPrice: "7.255", variantKey: "Black-L" },
    ],
  },
};

const inventoryPayload = {
  code: 200,
  message: "success",
  data: { pid: "1001", variantInventories: [{ vid: "v1", inventory: 10 }, { vid: "v2", inventory: 3 }, { vid: "v3", inventory: 2 }] },
};

function stockPayload(inventory, warehouseName = "China Warehouse") {
  return { code: 200, message: "success", data: { vid: "v1", inventory, warehouseName } };
}

const freightPayload = {
  code: 0, // CJ success is code 200 OR 0 — this call proves 0 is accepted
  message: "success",
  data: [
    { logisticName: "CJPacket Ordinary", logisticPrice: "3.50", logisticAging: "7-12" },
    { logisticName: "CJPacket Express", logisticPrice: 6.2, logisticAging: "5" },
    { logisticName: "Unpriced Option", logisticPrice: null, logisticAging: "9" },
  ],
};

const orderDetailPayload = (overrides = {}) => ({
  code: 200,
  message: "success",
  data: { orderId: "CJ-ORD-1", orderStatus: "UNSHIPPED", trackNumber: "TRK123", trackingProvider: "DHL", trackingUrl: "https://track.example/TRK123", ...overrides },
});

function baseRoutes() {
  return [
    ["/product/getCategory", { code: 200, message: "success", data: [{ categoryId: "cat-1", categoryName: "Apparel" }] }],
    ["/product/listV2", listV2Payload],
    ["/product/query", queryPayload],
    ["/product/stock/getInventoryByPid", inventoryPayload],
    ["/product/stock/queryByVid", () => stockPayload(10)],
    ["/logistic/freightCalculate", freightPayload],
    ["/shopping/order/createOrderV2", { code: 200, message: "success", data: { orderId: "CJ-ORD-1", orderNumber: "key-1", orderStatus: "CREATED", productAmount: "9.99", postageAmount: "3.50", actualPayment: "13.49" } }],
    ["/shopping/sandbox/simulatePay", { code: 200, message: "success", data: { orderId: "CJ-ORD-1" } }],
    ["/shopping/order/getOrderDetail", orderDetailPayload()],
    ["/shopping/order/deleteOrder", { code: 200, message: "success", data: {} }],
    ["/authentication/getAccessToken", { code: 200, message: "success", data: { accessToken: "tok-1", refreshToken: "ref-1" } }],
    ["/authentication/refreshAccessToken", { code: 200, message: "success", data: { accessToken: "tok-2", refreshToken: "ref-2" } }],
  ];
}

function makeAdapter(routes = baseRoutes(), extra = {}) {
  const { fetchImpl, calls } = mockFetch(routes);
  const adapter = createCjSupplierAdapter({ accessToken: "tok-0", fetchImpl, throttleMs: 0, ...extra });
  return { adapter, calls };
}

const orderInput = {
  idempotencyKey: "key-1",
  lines: [{ providerVariantId: "v1", quantity: 1 }],
  destinationCountry: "US",
  shippingProvince: "California",
  shippingCity: "Los Angeles",
  shippingCustomerName: "Test Buyer",
  shippingAddress: "123 Test St",
  logisticName: "CJPacket Ordinary",
};

test("cj money: USD decimals convert to integer minor units by string parsing, never float math", () => {
  assert.equal(cjUsdToMinor("12.34"), 1234);
  assert.equal(cjUsdToMinor("9.99"), 999);
  assert.equal(cjUsdToMinor(6.2), 620);
  assert.equal(cjUsdToMinor("7.255"), 726); // half-up on the third decimal
  assert.equal(cjUsdToMinor("0.10"), 10);
  assert.equal(cjUsdToMinor(null), null);
  assert.equal(cjUsdToMinor(undefined), null);
  assert.equal(cjUsdToMinor(""), null);
  assert.equal(cjUsdToMinor("not-a-price"), null);
});

test("cj adapter: implements all thirteen methods and builds fail-closed without credentials", async () => {
  assert.throws(() => createCjSupplierAdapter({}), (err) => err.code === "supplier_adapter_not_configured");
  assert.throws(() => createCjSupplierAdapter({ fetchImpl: async () => {} }), (err) => err.code === "supplier_adapter_not_configured");
  await assert.rejects(createSupplierAdapter("cj"), (err) => err.code === "supplier_adapter_not_configured");
  const { adapter } = makeAdapter();
  assertAdapterShape(adapter);
  assert.equal(adapter.providerCode, "cj");
  assert.equal(adapter.sandboxOnly, true);
});

test("cj auth: apiKey is exchanged for a token, and the token rides the CJ-Access-Token header", async () => {
  const { fetchImpl, calls } = mockFetch(baseRoutes());
  const adapter = createCjSupplierAdapter({ apiKey: "api-key-1", fetchImpl, throttleMs: 0 });
  const health = await adapter.health({});
  assert.equal(health.ok, true);
  assert.equal(health.provider, "cj");
  const exchange = calls.find((c) => c.url.includes("/authentication/getAccessToken"));
  assert.ok(exchange, "expected a getAccessToken call");
  assert.equal(exchange.body.apiKey, "api-key-1");
  const authed = calls.find((c) => c.url.includes("/product/getCategory"));
  assert.equal(authed.headers["CJ-Access-Token"], "tok-1");
});

test("cj auth: a 401 refreshes the token and retries once", async () => {
  let listCalls = 0;
  const routes = [
    ["/product/listV2", () => {
      listCalls += 1;
      return listCalls === 1
        ? { code: 401, message: "token expired", data: null }
        : listV2Payload;
    }],
    ...baseRoutes().filter(([p]) => p !== "/product/listV2"),
  ];
  const { fetchImpl, calls } = mockFetch(routes);
  const adapter = createCjSupplierAdapter({ accessToken: "tok-stale", refreshToken: "ref-1", fetchImpl, throttleMs: 0 });
  const page = await adapter.searchProducts({ query: "tee" });
  assert.equal(page.total, 2);
  assert.ok(calls.some((c) => c.url.includes("/authentication/refreshAccessToken")), "expected a refresh call");
  const retried = calls.filter((c) => c.url.includes("/product/listV2"));
  assert.equal(retried.length, 2);
  assert.equal(retried[1].headers["CJ-Access-Token"], "tok-2");
});

test("cj search: listV2 maps products, saleStatus 3 is active, anything else inactive", async () => {
  const { adapter } = makeAdapter();
  const page = await adapter.searchProducts({ query: "tee" });
  assert.equal(page.total, 2);
  assert.equal(page.products[0].providerProductId, "1001");
  assert.equal(page.products[0].title, "Test Tee");
  assert.equal(page.products[0].status, "active");
  assert.equal(page.products[1].status, "inactive");
});

test("cj product + variants: detail maps, unpriced variant is skipped with a recorded reason, 7.255 rounds to 726", async () => {
  const { adapter } = makeAdapter();
  const product = await adapter.getProduct({ providerProductId: "1001" });
  assert.equal(product.title, "Test Tee");
  assert.equal(product.status, "active");
  const variants = await adapter.getVariants({ providerProductId: "1001" });
  assert.equal(variants.length, 2);
  assert.equal(variants[0].providerVariantId, "v1");
  assert.equal(variants[0].priceMinor, 999);
  assert.equal(variants[0].stock, 10);
  assert.equal(variants[0].currency, "USD");
  assert.equal(variants[1].providerVariantId, "v3");
  assert.equal(variants[1].priceMinor, 726);
  assert.deepEqual(adapter.skippedVariants, [{ providerVariantId: "v2", reason: "cj_variant_no_price" }]);
});

test("cj availability: stock query maps in-stock and out-of-stock, shipsFrom names the warehouse", async () => {
  const { adapter } = makeAdapter();
  const [available] = await adapter.getAvailability({ variants: [{ providerVariantId: "v1" }], destinationCountry: "US" });
  assert.equal(available.inStock, true);
  assert.equal(available.stock, 10);
  assert.equal(available.shipsFrom, "China Warehouse");

  const routes = baseRoutes().map(([p, h]) => (p === "/product/stock/queryByVid" ? [p, () => stockPayload(0)] : [p, h]));
  const empty = makeAdapter(routes);
  const [gone] = await empty.adapter.getAvailability({ variants: [{ providerVariantId: "v1" }], destinationCountry: "US" });
  assert.equal(gone.inStock, false);
  assert.equal(gone.stock, 0);
});

test("cj freight: freightCalculate maps priced options, parses 7-12 day aging to 7, skips the unpriced option", async () => {
  const { adapter, calls } = makeAdapter();
  const quotes = await adapter.quoteFreight({ destinationCountry: "US", lines: [{ providerVariantId: "v1", quantity: 2 }] });
  assert.equal(quotes.length, 2);
  assert.equal(quotes[0].service, "CJPacket Ordinary");
  assert.equal(quotes[0].costMinor, 350);
  assert.equal(quotes[0].days, 7);
  assert.equal(quotes[1].costMinor, 620);
  assert.equal(quotes[1].days, 5);
  const call = calls.find((c) => c.url.includes("/logistic/freightCalculate"));
  assert.equal(call.body.startCountryCode, "CN");
  assert.equal(call.body.endCountryCode, "US");
  assert.deepEqual(call.body.products, [{ vid: "v1", quantity: 2 }]);
});

test("cj createOrder: sends isSandbox=1 + payType=3, is idempotent on the key, no second CJ order", async () => {
  const { adapter, calls } = makeAdapter();
  const first = await adapter.createOrder(orderInput);
  const second = await adapter.createOrder(orderInput);
  assert.equal(first.providerOrderId, "CJ-ORD-1");
  assert.equal(first.providerOrderId, second.providerOrderId);
  assert.equal(first.effect, "created");
  assert.equal(first.externalNumber, "key-1");
  const creates = calls.filter((c) => c.url.includes("/shopping/order/createOrderV2"));
  assert.equal(creates.length, 1);
  assert.equal(creates[0].body.isSandbox, 1);
  assert.equal(creates[0].body.payType, 3);
  assert.equal(creates[0].body.orderNumber, "key-1");
  assert.deepEqual(creates[0].body.products, [{ vid: "v1", quantity: 1 }]);
  assert.equal(creates[0].body.shippingCountryCode, "US");
});

test("cj createOrder: out-of-stock line refuses before any CJ order, missing address field refuses too", async () => {
  const routes = baseRoutes().map(([p, h]) => (p === "/product/stock/queryByVid" ? [p, () => stockPayload(0)] : [p, h]));
  const { adapter, calls } = makeAdapter(routes);
  await assert.rejects(adapter.createOrder(orderInput), (err) => err.code === "supplier_out_of_stock");
  assert.equal(calls.filter((c) => c.url.includes("/shopping/order/createOrderV2")).length, 0);

  const { adapter: adapter2 } = makeAdapter();
  const { logisticName, ...noLogistic } = orderInput;
  await assert.rejects(adapter2.createOrder(noLogistic), (err) => err.code === "supplier_order_field_missing");
  await assert.rejects(adapter2.createOrder({ ...orderInput, idempotencyKey: "" }), (err) => err.code === "supplier_idempotency_required");
});

test("cj payOrder: sandbox simulatePay only, returns a sandbox payment reference", async () => {
  const { adapter, calls } = makeAdapter();
  const order = await adapter.createOrder(orderInput);
  const payment = await adapter.payOrder({ providerOrderId: order.providerOrderId, amountMinor: 1349, currency: "USD" });
  assert.equal(payment.paid, true);
  assert.equal(payment.paymentReference, "CJ-SANDBOX-PAY-CJ-ORD-1");
  assert.equal(payment.sandbox, true);
  assert.ok(calls.some((c) => c.url.includes("/shopping/sandbox/simulatePay")));
});

test("cj order status + tracking: getOrderDetail maps status and tracking; no track number means no events", async () => {
  const { adapter } = makeAdapter();
  const status = await adapter.getOrderStatus({ providerOrderId: "CJ-ORD-1" });
  assert.equal(status.status, "UNSHIPPED");
  const tracking = await adapter.getTracking({ providerOrderId: "CJ-ORD-1" });
  assert.equal(tracking.length, 1);
  assert.equal(tracking[0].trackingNumber, "TRK123");
  assert.equal(tracking[0].carrier, "DHL");

  const routes = baseRoutes().map(([p, h]) =>
    (p === "/shopping/order/getOrderDetail" ? [p, orderDetailPayload({ trackNumber: null, trackingProvider: null, trackingUrl: null })] : [p, h]));
  const untracked = makeAdapter(routes);
  assert.deepEqual(await untracked.adapter.getTracking({ providerOrderId: "CJ-ORD-1" }), []);
});

test("cj cancelOrder: an already-CANCELLED order reports alreadyCancelled without a delete call", async () => {
  const routes = baseRoutes().map(([p, h]) =>
    (p === "/shopping/order/getOrderDetail" ? [p, orderDetailPayload({ orderStatus: "CANCELLED" })] : [p, h]));
  const { adapter, calls } = makeAdapter(routes);
  const result = await adapter.cancelOrder({ providerOrderId: "CJ-ORD-1" });
  assert.equal(result.status, "cancelled");
  assert.equal(result.alreadyCancelled, true);
  assert.equal(calls.filter((c) => c.url.includes("/shopping/order/deleteOrder")).length, 0);

  const { adapter: adapter2, calls: calls2 } = makeAdapter();
  const result2 = await adapter2.cancelOrder({ providerOrderId: "CJ-ORD-1" });
  assert.equal(result2.alreadyCancelled, false);
  assert.equal(calls2.filter((c) => c.url.includes("/shopping/order/deleteOrder")).length, 1);
  assert.equal(calls2.find((c) => c.url.includes("/shopping/order/deleteOrder")).method, "DELETE");
});

test("cj unsupported methods: balance and dispute are named errors, never fabricated data", async () => {
  const { adapter } = makeAdapter();
  await assert.rejects(adapter.getBalance({}), (err) => err.code === "supplier_balance_unsupported");
  await assert.rejects(adapter.openDispute({ providerOrderId: "CJ-ORD-1", reason: "damaged" }), (err) => err.code === "supplier_dispute_unsupported");
});

test("cj gate: createOrder is refused when the create_order capability is unverified", async () => {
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
