import test from "node:test";
import assert from "node:assert/strict";
import {
  createWalmartMarketplaceClient,
  walmartUsdToMinor,
  walmartMinorToUsd,
  WM_SANDBOX_BASE_URL,
  WM_PRODUCTION_BASE_URL,
} from "./marketplace-walmart.mjs";

// Walmart Marketplace client — MOCK-VERIFIED ONLY. No live call is
// made here: every response comes from an in-file deterministic
// mock fetch. No credentials anywhere — the mock access token is
// the literal string "test-token". Money is integer minor units
// throughout; all prices in fixtures are labelled [TEST] data.

function mockResponse(status, payload, contentType = "application/json") {
  return {
    status,
    headers: { get: (name) => (name.toLowerCase() === "content-type" ? contentType : null) },
    text: async () => (typeof payload === "string" ? payload : JSON.stringify(payload)),
    json: async () => payload,
  };
}

// Route table: [method, path-prefix or exact] -> handler(url, init).
// Returns { calls: [...] } so tests can assert what was sent.
function makeMockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body });
    for (const [method, match, handler] of routes) {
      if ((init.method ?? "GET") === method && (typeof match === "string" ? url === match : match.test(url))) {
        return handler(url, init, calls);
      }
    }
    return mockResponse(404, { message: `no mock route for ${init.method ?? "GET"} ${url}` });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const TOKEN_OK = () =>
  mockResponse(200, { access_token: "test-token", token_type: "Bearer", expires_in: 900, refresh_token: "test-refresh" });

function tokenRoute() {
  return ["POST", /\/v3\/token$/, () => TOKEN_OK()];
}

function authedRoutes(extra = []) {
  // Every business route requires the WM_SEC.ACCESS_TOKEN header.
  return extra.map(([method, match, handler]) => [
    method,
    match,
    (url, init, calls) => {
      if (init.headers?.["WM_SEC.ACCESS_TOKEN"] !== "test-token") {
        return mockResponse(401, { error: "invalid_token" });
      }
      if (init.headers?.["WM_SVC.NAME"] !== "Walmart Marketplace") {
        return mockResponse(400, { message: "missing WM_SVC.NAME" });
      }
      if (!init.headers?.["WM_QOS.CORRELATION_ID"]) {
        return mockResponse(400, { message: "missing WM_QOS.CORRELATION_ID" });
      }
      return handler(url, init, calls);
    },
  ]);
}

function clientWithMock(routes, extraOptions = {}) {
  const fetchImpl = makeMockFetch([tokenRoute(), ...authedRoutes(routes)]);
  const client = createWalmartMarketplaceClient({
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    fetchImpl,
    throttleMs: 0,
    ...extraOptions,
  });
  return { client, fetchImpl };
}

test("marketplace-walmart: money conversion is decimal-string only, never float math", () => {
  assert.equal(walmartUsdToMinor("12.34"), 1234);
  assert.equal(walmartUsdToMinor("7.255"), 726, "half-up on the third decimal");
  assert.equal(walmartUsdToMinor(6.2), 620);
  assert.equal(walmartUsdToMinor("0.05"), 5);
  assert.equal(walmartUsdToMinor(null), null);
  assert.equal(walmartUsdToMinor(""), null);
  assert.equal(walmartUsdToMinor("abc"), null);
  assert.equal(walmartMinorToUsd(1234), "12.34");
  assert.equal(walmartMinorToUsd(100), "1.00");
  assert.equal(walmartMinorToUsd(5), "0.05");
  assert.equal(walmartMinorToUsd(0), "0.00");
  assert.throws(() => walmartMinorToUsd(12.5), (err) => err.code === "walmart_invalid_price");
  assert.throws(() => walmartMinorToUsd("1234"), (err) => err.code === "walmart_invalid_price");
});

test("marketplace-walmart: factory fails closed without credentials, and refuses production by default", () => {
  assert.throws(() => createWalmartMarketplaceClient({}), (err) => err.code === "walmart_not_configured");
  assert.throws(
    () => createWalmartMarketplaceClient({ clientId: "x" }),
    (err) => err.code === "walmart_not_configured",
  );
  assert.throws(
    () => createWalmartMarketplaceClient({ clientId: "x", clientSecret: "y", baseUrl: WM_PRODUCTION_BASE_URL }),
    (err) => err.code === "walmart_production_not_allowed",
  );
  const sandbox = createWalmartMarketplaceClient({ clientId: "x", clientSecret: "y" });
  assert.equal(sandbox.baseUrl, WM_SANDBOX_BASE_URL);
  assert.equal(sandbox.sandboxOnly, true);
  const prod = createWalmartMarketplaceClient({
    clientId: "x",
    clientSecret: "y",
    baseUrl: WM_PRODUCTION_BASE_URL,
    allowProduction: true,
  });
  assert.equal(prod.sandboxOnly, false);
  // A pre-obtained access token is accepted without client credentials.
  const tokenClient = createWalmartMarketplaceClient({ accessToken: "test-token", fetchImpl: async () => mockResponse(200, {}) });
  assert.equal(tokenClient.provider, "walmart");
});

test("marketplace-walmart: token exchange uses Basic auth + client_credentials, then WM headers on business calls", async () => {
  const { client, fetchImpl } = clientWithMock([
    ["GET", /\/v3\/utilities\/apiStatus$/, () => mockResponse(200, { status: "OK" })],
  ]);
  const health = await client.health();
  assert.equal(health.ok, true);
  assert.equal(health.provider, "walmart");

  const tokenCall = fetchImpl.calls[0];
  assert.match(tokenCall.url, /\/v3\/token$/);
  assert.equal(tokenCall.method, "POST");
  const expectedBasic = `Basic ${Buffer.from("test-client-id:test-client-secret", "utf8").toString("base64")}`;
  assert.equal(tokenCall.headers.Authorization, expectedBasic);
  assert.equal(tokenCall.body, "grant_type=client_credentials");

  const apiCall = fetchImpl.calls[1];
  assert.equal(apiCall.headers["WM_SEC.ACCESS_TOKEN"], "test-token");
  assert.equal(apiCall.headers["WM_SVC.NAME"], "Walmart Marketplace");
  assert.match(apiCall.headers["WM_QOS.CORRELATION_ID"], /^[0-9a-f-]{36}$/);
  // The token is cached: a second call issues no second token exchange.
  await client.health();
  assert.equal(fetchImpl.calls.filter((c) => /\/v3\/token$/.test(c.url)).length, 1);
});

test("marketplace-walmart: a 401 re-exchanges the token once, then fails honestly", async () => {
  let apiCalls = 0;
  const fetchImpl = makeMockFetch([
    tokenRoute(),
    ...authedRoutes([
      [
        "GET",
        /\/v3\/utilities\/apiStatus$/,
        () => {
          apiCalls += 1;
          // First business call: token rejected (stale mock token).
          if (apiCalls === 1) return mockResponse(401, { error: "invalid_token" });
          return mockResponse(200, { status: "OK" });
        },
      ],
    ]),
  ]);
  const client = createWalmartMarketplaceClient({
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    fetchImpl,
    throttleMs: 0,
  });
  assert.equal((await client.health()).ok, true);
  assert.equal(apiCalls, 2, "one failed call + one retry after re-exchange");
  assert.equal(fetchImpl.calls.filter((c) => /\/v3\/token$/.test(c.url)).length, 2);

  // A token that stays rejected after the refresh surfaces as unauthorized, not success.
  const always401 = makeMockFetch([
    tokenRoute(),
    ...authedRoutes([["GET", /\/v3\/utilities\/apiStatus$/, () => mockResponse(401, { error: "invalid_token" })]]),
  ]);
  const badClient = createWalmartMarketplaceClient({
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    fetchImpl: always401,
    throttleMs: 0,
  });
  await assert.rejects(badClient.health(), (err) => err.code === "walmart_unauthorized");
});

test("marketplace-walmart: 429 surfaces as rate-limited, never retried silently", async () => {
  const { client } = clientWithMock([
    ["GET", /\/v3\/items/, () => mockResponse(429, { message: "Too Many Requests" })],
  ]);
  await assert.rejects(client.listItems(), (err) => err.code === "walmart_rate_limited");
});

test("marketplace-walmart: listItems + getItem — price read, missing price is null never 0", async () => {
  const { client } = clientWithMock([
    [
      "GET",
      /\/v3\/items\?/,
      () =>
        mockResponse(200, {
          ItemResponse: [
            { sku: "WM-TEST-001", productName: "[TEST] Ceramic Mug", price: { currency: "USD", amount: "12.34" }, lifecycleStatus: "ACTIVE", wpid: "WPID-1" },
            { sku: "WM-TEST-002", productName: "[TEST] Priceless Vase", lifecycleStatus: "ACTIVE" },
          ],
          totalItems: 2,
        }),
    ],
    [
      "GET",
      /\/v3\/items\/WM-TEST-001$/,
      () =>
        mockResponse(200, {
          ItemResponse: [{ sku: "WM-TEST-001", productName: "[TEST] Ceramic Mug", price: { currency: "USD", amount: "12.34" }, lifecycleStatus: "ACTIVE" }],
        }),
    ],
    ["GET", /\/v3\/items\/WM-NOPE$/, () => mockResponse(404, { message: "not found" })],
  ]);
  const listed = await client.listItems({ limit: 2 });
  assert.equal(listed.total, 2);
  assert.equal(listed.items[0].sku, "WM-TEST-001");
  assert.equal(listed.items[0].priceMinor, 1234);
  assert.equal(listed.items[0].currency, "USD");
  assert.equal(listed.items[1].priceMinor, null, "an item with no price from Walmart has unknown price, never 0");
  const item = await client.getItem({ sku: "WM-TEST-001" });
  assert.equal(item.priceMinor, 1234);
  await assert.rejects(client.getItem({ sku: "WM-NOPE" }), (err) => err.code === "walmart_item_not_found");
  await assert.rejects(client.getItem({ sku: "" }), (err) => err.code === "walmart_sku_required");
});

test("marketplace-walmart: getInventory + updateInventory — unknown stock is null, bad quantity refused", async () => {
  const { client, fetchImpl } = clientWithMock([
    [
      "GET",
      /\/v3\/inventory\?/,
      (url) => {
        if (url.includes("WM-NOPE")) return mockResponse(404, { message: "not found" });
        return mockResponse(200, { sku: "WM-TEST-001", quantity: { unit: "EACH", amount: 21 }, shipNode: "NODE-1" });
      },
    ],
    [
      "PUT",
      /\/v3\/inventory$/,
      () => mockResponse(200, { sku: "WM-TEST-001", quantity: { unit: "EACH", amount: 30 } }),
    ],
  ]);
  const inv = await client.getInventory({ sku: "WM-TEST-001" });
  assert.equal(inv.quantity, 21);
  assert.equal(inv.unit, "EACH");
  assert.equal(inv.shipNode, "NODE-1");
  const updated = await client.updateInventory({ sku: "WM-TEST-001", quantity: 30 });
  assert.equal(updated.acknowledged, true);
  const putCall = fetchImpl.calls.find((c) => c.method === "PUT" && /\/v3\/inventory$/.test(c.url));
  assert.deepEqual(JSON.parse(putCall.body), { sku: "WM-TEST-001", quantity: { unit: "EACH", amount: 30 } });
  await assert.rejects(client.updateInventory({ sku: "WM-TEST-001", quantity: -1 }), (err) => err.code === "walmart_invalid_quantity");
  await assert.rejects(client.updateInventory({ sku: "WM-TEST-001", quantity: 1.5 }), (err) => err.code === "walmart_invalid_quantity");
  await assert.rejects(client.getInventory({ sku: "WM-NOPE" }), (err) => err.code === "walmart_item_not_found");
});

test("marketplace-walmart: updatePrice sends integer minor units as a USD decimal string, refuses <= 0", async () => {
  const { client, fetchImpl } = clientWithMock([
    ["PUT", /\/v3\/price$/, () => mockResponse(200, { sku: "WM-TEST-001", message: "Price has been updated for the item." })],
  ]);
  const updated = await client.updatePrice({ sku: "WM-TEST-001", priceMinor: 1234 });
  assert.equal(updated.acknowledged, true);
  assert.equal(updated.priceMinor, 1234);
  const putCall = fetchImpl.calls.find((c) => c.method === "PUT" && /\/v3\/price$/.test(c.url));
  assert.deepEqual(JSON.parse(putCall.body), {
    sku: "WM-TEST-001",
    pricing: [{ currentPriceType: "BASE", currentPrice: { currency: "USD", amount: "12.34" } }],
  });
  await assert.rejects(client.updatePrice({ sku: "WM-TEST-001", priceMinor: 0 }), (err) => err.code === "walmart_invalid_price");
  await assert.rejects(client.updatePrice({ sku: "WM-TEST-001", priceMinor: -5 }), (err) => err.code === "walmart_invalid_price");
});

test("marketplace-walmart: orders — list, get, acknowledge, ship/refund passthrough", async () => {
  const { client, fetchImpl } = clientWithMock([
    [
      "GET",
      /\/v3\/orders\?/,
      () =>
        mockResponse(200, {
          list: {
            meta: { totalCount: 1 },
            elements: {
              order: [
                {
                  purchaseOrderId: "WM-PO-1001",
                  customerOrderId: "WM-CO-1001",
                  orderStatus: "Created",
                  orderDate: "2026-11-10T00:00:00Z",
                  orderLines: { orderLine: [{ lineNumber: "1", item: { sku: "WM-TEST-001" } }] },
                },
              ],
            },
          },
        }),
    ],
    [
      "GET",
      /\/v3\/orders\/WM-PO-1001$/,
      () =>
        mockResponse(200, {
          order: { purchaseOrderId: "WM-PO-1001", customerOrderId: "WM-CO-1001", orderStatus: "Created", orderLines: { orderLine: [{ lineNumber: "1" }] } },
        }),
    ],
    ["GET", /\/v3\/orders\/WM-PO-9999$/, () => mockResponse(404, { message: "not found" })],
    ["POST", /\/v3\/orders\/WM-PO-1001\/acknowledge$/, () => mockResponse(200, {})],
    ["POST", /\/v3\/orders\/WM-PO-1001\/shipping$/, () => mockResponse(200, {})],
    ["POST", /\/v3\/orders\/WM-PO-1001\/refund$/, () => mockResponse(200, {})],
  ]);
  const listed = await client.listOrders({ status: "Created" });
  assert.equal(listed.total, 1);
  assert.equal(listed.orders[0].purchaseOrderId, "WM-PO-1001");
  assert.equal(listed.orders[0].status, "Created");
  const order = await client.getOrder({ purchaseOrderId: "WM-PO-1001" });
  assert.equal(order.customerOrderId, "WM-CO-1001");
  await assert.rejects(client.getOrder({ purchaseOrderId: "WM-PO-9999" }), (err) => err.code === "walmart_order_not_found");

  const acked = await client.acknowledgeOrder({ purchaseOrderId: "WM-PO-1001", lineNumbers: ["1"] });
  assert.equal(acked.acknowledged, true);
  const ackCall = fetchImpl.calls.find((c) => /acknowledge$/.test(c.url));
  assert.deepEqual(JSON.parse(ackCall.body), {
    orderLines: [{ lineNumber: "1", orderLineStatuses: [{ status: "Acknowledged" }] }],
  });
  await assert.rejects(
    client.acknowledgeOrder({ purchaseOrderId: "WM-PO-1001", lineNumbers: [] }),
    (err) => err.code === "walmart_order_required",
  );

  const shipment = { orderLines: [{ lineNumber: "1", orderLineStatuses: [{ status: "Shipped", trackingInfo: { trackingNumber: "TEST-TRACK-1" } }] }] };
  const shipped = await client.shipOrder({ purchaseOrderId: "WM-PO-1001", orderShipment: shipment });
  assert.equal(shipped.shipped, true);
  const shipCall = fetchImpl.calls.find((c) => /shipping$/.test(c.url));
  assert.deepEqual(JSON.parse(shipCall.body), { orderShipment: shipment }, "shipment body passes through verbatim");
  await assert.rejects(client.shipOrder({ purchaseOrderId: "WM-PO-1001" }), (err) => err.code === "walmart_order_required");

  const refunded = await client.refundOrder({ purchaseOrderId: "WM-PO-1001", orderRefund: { orderLines: [{ lineNumber: "1" }] } });
  assert.equal(refunded.refunded, true);
  await assert.rejects(client.refundOrder({ purchaseOrderId: "WM-PO-1001" }), (err) => err.code === "walmart_order_required");
});

test("marketplace-walmart: returns — list + refund passthrough", async () => {
  const { client, fetchImpl } = clientWithMock([
    ["GET", /\/v3\/returns/, () => mockResponse(200, { returns: [{ returnOrderId: "WM-RET-1", status: "Initiated" }] })],
    ["POST", /\/v3\/returns\/WM-RET-1\/refund$/, () => mockResponse(200, {})],
  ]);
  const listed = await client.listReturns({});
  assert.equal(listed.total, 1);
  assert.equal(listed.returns[0].returnOrderId, "WM-RET-1");
  const refunded = await client.refundReturn({ returnOrderId: "WM-RET-1", refund: { refundAmount: { currency: "USD", amount: "12.34" } } });
  assert.equal(refunded.refunded, true);
  const refundCall = fetchImpl.calls.find((c) => /refund$/.test(c.url));
  assert.deepEqual(JSON.parse(refundCall.body), { refundAmount: { currency: "USD", amount: "12.34" } });
  await assert.rejects(client.refundReturn({ returnOrderId: "WM-RET-1" }), (err) => err.code === "walmart_return_required");
});

test("marketplace-walmart: feeds — submit returns a feedId, status reports ingestion", async () => {
  const { client, fetchImpl } = clientWithMock([
    ["POST", /\/v3\/feeds\?feedType=inventory$/, () => mockResponse(200, { feedId: "WM-FEED-42" })],
    [
      "GET",
      /\/v3\/feeds\/WM-FEED-42$/,
      () => mockResponse(200, { feedId: "WM-FEED-42", feedType: "inventory", ingestionStatus: "PROCESSED", itemsReceived: 2, itemsSucceeded: 2, itemsFailed: 0 }),
    ],
  ]);
  const submitted = await client.submitFeed({ feedType: "inventory", payload: { inventory: [{ sku: "WM-TEST-001", quantity: 5 }] } });
  assert.equal(submitted.feedId, "WM-FEED-42");
  const status = await client.getFeedStatus({ feedId: "WM-FEED-42" });
  assert.equal(status.ingestionStatus, "PROCESSED");
  assert.equal(status.itemsSucceeded, 2);
  assert.equal(status.itemsFailed, 0);
  const feedCall = fetchImpl.calls.find((c) => /\/v3\/feeds\?/.test(c.url));
  assert.match(feedCall.url, /feedType=inventory/);
  await assert.rejects(client.submitFeed({ payload: {} }), (err) => err.code === "walmart_feed_required");
  await assert.rejects(client.submitFeed({ feedType: "inventory" }), (err) => err.code === "walmart_feed_required");
  await assert.rejects(client.getFeedStatus({}), (err) => err.code === "walmart_feed_required");
});

test("marketplace-walmart: recon report passes through as-is (JSON or file)", async () => {
  const { client } = clientWithMock([
    ["GET", /\/v3\/report\/reconreport\/reconFile$/, () => mockResponse(200, { report: "recon", rows: 3 })],
  ]);
  const report = await client.getReconReport();
  assert.equal(report.reportType, "recon");
  assert.equal(report.format, "json");
  assert.equal(report.data.rows, 3);

  const fileClient = clientWithMock([
    [
      "GET",
      /\/v3\/report\/reconreport\/reconFile$/,
      () => mockResponse(200, "date,amount\n2026-11-10,12.34\n", "text/csv"),
    ],
  ]).client;
  const file = await fileClient.getReconReport();
  assert.equal(file.format, "file");
  assert.equal(file.contentType, "text/csv");
  assert.match(file.text, /2026-11-10/);
});

test("marketplace-walmart: unreachable network surfaces as walmart_unreachable, never a fake success", async () => {
  const client = createWalmartMarketplaceClient({
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
    throttleMs: 0,
  });
  await assert.rejects(client.health(), (err) => err.code === "walmart_unreachable");
});
