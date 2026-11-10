import test from "node:test";
import assert from "node:assert/strict";
import {
  createNeweggMarketplaceClient,
  neweggUsdToMinor,
  NEWEGG_BASE_URL,
} from "./marketplace-newegg.mjs";

// Mocked-only tests for the Newegg Marketplace client. No live
// call, no credentials: the API key / secret key / seller ID
// below are TEST fixtures (literal strings), and every Newegg
// response comes from the in-test mock fetch.

const CREDS = { sellerId: "TEST", apiKey: "test-api-key", secretKey: "test-secret-key" };

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const { status = 200, payload = {} } = handler(url, init, calls.length) ?? {};
    return { status, json: async () => payload };
  };
  return { fetchImpl, calls };
}

test("marketplace-newegg: money conversion is decimal-string only", () => {
  assert.equal(neweggUsdToMinor("20.92"), 2092);
  assert.equal(neweggUsdToMinor("25.99"), 2599);
  assert.equal(neweggUsdToMinor("7.255"), 726);
  assert.equal(neweggUsdToMinor(6.2), 620);
  assert.equal(neweggUsdToMinor("0"), 0);
  assert.equal(neweggUsdToMinor(null), null);
  assert.equal(neweggUsdToMinor(undefined), null);
  assert.equal(neweggUsdToMinor(""), null);
  assert.equal(neweggUsdToMinor("not-a-price"), null);
});

test("marketplace-newegg: factory fails closed without credentials", () => {
  assert.throws(() => createNeweggMarketplaceClient({}), (err) => err.code === "marketplace_newegg_not_configured");
  assert.throws(
    () => createNeweggMarketplaceClient({ sellerId: "TEST", apiKey: "k" }),
    (err) => err.code === "marketplace_newegg_not_configured",
  );
  assert.throws(
    () => createNeweggMarketplaceClient({ ...CREDS, platform: "eu" }),
    (err) => err.code === "marketplace_newegg_not_configured",
  );
  assert.throws(
    () => createNeweggMarketplaceClient({ ...CREDS, fetchImpl: null }),
    (err) => err.code === "marketplace_newegg_not_configured",
  );
  const client = createNeweggMarketplaceClient({ ...CREDS, throttleMs: 0 });
  assert.equal(client.provider, "newegg");
  assert.equal(client.platform, "com");
});

test("marketplace-newegg: getInventory normalizes the verified InventoryResult shape", async () => {
  const { fetchImpl, calls } = mockFetch(() => ({
    payload: {
      SellerID: "TEST",
      ItemNumber: "9SIATEST000001",
      SellerPartNumber: "[TEST] PART-001",
      FulfillmentOption: "1",
      Active: "1",
      AvailableQuantity: 50,
      WarehouseAllocation: {
        Warehouse: [
          { WarehouseCode: "35", Quantity: "3" },
          { WarehouseCode: "36", Quantity: 37 },
        ],
      },
    },
  }));
  const client = createNeweggMarketplaceClient({ ...CREDS, fetchImpl, throttleMs: 0 });
  const result = await client.getInventory({ sellerPartNumber: "[TEST] PART-001" });
  assert.equal(result.sellerPartNumber, "[TEST] PART-001");
  assert.equal(result.itemNumber, "9SIATEST000001");
  assert.equal(result.active, true);
  assert.equal(result.availableQuantity, 50);
  assert.equal(result.fulfillmentOption, "1");
  assert.deepEqual(result.warehouses, [
    { code: "35", quantity: 3 },
    { code: "36", quantity: 37 },
  ]);
  assert.equal(calls.length, 1);
  // Newegg.com inventory URL carries no version (per the docs example).
  assert.equal(calls[0].url, `${NEWEGG_BASE_URL}/contentmgmt/item/inventory?sellerid=TEST`);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "test-api-key");
  assert.equal(calls[0].init.headers.SecretKey, "test-secret-key");
  assert.equal(calls[0].init.headers.Accept, "application/json");
  assert.deepEqual(JSON.parse(calls[0].init.body), { Type: "1", Value: "[TEST] PART-001" });
});

test("marketplace-newegg: B2B/CAN inventory carries version=304", async () => {
  const { fetchImpl, calls } = mockFetch(() => ({
    payload: { SellerPartNumber: "[TEST] PART-002", ItemNumber: "9SIATEST000002", Active: 0, AvailableQuantity: 0 },
  }));
  const client = createNeweggMarketplaceClient({ ...CREDS, platform: "b2b", fetchImpl, throttleMs: 0 });
  const result = await client.getInventory({ sellerPartNumber: "[TEST] PART-002" });
  assert.equal(result.availableQuantity, 0);
  assert.equal(result.active, false);
  assert.deepEqual(result.warehouses, []);
  assert.equal(calls[0].url, `${NEWEGG_BASE_URL}/b2b/contentmgmt/item/inventory?sellerid=TEST&version=304`);
});

test("marketplace-newegg: getPrice converts decimals, missing prices stay null", async () => {
  const { fetchImpl, calls } = mockFetch(() => ({
    payload: {
      SellerID: "TEST",
      ItemNumber: "9SIATEST000001",
      SellerPartNumber: "[TEST] PART-001",
      ShipByNewegg: "1",
      Active: "0",
      MAP: 25.99,
      CheckoutMAP: 0,
      SellingPrice: 20.92,
      EnableFreeShipping: "1",
      OnPromotion: "1,5",
      LimitQuantity: 1,
    },
  }));
  const client = createNeweggMarketplaceClient({ ...CREDS, fetchImpl, throttleMs: 0 });
  const result = await client.getPrice({ sellerPartNumber: "[TEST] PART-001" });
  assert.equal(result.sellingPriceMinor, 2092);
  assert.equal(result.mapMinor, 2599);
  assert.equal(result.msrpMinor, null, "MSRP absent from the response is null, never 0");
  assert.equal(result.active, false);
  assert.equal(result.freeShipping, true);
  assert.equal(result.onPromotion, "1,5");
  assert.equal(result.shipByNewegg, true);
  assert.equal(calls[0].url, `${NEWEGG_BASE_URL}/contentmgmt/item/price?sellerid=TEST`);
  assert.deepEqual(JSON.parse(calls[0].init.body), { Type: "1", Value: "[TEST] PART-001" });
});

test("marketplace-newegg: unknown item (CT026) and bad part number (CT002) surface as named errors", async () => {
  const notFound = mockFetch(() => ({ payload: [{ Code: "CT026", Message: "No data found" }] }));
  const client = createNeweggMarketplaceClient({ ...CREDS, fetchImpl: notFound.fetchImpl, throttleMs: 0 });
  await assert.rejects(
    client.getInventory({ sellerPartNumber: "[TEST] MISSING" }),
    (err) => err.code === "marketplace_newegg_item_not_found",
  );

  const badPart = mockFetch(() => ({ payload: [{ Code: "CT002", Message: "Invalid SellerPartNumber" }] }));
  const client2 = createNeweggMarketplaceClient({ ...CREDS, fetchImpl: badPart.fetchImpl, throttleMs: 0 });
  await assert.rejects(
    client2.getPrice({ sellerPartNumber: "[TEST] BAD" }),
    (err) => err.code === "marketplace_newegg_error" && /CT002/.test(err.message),
  );
});

test("marketplace-newegg: missing quantity is unknown, never guessed at 0", async () => {
  const { fetchImpl } = mockFetch(() => ({
    payload: { SellerPartNumber: "[TEST] PART-003", ItemNumber: "9SIATEST000003", Active: 1 },
  }));
  const client = createNeweggMarketplaceClient({ ...CREDS, fetchImpl, throttleMs: 0 });
  await assert.rejects(
    client.getInventory({ sellerPartNumber: "[TEST] PART-003" }),
    (err) => err.code === "marketplace_newegg_error" && /AvailableQuantity/.test(err.message),
  );
});

test("marketplace-newegg: 429 and network failure are named, not swallowed", async () => {
  const limited = mockFetch(() => ({ status: 429, payload: { message: "too many" } }));
  const client = createNeweggMarketplaceClient({ ...CREDS, fetchImpl: limited.fetchImpl, throttleMs: 0 });
  await assert.rejects(
    client.getPrice({ sellerPartNumber: "[TEST] PART-001" }),
    (err) => err.code === "marketplace_newegg_rate_limited",
  );

  const failingFetch = async () => {
    throw new Error("socket hang up");
  };
  const client2 = createNeweggMarketplaceClient({ ...CREDS, fetchImpl: failingFetch, throttleMs: 0 });
  await assert.rejects(
    client2.getInventory({ sellerPartNumber: "[TEST] PART-001" }),
    (err) => err.code === "marketplace_newegg_unreachable",
  );
});

test("marketplace-newegg: order status / info / ship use the verified URLs and verbs, raw passthrough", async () => {
  const { fetchImpl, calls } = mockFetch((url) => ({
    payload: { echo: url, IsSuccess: true },
  }));
  const client = createNeweggMarketplaceClient({ ...CREDS, fetchImpl, throttleMs: 0 });

  const status = await client.getOrderStatus({ orderNumber: 123456 });
  assert.equal(status.orderNumber, "123456");
  assert.equal(status.raw.IsSuccess, true);
  assert.equal(calls[0].url, `${NEWEGG_BASE_URL}/ordermgmt/orderstatus/orders/123456?sellerid=TEST`);
  assert.equal(calls[0].init.method, "GET");

  const info = await client.getOrderInfo({ request: { OrderDateFrom: "11/01/2026" } });
  assert.equal(info.raw.IsSuccess, true);
  assert.equal(calls[1].url, `${NEWEGG_BASE_URL}/ordermgmt/order/orderinfo?sellerid=TEST&version=315`);
  assert.equal(calls[1].init.method, "PUT");
  assert.deepEqual(JSON.parse(calls[1].init.body), { OperationType: "GetOrderInfoRequest", OrderDateFrom: "11/01/2026" });

  const shipped = await client.shipOrder({
    orderNumber: 123456,
    shipment: { ShipCarrier: "[TEST] Carrier", TrackingNumber: "[TEST] TRACK-1" },
  });
  assert.equal(shipped.orderNumber, "123456");
  assert.equal(calls[2].url, `${NEWEGG_BASE_URL}/ordermgmt/orderstatus/orders/123456?sellerid=TEST&version=304`);
  assert.equal(calls[2].init.method, "PUT");
  const shipBody = JSON.parse(calls[2].init.body);
  assert.equal(shipBody.Action, 2, "Action 2 = ship order");
  assert.equal(shipBody.SellerID, "TEST");
  assert.equal(shipBody.SONumber, 123456);
});

test("marketplace-newegg: settlement + RMA list reports use the verified report endpoint", async () => {
  const { fetchImpl, calls } = mockFetch(() => ({ payload: { rows: [] } }));
  const client = createNeweggMarketplaceClient({ ...CREDS, fetchImpl, throttleMs: 0 });
  await client.getSettlementSummary({});
  assert.equal(calls[0].url, `${NEWEGG_BASE_URL}/reportmgmt/report/result?sellerid=TEST&version=308`);
  assert.equal(calls[0].init.method, "PUT");
  assert.deepEqual(JSON.parse(calls[0].init.body), { OperationType: "SettlementSummaryReportRequest", PageSize: 100 });
  await client.getRmaList({});
  assert.equal(calls[1].url, `${NEWEGG_BASE_URL}/reportmgmt/report/result?sellerid=TEST&version=320`);
  assert.deepEqual(JSON.parse(calls[1].init.body), { OperationType: "RMAListReportRequest", PageSize: 100 });
});

test("marketplace-newegg: createItem and submitRma are unsupported, never faked", async () => {
  const client = createNeweggMarketplaceClient({ ...CREDS, throttleMs: 0 });
  await assert.rejects(client.createItem(), (err) => err.code === "marketplace_newegg_unsupported");
  await assert.rejects(client.submitRma(), (err) => err.code === "marketplace_newegg_unsupported");
});

test("marketplace-newegg: health is config-only without a probe, a real read with one", async () => {
  const { fetchImpl, calls } = mockFetch(() => ({
    payload: { SellerPartNumber: "[TEST] PART-001", ItemNumber: "9SIATEST000001", Active: 1, AvailableQuantity: 7 },
  }));
  const client = createNeweggMarketplaceClient({ ...CREDS, fetchImpl, throttleMs: 0 });
  const configOnly = await client.health();
  assert.equal(configOnly.ok, true);
  assert.equal(configOnly.checked, "config");
  assert.equal(calls.length, 0, "config-only health makes no network call");
  const probed = await client.health({ probeSellerPartNumber: "[TEST] PART-001" });
  assert.equal(probed.ok, true);
  assert.equal(probed.checked, "inventory");
  assert.equal(calls.length, 1);
});
