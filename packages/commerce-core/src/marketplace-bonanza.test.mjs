import test from "node:test";
import assert from "node:assert/strict";
import {
  createBonanzaMarketplaceAdapter,
  bonanzaUsdToMinor,
  bonanzaMinorToUsd,
  BONANZA_STANDARD_URL,
  BONANZA_SECURE_URL,
} from "./marketplace-bonanza.mjs";

// DB-free: every Bonanza response below is mocked, shaped like
// the real Bonapitit payloads (api.bonanza.com, verified
// 2026-11-10). No live key, no live call, no money moves.
// Bonanza publishes NO sandbox, so writes are live operations:
// the factory is read-only by default and write tests pass
// allowLiveWrites: true explicitly.

function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url, method: opts.method ?? "POST", body, headers: opts.headers ?? {} });
    const requestName = body ? Object.keys(body)[0] : null;
    const handler = routes[requestName];
    if (!handler) throw new Error(`unmocked Bonanza call: ${requestName} -> ${url}`);
    const payload = typeof handler === "function" ? handler({ url, body, calls }) : handler;
    return { status: payload.__status ?? 200, ok: true, json: async () => payload };
  };
  return { fetchImpl, calls };
}

const searchPayload = {
  findItemsByKeywordsResponse: {
    ack: "Success",
    timestamp: "2026-11-10T05:00:00.000Z",
    paginationOutput: { totalEntries: 3, pageNumber: 1, entriesPerPage: 20 },
    searchResult: {
      item: [
        {
          itemId: "1780700811",
          title: "[TEST] Ceramic Mug 1",
          sku: "TEST-SKU-001",
          sellingStatus: { currentPrice: 12.34, sellingState: "Active" },
          primaryCategory: { categoryId: "123", categoryName: "Home & Kitchen" },
        },
        {
          itemId: "1780700812",
          title: "[TEST] Ceramic Mug 2",
          listingInfo: { buyItNowPrice: 4.5 },
          sellingStatus: { sellingState: "Active" },
          primaryCategory: { categoryId: "123", categoryName: "Home & Kitchen" },
        },
        {
          itemId: "1780700813",
          title: "[TEST] Unpriced Mug",
          sellingStatus: { sellingState: "Active" },
          primaryCategory: { categoryId: "123", categoryName: "Home & Kitchen" },
        },
      ],
    },
  },
};

const singleItemPayload = {
  getSingleItemResponse: {
    ack: "Success",
    item: {
      itemID: "1780700811",
      title: "[TEST] Ceramic Mug 1",
      currentPrice: 9.99,
      quantity: 3,
      listingStatus: "Active",
      sku: "TEST-SKU-001",
      primaryCategory: { categoryId: "123", categoryName: "Home & Kitchen" },
    },
  },
};

const boothItemsPayload = {
  getBoothItemsResponse: {
    ack: "Success",
    currentPage: 1,
    size: 2,
    totalEntries: 2,
    items: [
      { itemID: "1780700811", title: "[TEST] Ceramic Mug 1", currentPrice: 9.99, quantity: 3, listingStatus: "Active", sku: "TEST-SKU-001" },
      { itemID: "1780700812", title: "[TEST] Ceramic Mug 2", currentPrice: "7.255", quantity: 0, listingStatus: "Active", sku: "TEST-SKU-002" },
    ],
  },
};

const addItemPayload = {
  addFixedPriceItemResponse: { ack: "Success", itemId: "1780700999" },
};

const addItemQueuedPayload = {
  addFixedPriceItemResponse: { success: true, resultMessage: "Item queued for addition" },
};

const updateInventoryPayload = {
  updateInventoryResponse: {
    ack: "Success",
    1780700811: { success: true },
    1780700812: { success: false, message: "CannotFindItem" },
  },
};

const ordersPayload = {
  getOrdersResponse: {
    ack: "Success",
    hasMoreOrders: false,
    paginationResult: { totalNumberOfEntries: 1, totalNumberOfPages: 1, pageNumber: 1 },
    orderArray: {
      order: [
        {
          orderID: 555001,
          orderStatus: "Completed",
          checkoutStatus: { status: "Complete" },
          amountPaid: 25.68,
          amountSaved: 2.0,
          buyerUserId: 987,
          buyerUserName: "[TEST] buyer",
          createdTime: "2026-11-09T10:00:00.000Z",
          itemArray: {
            item: [
              { itemID: 1780700811, title: "[TEST] Ceramic Mug 1", price: 12.34, quantity: 2, sellerInventoryID: "TEST-SKU-001" },
            ],
          },
        },
      ],
    },
  },
};

const completeSalePayload = {
  completeSaleResponse: { ack: "Success", skippedProcessing: false },
};

const failurePayload = (type, message) => ({
  getOrdersResponse: {
    ack: "Failure",
    errorMessage: { error: [{ category: "Request", type, message }] },
  },
});

function baseRoutes() {
  return {
    findItemsByKeywordsRequest: searchPayload,
    getSingleItemRequest: singleItemPayload,
    getBoothItemsRequest: boothItemsPayload,
    addFixedPriceItemRequest: addItemPayload,
    updateInventoryRequest: updateInventoryPayload,
    getOrdersRequest: ordersPayload,
    completeSaleRequest: completeSalePayload,
  };
}

function makeAdapter(routes = baseRoutes(), extra = {}) {
  const { fetchImpl, calls } = mockFetch(routes);
  const adapter = createBonanzaMarketplaceAdapter({
    devId: "test-dev-id",
    certId: "test-cert-id",
    authToken: "test-user-token",
    boothId: "test-booth",
    fetchImpl,
    throttleMs: 0,
    ...extra,
  });
  return { adapter, calls };
}

test("bonanza money: USD decimals convert to integer minor units by string parsing, never float math", () => {
  assert.equal(bonanzaUsdToMinor("12.34"), 1234);
  assert.equal(bonanzaUsdToMinor("9.99"), 999);
  assert.equal(bonanzaUsdToMinor(6.2), 620);
  assert.equal(bonanzaUsdToMinor("7.255"), 726); // half-up on the third decimal
  assert.equal(bonanzaUsdToMinor(null), null);
  assert.equal(bonanzaUsdToMinor(""), null);
  assert.equal(bonanzaUsdToMinor("not-a-price"), null);
  assert.equal(bonanzaMinorToUsd(1152), 11.52);
  assert.equal(bonanzaMinorToUsd(536), 5.36);
  assert.equal(bonanzaMinorToUsd(0), 0);
});

test("bonanza factory: fail-closed without devId or fetch", () => {
  assert.throws(
    () => createBonanzaMarketplaceAdapter({}),
    (err) => err.code === "bonanza_adapter_not_configured",
  );
  assert.throws(
    () => createBonanzaMarketplaceAdapter({ devId: "x", fetchImpl: null }),
    (err) => err.code === "bonanza_adapter_not_configured",
  );
  // A read-only adapter (no cert, no token) still builds: reads
  // on the standard endpoint need only the dev ID.
  const { fetchImpl } = mockFetch(baseRoutes());
  const adapter = createBonanzaMarketplaceAdapter({ devId: "test-dev-id", fetchImpl, throttleMs: 0 });
  assert.equal(adapter.provider, "bonanza");
  assert.equal(adapter.sandbox, false, "Bonanza publishes no sandbox");
  assert.equal(adapter.liveWritesAllowed, false);
});

test("bonanza health + search: standard endpoint, dev-name header only, prices to minor units", async () => {
  const { adapter, calls } = makeAdapter();
  const health = await adapter.health();
  assert.equal(health.ok, true);
  assert.equal(health.provider, "bonanza");

  const { items, total, page } = await adapter.searchItems({ keywords: "ceramic mug", size: 20 });
  assert.equal(total, 3);
  assert.equal(page, 1);
  assert.equal(items.length, 2, "the unpriced item is skipped, never priced 0");
  assert.equal(items[0].itemId, "1780700811");
  assert.equal(items[0].title, "[TEST] Ceramic Mug 1");
  assert.equal(items[0].priceMinor, 1234);
  assert.equal(items[0].currency, "USD");
  assert.equal(items[0].quantity, null, "search results carry no quantity in the docs — unknown, never 0");
  assert.equal(items[0].listingStatus, "Active");
  assert.equal(items[1].priceMinor, 450, "falls back to listingInfo.buyItNowPrice");
  assert.deepEqual(adapter.skippedItems, [{ itemId: "1780700813", reason: "bonanza_item_no_price" }]);

  // Every call went to the standard endpoint with only the
  // dev-name header — no cert, no user token on search.
  for (const call of calls) {
    assert.equal(call.url, BONANZA_STANDARD_URL);
    assert.equal(call.headers["X-BONANZLE-API-DEV-NAME"], "test-dev-id");
    assert.equal(call.headers["X-BONANZLE-API-CERT-NAME"], undefined);
  }
  const searchCall = calls.find((c) => c.body.findItemsByKeywordsRequest?.keywords === "ceramic mug");
  assert.equal(searchCall.body.findItemsByKeywordsRequest.keywords, "ceramic mug");
  assert.equal(searchCall.body.findItemsByKeywordsRequest.paginationInput.entriesPerPage, 20);

  await assert.rejects(
    adapter.searchItems({ keywords: "   " }),
    (err) => err.code === "bonanza_search_keywords_required",
  );
});

test("bonanza getItem: flat item shape maps price + quantity", async () => {
  const { adapter } = makeAdapter();
  const item = await adapter.getItem({ itemId: "1780700811" });
  assert.equal(item.itemId, "1780700811");
  assert.equal(item.priceMinor, 999);
  assert.equal(item.quantity, 3);
  assert.equal(item.sku, "TEST-SKU-001");
  assert.equal(item.categoryId, "123");
  await assert.rejects(
    adapter.getItem({}),
    (err) => err.code === "bonanza_item_id_required",
  );
});

test("bonanza getItem: missing item is a named error, never a fake item", async () => {
  const routes = baseRoutes();
  routes.getSingleItemRequest = { getSingleItemResponse: { ack: "Success" } };
  const { adapter } = makeAdapter(routes);
  await assert.rejects(
    adapter.getItem({ itemId: "nope" }),
    (err) => err.code === "bonanza_item_not_found",
  );
});

test("bonanza listBoothItems: secure endpoint, for_sale needs no user token, other statuses do", async () => {
  // No authToken at all: for_sale works.
  const { fetchImpl, calls } = mockFetch(baseRoutes());
  const readOnly = createBonanzaMarketplaceAdapter({
    devId: "test-dev-id",
    certId: "test-cert-id",
    boothId: "test-booth",
    fetchImpl,
    throttleMs: 0,
  });
  const { items, total } = await readOnly.listBoothItems({});
  assert.equal(total, 2);
  assert.equal(items.length, 2);
  assert.equal(items[0].priceMinor, 999);
  assert.equal(items[0].quantity, 3);
  assert.equal(items[1].priceMinor, 726, "string price 7.255 converts half-up");
  assert.equal(items[1].quantity, 0, "a listed 0 quantity is real data, not unknown");
  const call = calls[0];
  assert.equal(call.url, BONANZA_SECURE_URL);
  assert.equal(call.headers["X-BONANZLE-API-CERT-NAME"], "test-cert-id");
  assert.equal(call.body.getBoothItemsRequest.boothId, "test-booth");
  assert.deepEqual(call.body.getBoothItemsRequest.itemStatus, ["for_sale"]);
  assert.equal(call.body.getBoothItemsRequest.requesterCredentials, undefined);

  // A non-for_sale status without a token refuses before any call.
  await assert.rejects(
    readOnly.listBoothItems({ itemStatus: ["sold"] }),
    (err) => err.code === "bonanza_auth_token_required",
  );
  assert.equal(calls.length, 1, "the refused call never hit the network");

  // With a token, the token rides in requesterCredentials.
  const { adapter, calls: calls2 } = makeAdapter();
  await adapter.listBoothItems({ itemStatus: ["sold", "reserved"] });
  assert.equal(calls2[0].body.getBoothItemsRequest.requesterCredentials.bonanzleAuthToken, "test-user-token");

  await assert.rejects(
    readOnly.listBoothItems({ itemStatus: ["bogus"] }),
    (err) => err.code === "bonanza_invalid_item_status",
  );
  await assert.rejects(
    createBonanzaMarketplaceAdapter({ devId: "x", fetchImpl, throttleMs: 0 }).listBoothItems({}),
    (err) => err.code === "bonanza_booth_required",
  );
});

test("bonanza writes: refused by default — no sandbox means no safe default", async () => {
  const { adapter, calls } = makeAdapter();
  assert.equal(adapter.liveWritesAllowed, false);
  await assert.rejects(
    adapter.createListing({ title: "[TEST] Mug", priceMinor: 1234, quantity: 1, categoryId: 123 }),
    (err) => err.code === "bonanza_live_write_not_authorized",
  );
  await assert.rejects(
    adapter.updatePriceQuantity({ updates: [{ itemId: "1780700811", priceMinor: 1234 }] }),
    (err) => err.code === "bonanza_live_write_not_authorized",
  );
  await assert.rejects(
    adapter.completeSale({ transactionId: 555001, trackingNumber: "TRK1", carrier: "usps" }),
    (err) => err.code === "bonanza_live_write_not_authorized",
  );
  assert.equal(calls.length, 0, "no refused write ever hit the network");
});

test("bonanza createListing (allowLiveWrites): request shape per the docs, queued booth handled", async () => {
  const { adapter, calls } = makeAdapter(baseRoutes(), { allowLiveWrites: true });
  const created = await adapter.createListing({
    title: "[TEST] Ceramic Mug",
    priceMinor: 1234,
    quantity: 2,
    categoryId: 123,
    sku: "TEST-SKU-001",
    allowForSale: true,
  });
  assert.deepEqual(created, { itemId: "1780700999", queued: false });
  const call = calls[0];
  assert.equal(call.url, BONANZA_SECURE_URL);
  const item = call.body.addFixedPriceItemRequest.item;
  assert.equal(item.title, "[TEST] Ceramic Mug");
  assert.equal(item.price, 12.34);
  assert.equal(item.quantity, 2);
  assert.equal(item.primaryCategory.categoryId, 123);
  assert.equal(item.sku, "TEST-SKU-001");
  assert.equal(item.allowForSale, true);
  assert.equal(call.body.addFixedPriceItemRequest.requesterCredentials.bonanzleAuthToken, "test-user-token");

  // A booth with >40k items queues the add instead of returning an itemId.
  const routes = baseRoutes();
  routes.addFixedPriceItemRequest = addItemQueuedPayload;
  const { adapter: queued } = makeAdapter(routes, { allowLiveWrites: true });
  assert.deepEqual(
    await queued.createListing({ title: "[TEST] Mug", priceMinor: 100, quantity: 1, categoryId: 123 }),
    { itemId: null, queued: true },
  );

  // Field validation refuses before any call.
  await assert.rejects(
    adapter.createListing({ title: "x".repeat(81), priceMinor: 100, quantity: 1, categoryId: 123 }),
    (err) => err.code === "bonanza_listing_field_missing",
  );
  await assert.rejects(
    adapter.createListing({ title: "[TEST] Mug", priceMinor: 100, quantity: 1 }),
    (err) => err.code === "bonanza_listing_field_missing",
  );
  await assert.rejects(
    adapter.createListing({ title: "[TEST] Mug", priceMinor: -5, quantity: 1, categoryId: 123 }),
    (err) => err.code === "bonanza_listing_field_missing",
  );
});

test("bonanza updatePriceQuantity (allowLiveWrites): 99-item cap, per-item results", async () => {
  const { adapter, calls } = makeAdapter(baseRoutes(), { allowLiveWrites: true });
  const result = await adapter.updatePriceQuantity({
    updates: [
      { itemId: "1780700811", priceMinor: 1152, quantity: 5 },
      { itemId: "1780700812", quantity: 0 },
    ],
  });
  assert.equal(result.queued, false);
  assert.deepEqual(result.results, [
    { itemId: "1780700811", success: true, message: null },
    { itemId: "1780700812", success: false, message: "CannotFindItem" },
  ]);
  const updates = calls[0].body.updateInventoryRequest.updates;
  assert.equal(updates["1780700811"].price, 11.52);
  assert.equal(updates["1780700811"].quantity, 5);
  assert.equal(updates["1780700812"].price, undefined);
  assert.equal(updates["1780700812"].quantity, 0);

  await assert.rejects(
    adapter.updatePriceQuantity({ updates: [] }),
    (err) => err.code === "bonanza_update_empty",
  );
  await assert.rejects(
    adapter.updatePriceQuantity({ updates: Array.from({ length: 100 }, (_, i) => ({ itemId: String(i), quantity: 1 })) }),
    (err) => err.code === "bonanza_update_too_large",
  );
  await assert.rejects(
    adapter.updatePriceQuantity({ updates: [{ itemId: "1780700811" }] }),
    (err) => err.code === "bonanza_update_field_missing",
  );
});

test("bonanza getOrders: seller orders map to integer minor units", async () => {
  const { adapter, calls } = makeAdapter();
  const { orders, total, hasMoreOrders } = await adapter.getOrders({ role: "seller" });
  assert.equal(total, 1);
  assert.equal(hasMoreOrders, false);
  assert.equal(orders.length, 1);
  const [order] = orders;
  assert.equal(order.orderId, "555001");
  assert.equal(order.status, "Completed");
  assert.equal(order.checkoutStatus, "Complete");
  assert.equal(order.amountPaidMinor, 2568);
  assert.equal(order.amountSavedMinor, 200);
  assert.equal(order.buyerUserName, "[TEST] buyer");
  assert.equal(order.lines.length, 1);
  assert.equal(order.lines[0].itemId, "1780700811");
  assert.equal(order.lines[0].priceMinor, 1234);
  assert.equal(order.lines[0].quantity, 2);
  assert.equal(order.lines[0].sku, "TEST-SKU-001");
  assert.equal(calls[0].body.getOrdersRequest.orderRole, "seller");

  await assert.rejects(
    adapter.getOrders({ role: "admin" }),
    (err) => err.code === "bonanza_invalid_order_role",
  );
  await assert.rejects(
    adapter.getOrders({ orderStatus: "Flying" }),
    (err) => err.code === "bonanza_invalid_order_status",
  );
});

test("bonanza completeSale (allowLiveWrites): tracking + carrier per the docs", async () => {
  const { adapter, calls } = makeAdapter(baseRoutes(), { allowLiveWrites: true });
  const result = await adapter.completeSale({
    transactionId: 555001,
    trackingNumber: "1Z999AA10123456784",
    carrier: "ups",
    shipped: true,
    notes: "[TEST] shipped",
  });
  assert.deepEqual(result, { transactionId: "555001", shipped: true, skippedProcessing: false });
  const body = calls[0].body.completeSaleRequest;
  assert.equal(body.transactionID, 555001);
  assert.equal(body.shipped, true);
  assert.equal(body.shipment.shippingTrackingNumber, "1Z999AA10123456784");
  assert.equal(body.shipment.shippingCarrierUsed, "ups");
  assert.equal(body.shipment.notes, "[TEST] shipped");

  await assert.rejects(
    adapter.completeSale({ transactionId: 1, carrier: "dhl" }),
    (err) => err.code === "bonanza_complete_sale_field_missing",
  );
  await assert.rejects(
    adapter.completeSale({}),
    (err) => err.code === "bonanza_complete_sale_field_missing",
  );
});

test("bonanza API failure: ack Failure + errorMessage surfaces as bonanza_api_error", async () => {
  const routes = baseRoutes();
  routes.getOrdersRequest = failurePayload("InvalidToken", "The user token is not verified");
  const { adapter } = makeAdapter(routes);
  await assert.rejects(
    adapter.getOrders({}),
    (err) => err.code === "bonanza_api_error" && /InvalidToken/.test(err.message) && /not verified/.test(err.message),
  );
});

test("bonanza unreachable: network failure is a named error, never a fake success", async () => {
  const adapter = createBonanzaMarketplaceAdapter({
    devId: "test-dev-id",
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
    throttleMs: 0,
  });
  await assert.rejects(
    adapter.searchItems({ keywords: "mug" }),
    (err) => err.code === "bonanza_unreachable",
  );
});

test("bonanza unsupported: settlement / ads / returns / cancel are named errors, never faked", async () => {
  const { adapter } = makeAdapter();
  await assert.rejects(adapter.getSettlement(), (err) => err.code === "bonanza_settlement_unsupported");
  await assert.rejects(adapter.createAd(), (err) => err.code === "bonanza_ads_unsupported");
  await assert.rejects(adapter.openReturn(), (err) => err.code === "bonanza_returns_unsupported");
  await assert.rejects(adapter.cancelOrder(), (err) => err.code === "bonanza_cancel_unsupported");
});
