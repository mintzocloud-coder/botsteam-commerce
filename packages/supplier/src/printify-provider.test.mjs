import test from "node:test";
import assert from "node:assert/strict";
import { createSupplierAdapter, createGatedAdapter, assertAdapterShape } from "./index.mjs";
import {
  createPrintifySupplierAdapter,
  printifyMinor,
  printifyVariantId,
  parsePrintifyVariantId,
  printifyDisputeReason,
  PRINTIFY_POD_STOCK_AVAILABLE,
  PRINTIFY_POD_STOCK_UNAVAILABLE,
} from "./printify-provider.mjs";

// DB-free: every Printify response below is mocked, shaped like
// the real REST API v1 payloads (developers.printify.com,
// verified 2026-11-10). No live key, no live call, no money
// moves. ⚠️ PRINTIFY HAS NO SANDBOX — test orders are real,
// paid orders — so createOrder is exercised against the mock
// ONLY, never live. Money is already integer cents in v1; the
// adapter validates integers, never converts decimals.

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
    throw new Error(`unmocked Printify call: ${method} ${path}?${u.search}`);
  };
  return { fetchImpl, calls };
}

const SHOP_ID = "5432"; // the docs' own example shop id

const shopsPayload = [
  { id: 5432, title: "My new store", sales_channel: "custom_integration" },
  { id: 9876, title: "My other new store", sales_channel: "disconnected" },
];

// Product 1: tee, blueprint 5, print provider 5 (US). Variant
// 17887 is the docs' own example variant (cost 1050 cents,
// retail price 2200 cents — the adapter reports the COST).
// 17888 has no cost (skipped), 17889 is disabled (skipped),
// 17890 is unavailable (listed, stock 0).
const teeProduct = {
  id: "5cb87a8cd490a2ccb256cec4",
  title: "[TEST] Printify Tee",
  description: "Test tee.",
  blueprint_id: 5,
  print_provider_id: 5,
  visible: true,
  variants: [
    { id: 17887, price: 2200, cost: 1050, title: "Solid Dark Gray / S", sku: "168699843", grams: 120, is_enabled: true, is_available: true, is_default: true, options: [751, 2] },
    { id: 17888, price: 2300, cost: null, title: "Solid Dark Gray / M", sku: "168699844", grams: 120, is_enabled: true, is_available: true, options: [751, 3] },
    { id: 17889, price: 2400, cost: 1100, title: "Solid Dark Gray / L", sku: "168699845", grams: 120, is_enabled: false, is_available: true, options: [751, 4] },
    { id: 17890, price: 2500, cost: 900, title: "Solid Dark Gray / XL", sku: "168699846", grams: 120, is_enabled: true, is_available: false, options: [751, 5] },
  ],
};

const mugProduct = {
  id: "5d39b159e7c48c000728c89f",
  title: "[TEST] Printify Mug 11oz",
  description: "Perfect for coffee, tea and hot chocolate.",
  blueprint_id: 9,
  print_provider_id: 6,
  visible: true,
  variants: [
    { id: 34509, price: 1000, cost: 400, title: "White / 11oz", sku: "3640", grams: 340, is_enabled: true, is_available: true, is_default: true, options: [801] },
  ],
};

const productsListPayload = {
  current_page: 1,
  data: [teeProduct, mugProduct],
  total: 2,
  per_page: 20,
  from: 1,
  to: 2,
  last_page: 1,
};

const provider5Payload = {
  id: 5,
  title: "Print Provider Five",
  location: { address1: "89 Weirfield St", address2: "", city: "Brooklyn", country: "US", region: "NY", zip: "11221-5120" },
};

const provider6Payload = {
  id: 6,
  title: "Print Provider Six",
  location: { address1: "1 Test Rd", address2: "", city: "Manchester", country: "GB", region: "", zip: "M1 1AA" },
};

const shippingCatalogPayload = {
  handling_time: { value: 10, unit: "day" },
  profiles: [
    { variant_ids: [17887], first_item: { currency: "USD", cost: 1000 }, additional_items: { currency: "USD", cost: 500 }, countries: ["US"] },
  ],
};

const shippingCostsPayload = {
  standard: 1000,
  express: 5000,
  priority: 5000,
  printify_express: 799,
  economy: 399,
};

const createdOrderPayload = {
  id: "5a96f649b2439217d070f507",
  address_to: { first_name: "John", last_name: "Smith", country: "US", region: "CA", address1: "31677 Virginia Way", city: "Laguna Beach", zip: "92653", email: "john@example.test", phone: "+1-555-0100" },
  line_items: [
    { id: "5a96f649b2439217d070f508", product_id: "5cb87a8cd490a2ccb256cec4", variant_id: 17887, print_provider_id: 5, quantity: 1, cost: 1050, shipping_cost: 400, status: "on-hold", metadata: { title: "[TEST] Printify Tee", price: 2200, variant_label: "Solid Dark Gray / S", sku: "168699843", country: "United States" } },
  ],
  metadata: { order_type: "external", shop_order_id: "order-key-1", shop_order_label: "order-key-1", is_reprint: false, costs_covered: false },
  total_price: 2200,
  total_shipping: 400,
  total_tax: 0,
  status: "pending",
  shipping_method: 1,
  created_at: "2017-04-18 13:24:28+00:00",
};

const fulfilledOrderPayload = {
  ...createdOrderPayload,
  id: "5a96f649b2439217d070f507",
  status: "fulfilled",
  shipments: [
    { carrier: "usps", number: "94001116990045395649372", url: "http://example.com/94001116990045395649372", delivered_at: "2017-04-18 13:24:28+00:00", line_item_ids: ["5a96f649b2439217d070f508"] },
    { carrier: "ups", number: "1Z999AA10123456784", url: "http://example.com/1Z999AA10123456784", delivered_at: null, line_item_ids: ["5a96f649b2439217d070f508"] },
  ],
};

const refundPayload = {
  id: "c3a1e5d2-7b4f-4e6a-9d28-5f0b8a7c1e34",
  order_id: "5a96f649b2439217d070f507",
  type: "order_refund",
  status: "processing",
  status_details: null,
  outcome: "unresolved",
  line_item_ids: ["5a96f649b2439217d070f508"],
  created_at: "2026-08-24 10:00:00+00:00",
  updated_at: "2026-08-24 10:00:00+00:00",
};

function baseRoutes() {
  return [
    ["/shops.json", shopsPayload],
    [/^GET \/v1\/shops\/\d+\/products\/[^/]+\.json$/, ({ url }) => {
      const id = url.split("/products/")[1].replace(".json", "");
      if (id === teeProduct.id) return teeProduct;
      if (id === mugProduct.id) return mugProduct;
      return { __status: 404, status: "error", code: 0, message: "Operation failed.", errors: { reason: `Product with id "${id}" and shop 5432 is missing.`, code: 0 } };
    }],
    ["/products.json", productsListPayload],
    ["/catalog/blueprints/5/print_providers/5.json", provider5Payload],
    ["/catalog/blueprints/9/print_providers/6.json", provider6Payload],
    ["/catalog/blueprints/5/print_providers/5/shipping.json", shippingCatalogPayload],
    ["/catalog/blueprints/9/print_providers/6/shipping.json", shippingCatalogPayload],
    ["/orders/shipping.json", shippingCostsPayload],
    [/^POST \/v1\/shops\/\d+\/orders\.json$/, createdOrderPayload],
    [/^GET \/v1\/shops\/\d+\/orders\/[^/]+\.json$/, fulfilledOrderPayload],
    ["/orders/5a96f649b2439217d070f507/cancel.json", { ...fulfilledOrderPayload, status: "canceled" }],
    ["/support-requests/refund", refundPayload],
  ];
}

function makeAdapter(routes = baseRoutes(), extra = {}) {
  const { fetchImpl, calls } = mockFetch(routes);
  const adapter = createPrintifySupplierAdapter({
    accessToken: "test-token", shopId: SHOP_ID, fetchImpl, throttleMs: 0, catalogThrottleMs: 0, ...extra,
  });
  return { adapter, calls };
}

const teeVariant = printifyVariantId(teeProduct.id, 17887, 5, 5);
const teeUnavailableVariant = printifyVariantId(teeProduct.id, 17890, 5, 5);
const mugVariant = printifyVariantId(mugProduct.id, 34509, 9, 6);

const orderInput = {
  idempotencyKey: "order-key-1",
  lines: [{ providerVariantId: teeVariant, quantity: 1 }],
  destinationCountry: "US",
  shippingProvince: "CA",
  shippingCity: "Laguna Beach",
  shippingCustomerName: "John Smith",
  shippingAddress: "31677 Virginia Way",
  shippingPostcode: "92653",
  shippingTelephone: "+1-555-0100",
  shippingEmail: "john@example.test",
  logisticName: "standard",
};

test("printify money: v1 money is already integer cents — validate only, never convert or round", () => {
  assert.equal(printifyMinor(2200), 2200);
  assert.equal(printifyMinor("1050"), 1050);
  assert.equal(printifyMinor(0), 0);
  assert.equal(printifyMinor("0"), 0);
  assert.equal(printifyMinor(null), null);
  assert.equal(printifyMinor(undefined), null);
  assert.equal(printifyMinor(""), null);
  assert.equal(printifyMinor("10.50"), null); // a decimal is NOT integer cents — rejected, never rounded
  assert.equal(printifyMinor(10.5), null);
  assert.equal(printifyMinor("not-a-price"), null);
});

test("printify dispute reasons: free text maps onto the verified refund-reason enum, unknown text maps to null", () => {
  assert.equal(printifyDisputeReason("damaged in transit"), "stained_or_damaged_item");
  assert.equal(printifyDisputeReason("Item arrived stained"), "stained_or_damaged_item");
  assert.equal(printifyDisputeReason("wrong design printed"), "wrong_design");
  assert.equal(printifyDisputeReason("wrong size sent"), "wrong_color_or_size");
  assert.equal(printifyDisputeReason("wrong item in the box"), "incorrect_item");
  assert.equal(printifyDisputeReason("print quality is blurry"), "image_quality");
  assert.equal(printifyDisputeReason("package never arrived"), "shipping_issues");
  assert.equal(printifyDisputeReason("I just do not like it"), null);
  assert.equal(printifyDisputeReason(""), null);
  assert.equal(printifyDisputeReason(null), null);
});

test("printify adapter: implements all thirteen methods and builds fail-closed without credentials or shop", async () => {
  assert.throws(() => createPrintifySupplierAdapter({}), (err) => err.code === "supplier_adapter_not_configured");
  assert.throws(() => createPrintifySupplierAdapter({ accessToken: "tok" }), (err) => err.code === "supplier_adapter_not_configured");
  assert.throws(() => createPrintifySupplierAdapter({ shopId: "5432" }), (err) => err.code === "supplier_adapter_not_configured");
  assert.throws(
    () => createPrintifySupplierAdapter({ accessToken: "tok", shopId: "5432", currency: "usd" }),
    (err) => err.code === "supplier_adapter_not_configured",
  );
  await assert.rejects(createSupplierAdapter("printify"), (err) => err.code === "supplier_adapter_not_configured");
  const { adapter } = makeAdapter();
  assertAdapterShape(adapter);
  assert.equal(adapter.providerCode, "printify");
  assert.equal(adapter.sandboxOnly, false); // NO SANDBOX: test orders are real, paid orders
});

test("printify auth: Bearer token + required User-Agent header on every call", async () => {
  const { adapter, calls } = makeAdapter();
  const health = await adapter.health({});
  assert.equal(health.ok, true);
  assert.equal(health.provider, "printify");
  const call = calls.find((c) => c.url.includes("/shops.json"));
  assert.ok(call, "expected a shops call");
  assert.equal(call.headers.Authorization, "Bearer test-token");
  assert.ok(call.headers["User-Agent"], "Printify requires a User-Agent header");
  assert.equal(call.headers["CJ-Access-Token"], undefined);
});

test("printify search: lists shop products; the query is a client-side title filter (no keyword search in v1)", async () => {
  const { adapter, calls } = makeAdapter();
  const all = await adapter.searchProducts({});
  assert.equal(all.total, 2);
  assert.equal(all.products.length, 2);
  assert.equal(all.products[0].providerProductId, teeProduct.id);
  assert.equal(all.products[0].title, "[TEST] Printify Tee");
  assert.equal(all.products[0].status, "active");
  const tees = await adapter.searchProducts({ query: "tee" });
  assert.equal(tees.products.length, 1);
  assert.equal(tees.products[0].providerProductId, teeProduct.id);
  const none = await adapter.searchProducts({ query: "hoodie" });
  assert.equal(none.products.length, 0);
  const call = calls.find((c) => c.url.includes("/products.json"));
  assert.ok(call.url.includes("page=1"));
  assert.ok(call.url.includes("limit=20"));
  assert.ok(!call.url.includes("tee"), "the query text is NOT sent to Printify — v1 has no keyword search");
});

test("printify product + variants: priceMinor is the fulfillment COST (not the retail price); POD stock is the 1/0 boolean encoding; no-cost and disabled variants skipped", async () => {
  const { adapter } = makeAdapter();
  const product = await adapter.getProduct({ providerProductId: teeProduct.id });
  assert.equal(product.title, "[TEST] Printify Tee");
  assert.equal(product.status, "active");
  await assert.rejects(
    adapter.getProduct({ providerProductId: "missing-product" }),
    (err) => err.code === "supplier_product_not_found",
  );
  const variants = await adapter.getVariants({ providerProductId: teeProduct.id });
  // 17887 listed (cost 1050, NOT retail 2200; available -> stock 1);
  // 17890 listed (cost 900, unavailable -> stock 0);
  // 17888 skipped (no cost), 17889 skipped (disabled).
  assert.equal(variants.length, 2);
  const main = variants.find((v) => v.providerVariantId === teeVariant);
  assert.equal(main.priceMinor, 1050);
  assert.equal(main.stock, PRINTIFY_POD_STOCK_AVAILABLE);
  assert.equal(main.sku, "168699843");
  assert.equal(main.currency, "USD");
  const unavailable = variants.find((v) => v.providerVariantId === teeUnavailableVariant);
  assert.equal(unavailable.priceMinor, 900);
  assert.equal(unavailable.stock, PRINTIFY_POD_STOCK_UNAVAILABLE);
  assert.deepEqual(adapter.skippedVariants, [
    { providerVariantId: printifyVariantId(teeProduct.id, 17888, 5, 5), reason: "printify_variant_no_cost" },
    { providerVariantId: printifyVariantId(teeProduct.id, 17889, 5, 5), reason: "printify_variant_disabled" },
  ]);
  const parsed = parsePrintifyVariantId(teeVariant);
  assert.deepEqual(parsed, { productId: teeProduct.id, variantId: "17887", blueprintId: "5", printProviderId: "5" });
  assert.equal(parsePrintifyVariantId("not-a-variant"), null);
});

test("printify availability: is_available boolean maps to inStock + the 1/0 encoding; shipsFrom is the print provider country", async () => {
  const { adapter } = makeAdapter();
  const [available] = await adapter.getAvailability({ variants: [{ providerVariantId: teeVariant }], destinationCountry: "US" });
  assert.equal(available.inStock, true);
  assert.equal(available.stock, 1);
  assert.equal(available.shipsFrom, "US");
  const [gone] = await adapter.getAvailability({ variants: [{ providerVariantId: teeUnavailableVariant }], destinationCountry: "US" });
  assert.equal(gone.inStock, false);
  assert.equal(gone.stock, 0);
  assert.equal(gone.shipsFrom, "US");
  const [mug] = await adapter.getAvailability({ variants: [{ providerVariantId: mugVariant }], destinationCountry: "GB" });
  assert.equal(mug.inStock, true);
  assert.equal(mug.shipsFrom, "GB");
  await assert.rejects(
    adapter.getAvailability({ variants: [{ providerVariantId: "bad-id" }], destinationCountry: "US" }),
    (err) => err.code === "supplier_printify_error",
  );
});

test("printify freight: orders/shipping.json maps all five methods in cents; days come from catalog handling_time", async () => {
  const { adapter, calls } = makeAdapter();
  const quotes = await adapter.quoteFreight({ destinationCountry: "US", lines: [{ providerVariantId: teeVariant, quantity: 1 }] });
  assert.equal(quotes.length, 5);
  assert.deepEqual(quotes.map((q) => q.service), ["standard", "express", "priority", "printify_express", "economy"]);
  assert.equal(quotes[0].costMinor, 1000);
  assert.equal(quotes[0].days, 10); // handling_time value 10, unit "day"
  assert.equal(quotes[3].costMinor, 799);
  assert.equal(quotes[4].costMinor, 399);
  assert.ok(quotes.every((q) => q.currency === "USD"));
  const call = calls.find((c) => c.url.includes("/orders/shipping.json"));
  assert.equal(call.method, "POST");
  assert.deepEqual(call.body.line_items, [{ product_id: teeProduct.id, variant_id: 17887, quantity: 1 }]);
  assert.equal(call.body.address_to.country, "US");
  const catalogCall = calls.find((c) => c.url.includes("/shipping.json") && c.url.includes("/catalog/"));
  assert.ok(catalogCall, "expected a catalog shipping lookup for handling_time");

  // An unpriced method is skipped, never zero.
  const noEconomy = baseRoutes().map(([p, h]) => (p === "/orders/shipping.json" ? [p, { ...shippingCostsPayload, economy: null }] : [p, h]));
  const { adapter: adapter2 } = makeAdapter(noEconomy);
  const quotes2 = await adapter2.quoteFreight({ destinationCountry: "US", lines: [{ providerVariantId: teeVariant, quantity: 1 }] });
  assert.equal(quotes2.length, 4);
  assert.ok(!quotes2.some((q) => q.service === "economy"));

  // No handling_time in days: the quote refuses — days are never guessed.
  const noHandling = baseRoutes().map(([p, h]) => (p === "/catalog/blueprints/5/print_providers/5/shipping.json" ? [p, { handling_time: null, profiles: [] }] : [p, h]));
  const { adapter: adapter3 } = makeAdapter(noHandling);
  await assert.rejects(
    adapter3.quoteFreight({ destinationCountry: "US", lines: [{ providerVariantId: teeVariant, quantity: 1 }] }),
    (err) => err.code === "supplier_freight_unavailable",
  );
});

test("printify createOrder: POST orders.json with external_id = key, idempotent, NO send_to_production call", async () => {
  const { adapter, calls } = makeAdapter();
  const first = await adapter.createOrder(orderInput);
  const second = await adapter.createOrder(orderInput);
  assert.equal(first.providerOrderId, "5a96f649b2439217d070f507");
  assert.equal(first.providerOrderId, second.providerOrderId);
  assert.equal(first.effect, "created");
  assert.equal(first.externalNumber, "order-key-1");
  assert.equal(first.status, "pending"); // created pending/on-hold — NOT sent to production
  const posts = calls.filter((c) => c.url.endsWith("/orders.json") && c.method === "POST");
  assert.equal(posts.length, 1, "the second call with the same key must not create a second order");
  assert.equal(posts[0].body.external_id, "order-key-1");
  assert.equal(posts[0].body.shipping_method, 1);
  assert.equal(posts[0].body.send_shipping_notification, false);
  assert.deepEqual(posts[0].body.line_items, [{ product_id: teeProduct.id, variant_id: 17887, quantity: 1 }]);
  assert.equal(posts[0].body.address_to.first_name, "John");
  assert.equal(posts[0].body.address_to.last_name, "Smith");
  assert.equal(posts[0].body.address_to.country, "US");
  assert.equal(posts[0].body.address_to.zip, "92653");
  assert.ok(!calls.some((c) => c.url.includes("send_to_production")), "the adapter must NEVER send an order to production");
});

test("printify createOrder: unavailable line refuses before any POST; missing postcode and unknown shipping method refuse too", async () => {
  const { adapter, calls } = makeAdapter();
  await assert.rejects(
    adapter.createOrder({ ...orderInput, idempotencyKey: "key-oos", lines: [{ providerVariantId: teeUnavailableVariant, quantity: 1 }] }),
    (err) => err.code === "supplier_out_of_stock",
  );
  assert.equal(calls.filter((c) => c.url.endsWith("/orders.json") && c.method === "POST").length, 0);

  const { adapter: adapter2 } = makeAdapter();
  const { shippingPostcode, ...noPostcode } = orderInput;
  await assert.rejects(adapter2.createOrder(noPostcode), (err) => err.code === "supplier_order_field_missing");
  await assert.rejects(
    adapter2.createOrder({ ...orderInput, idempotencyKey: "key-bad-method", logisticName: "teleport" }),
    (err) => err.code === "supplier_printify_shipping_method_unsupported",
  );
  await assert.rejects(
    adapter2.createOrder({ ...orderInput, idempotencyKey: "" }),
    (err) => err.code === "supplier_idempotency_required",
  );
  await assert.rejects(
    adapter2.createOrder({ ...orderInput, idempotencyKey: "key-gbp", currency: "GBP" }),
    (err) => err.code === "supplier_order_field_missing",
  );
});

test("printify createOrder: a 409 duplicate external_id resolves the existing order instead of creating a second one", async () => {
  const duplicatePayload = {
    __status: 409,
    status: "error",
    code: 8503,
    message: "Operation failed.",
    errors: { reason: "Order already exists for the given external_id.", code: 8503 },
    order: { id: "5a96f649b2439217d070f507", external_id: "order-key-1" },
  };
  const routes = baseRoutes().map(([p, h]) => (typeof p === "object" && p.source.includes("POST") ? [p, duplicatePayload] : [p, h]));
  const { adapter, calls } = makeAdapter(routes);
  const result = await adapter.createOrder(orderInput);
  assert.equal(result.providerOrderId, "5a96f649b2439217d070f507");
  assert.equal(result.effect, "created");
  assert.equal(result.externalNumber, "order-key-1");
  assert.equal(calls.filter((c) => c.url.endsWith("/orders.json") && c.method === "POST").length, 1);
  assert.ok(calls.some((c) => c.url.includes("/orders/5a96f649b2439217d070f507.json")), "expected a GET of the existing order");
});

test("printify createOrder: a network failure after send is unknown_effect, never failed", async () => {
  // The POST itself throws (socket hang up) after the
  // availability pre-check already succeeded: the order may or
  // may not exist at Printify, so the effect is unknown.
  const { fetchImpl: baseFetch } = mockFetch(baseRoutes());
  const throwingFetch = async (url, opts = {}) => {
    if (url.endsWith("/orders.json") && (opts.method ?? "GET") === "POST") throw new Error("socket hang up");
    return baseFetch(url, opts);
  };
  const adapter = createPrintifySupplierAdapter({ accessToken: "test-token", shopId: SHOP_ID, fetchImpl: throwingFetch, throttleMs: 0, catalogThrottleMs: 0 });
  await assert.rejects(
    adapter.createOrder(orderInput),
    (err) => err.code === "supplier_order_unknown_effect" && /metadata\.shop_order_id/.test(err.message),
  );
});

test("printify order status + tracking: shipments map to delivered/shipped events; no shipments means no events", async () => {
  const { adapter } = makeAdapter();
  const status = await adapter.getOrderStatus({ providerOrderId: "5a96f649b2439217d070f507" });
  assert.equal(status.status, "fulfilled");
  const tracking = await adapter.getTracking({ providerOrderId: "5a96f649b2439217d070f507" });
  assert.equal(tracking.length, 2);
  assert.equal(tracking[0].event, "delivered");
  assert.equal(tracking[0].at, "2017-04-18 13:24:28+00:00");
  assert.equal(tracking[0].trackingNumber, "94001116990045395649372");
  assert.equal(tracking[0].carrier, "usps");
  assert.equal(tracking[0].trackingUrl, "http://example.com/94001116990045395649372");
  assert.equal(tracking[1].event, "shipped");
  assert.equal(tracking[1].at, null);
  assert.equal(tracking[1].trackingNumber, "1Z999AA10123456784");

  const noShipments = baseRoutes().map(([p, h]) =>
    (typeof p === "object" && p.source.includes("GET") && p.source.includes("orders")
      ? [p, { ...createdOrderPayload, shipments: [] }]
      : [p, h]));
  const untracked = makeAdapter(noShipments);
  assert.deepEqual(await untracked.adapter.getTracking({ providerOrderId: "5a96f649b2439217d070f507" }), []);

  const notFound = baseRoutes().map(([p, h]) =>
    (typeof p === "object" && p.source.includes("GET") && p.source.includes("orders")
      ? [p, { __status: 404, status: "error", code: 0, message: "Operation failed.", errors: { reason: "Order not found.", code: 0 } }]
      : [p, h]));
  const missing = makeAdapter(notFound);
  await assert.rejects(
    missing.adapter.getOrderStatus({ providerOrderId: "nope" }),
    (err) => err.code === "supplier_order_not_found",
  );
});

test("printify cancelOrder: an already-canceled order reports alreadyCancelled; otherwise POST cancel is called", async () => {
  const canceled = baseRoutes().map(([p, h]) =>
    (typeof p === "object" && p.source.includes("GET") && p.source.includes("orders")
      ? [p, { ...createdOrderPayload, status: "canceled" }]
      : [p, h]));
  const { adapter, calls } = makeAdapter(canceled);
  const already = await adapter.cancelOrder({ providerOrderId: "5a96f649b2439217d070f507" });
  assert.deepEqual(already, { providerOrderId: "5a96f649b2439217d070f507", status: "cancelled", alreadyCancelled: true });
  assert.equal(calls.filter((c) => c.url.includes("/cancel.json")).length, 0);

  const { adapter: adapter2, calls: calls2 } = makeAdapter();
  const cancelled = await adapter2.cancelOrder({ providerOrderId: "5a96f649b2439217d070f507" });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.alreadyCancelled, false);
  assert.equal(calls2.filter((c) => c.url.includes("/cancel.json") && c.method === "POST").length, 1);
});

test("printify openDispute: a refund support request for the whole order, reason mapped to the enum", async () => {
  const { adapter, calls } = makeAdapter();
  const dispute = await adapter.openDispute({ providerOrderId: "5a96f649b2439217d070f507", reason: "damaged in transit" });
  assert.equal(dispute.status, "opened");
  assert.equal(dispute.disputeId, "c3a1e5d2-7b4f-4e6a-9d28-5f0b8a7c1e34");
  assert.equal(dispute.type, "order_refund");
  assert.equal(dispute.printifyStatus, "processing");
  const call = calls.find((c) => c.url.includes("/support-requests/refund"));
  assert.equal(call.method, "POST");
  assert.equal(call.body.reason, "stained_or_damaged_item");
  assert.equal(call.body.description, "damaged in transit");
  assert.deepEqual(call.body.line_items, [{ line_item_id: "5a96f649b2439217d070f508", quantity: 1 }]);

  await assert.rejects(
    adapter.openDispute({ providerOrderId: "5a96f649b2439217d070f507", reason: "I just do not like it" }),
    (err) => err.code === "supplier_printify_dispute_reason_unsupported",
  );
  await assert.rejects(
    adapter.openDispute({ providerOrderId: "5a96f649b2439217d070f507", reason: "" }),
    (err) => err.code === "supplier_order_field_missing",
  );
  await assert.rejects(
    adapter.openDispute({ providerOrderId: "5a96f649b2439217d070f507", reason: "damaged", printifyReason: "not_a_reason" }),
    (err) => err.code === "supplier_printify_dispute_reason_unsupported",
  );
});

test("printify unsupported methods: balance and pay are named errors, never fabricated data", async () => {
  const { adapter } = makeAdapter();
  await assert.rejects(adapter.getBalance({}), (err) => err.code === "supplier_balance_unsupported");
  await assert.rejects(
    adapter.payOrder({ providerOrderId: "5a96f649b2439217d070f507", amountMinor: 2200, currency: "USD" }),
    (err) => err.code === "supplier_payment_unsupported",
  );
});

test("printify gate: createOrder is refused when the create_order capability is unverified", async () => {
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
