import test from "node:test";
import assert from "node:assert/strict";
import {
  createMercadoLibreClient,
  mlDecimalToMinor,
  mlMinorToDecimal,
  ML_BASE_URL,
  ML_SITES,
} from "./marketplace-mercadolibre.mjs";

// Mercado Libre client — MOCKED responses only. No live call is
// ever made: every test injects a deterministic fetchImpl and
// asserts the exact URL, headers and body the client would send.
// Mock data is labeled [TEST] wherever it surfaces.

// Minimal mock fetch: routes by method+path to canned responses
// and records every call for assertion.
function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body ?? null });
    const path = url.replace(ML_BASE_URL, "");
    const key = `${init.method ?? "GET"} ${path.split("?")[0]}`;
    const route = routes[key] ?? routes[path] ?? null;
    if (!route) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ message: "no mock route" }) };
    }
    const status = route.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(route.body ?? {}),
    };
  };
  return { fetchImpl, calls };
}

const TEST_ITEM = {
  id: "MLA123456789",
  site_id: "MLA",
  title: "[TEST] Ceramic Mug",
  price: 1234.56,
  currency_id: "ARS",
  available_quantity: 21,
  status: "active",
  permalink: "https://articulo.mercadolibre.com.ar/MLA-123456789",
  seller_id: 987654321,
  listing_type_id: "gold_special",
  condition: "new",
};

test("mercadolibre: mlDecimalToMinor converts by decimal string, never float math", () => {
  assert.equal(mlDecimalToMinor("123.45"), 12345);
  assert.equal(mlDecimalToMinor(1234.56), 123456);
  assert.equal(mlDecimalToMinor("7.255"), 726, "half-up on the third decimal");
  assert.equal(mlDecimalToMinor(6.2), 620);
  assert.equal(mlDecimalToMinor("0"), 0);
  assert.equal(mlDecimalToMinor(null), null, "no price stays null, never 0");
  assert.equal(mlDecimalToMinor(""), null);
  assert.equal(mlDecimalToMinor("not-a-price"), null);
});

test("mercadolibre: mlMinorToDecimal round-trips integer minor units", () => {
  assert.equal(mlMinorToDecimal(12345), "123.45");
  assert.equal(mlMinorToDecimal(620), "6.20");
  assert.equal(mlMinorToDecimal(0), "0.00");
  assert.throws(() => mlMinorToDecimal(-1), (err) => err.code === "mercadolibre_invalid_amount");
  assert.throws(() => mlMinorToDecimal(12.5), (err) => err.code === "mercadolibre_invalid_amount");
});

test("mercadolibre: factory fails closed without an access token, never a fake client", () => {
  assert.throws(() => createMercadoLibreClient({}), (err) => err.code === "mercadolibre_not_configured");
  assert.throws(() => createMercadoLibreClient({ accessToken: "x", siteId: "XXX" }), (err) => err.code === "mercadolibre_not_configured");
  assert.throws(
    () => createMercadoLibreClient({ accessToken: "x", fetchImpl: "not-a-function" }),
    (err) => err.code === "mercadolibre_not_configured",
  );
});

test("mercadolibre: sites table covers the seven LatAm sites", () => {
  assert.deepEqual(Object.keys(ML_SITES).sort(), ["MCO", "MLA", "MLB", "MLC", "MLM", "MLU", "MPE"]);
  assert.equal(ML_SITES.MLA.currency, "ARS");
  assert.equal(ML_SITES.MLB.currency, "BRL");
  assert.equal(ML_SITES.MLM.currency, "MXN");
});

test("mercadolibre: getMe sends Bearer auth to /users/me", async () => {
  const { fetchImpl, calls } = mockFetch({
    "GET /users/me": { body: { id: 987654321, nickname: "[TEST] seller", site_id: "MLA", country_id: "AR", email: "seller@example.test", user_type: "normal" } },
  });
  const client = createMercadoLibreClient({ accessToken: "test-token", fetchImpl });
  const me = await client.getMe();
  assert.equal(me.id, 987654321);
  assert.equal(me.siteId, "MLA");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${ML_BASE_URL}/users/me`);
  assert.equal(calls[0].headers.Authorization, "Bearer test-token");
});

test("mercadolibre: listSellerItems + getItem normalize price to integer minor units", async () => {
  const { fetchImpl, calls } = mockFetch({
    "GET /users/987654321/items/search": { body: { paging: { total: 1 }, results: ["MLA123456789"] } },
    "GET /items/MLA123456789": { body: TEST_ITEM },
  });
  const client = createMercadoLibreClient({ accessToken: "test-token", fetchImpl });
  const list = await client.listSellerItems(987654321);
  assert.deepEqual(list, { sellerId: 987654321, total: 1, itemIds: ["MLA123456789"] });
  assert.match(calls[0].url, /\/users\/987654321\/items\/search\?offset=0&limit=50/);

  const item = await client.getItem("MLA123456789");
  assert.equal(item.id, "MLA123456789");
  assert.equal(item.priceMinor, 123456, "1234.56 ARS -> 123456 minor, integer math only");
  assert.equal(item.currencyId, "ARS");
  assert.equal(item.availableQuantity, 21);
  assert.equal(item.status, "active");
});

test("mercadolibre: getItem with no price returns priceMinor null, never 0", async () => {
  const { fetchImpl } = mockFetch({
    "GET /items/MLA999": { body: { ...TEST_ITEM, id: "MLA999", price: null } },
  });
  const client = createMercadoLibreClient({ accessToken: "test-token", fetchImpl });
  const item = await client.getItem("MLA999");
  assert.equal(item.priceMinor, null);
});

test("mercadolibre: searchItems hits the site search with the query", async () => {
  const { fetchImpl, calls } = mockFetch({
    "GET /sites/MLA/search": { body: { paging: { total: 2 }, results: [TEST_ITEM, { ...TEST_ITEM, id: "MLA222", price: 99.9 }] } },
  });
  const client = createMercadoLibreClient({ accessToken: "test-token", siteId: "MLA", fetchImpl });
  const found = await client.searchItems({ q: "[TEST] mug" });
  assert.equal(found.total, 2);
  assert.equal(found.items.length, 2);
  assert.equal(found.items[1].priceMinor, 9990);
  assert.match(calls[0].url, /\/sites\/MLA\/search\?q=%5BTEST%5D%20mug/);
  await assert.rejects(client.searchItems({}), (err) => err.code === "mercadolibre_invalid_request");
});

test("mercadolibre: getOrder + searchOrders normalize totals; getShipment reads status", async () => {
  const orderBody = {
    id: 12345678901,
    status: "paid",
    date_created: "2026-11-10T10:00:00.000Z",
    total_amount: 2469.12,
    currency_id: "ARS",
    buyer: { id: 111 },
    seller: { id: 987654321 },
    shipping: { id: 555 },
    order_items: [{ item: { id: "MLA123456789" } }],
  };
  const { fetchImpl, calls } = mockFetch({
    "GET /orders/12345678901": { body: orderBody },
    "GET /orders/search": { body: { paging: { total: 1 }, results: [orderBody] } },
    "GET /shipments/555": { body: { id: 555, status: "ready_to_ship", substatus: null, order_id: 12345678901, logistic_type: "fulfillment", tracking_number: null } },
  });
  const client = createMercadoLibreClient({ accessToken: "test-token", fetchImpl });
  const order = await client.getOrder(12345678901);
  assert.equal(order.totalAmountMinor, 246912);
  assert.equal(order.shipmentId, 555);
  assert.deepEqual(order.itemIds, ["MLA123456789"]);
  const orders = await client.searchOrders(987654321);
  assert.equal(orders.total, 1);
  assert.equal(orders.orders[0].status, "paid");
  assert.match(calls[1].url, /\/orders\/search\?seller=987654321/);
  const shipment = await client.getShipment(555);
  assert.equal(shipment.status, "ready_to_ship");
  assert.equal(shipment.trackingNumber, null, "unknown tracking stays null, never invented");
});

test("mercadolibre: updateItem sends price as decimal + stock via PUT", async () => {
  const { fetchImpl, calls } = mockFetch({
    "PUT /items/MLA123456789": { body: { ...TEST_ITEM, price: 1500, available_quantity: 15 } },
  });
  const client = createMercadoLibreClient({ accessToken: "test-token", fetchImpl });
  const updated = await client.updateItem("MLA123456789", { priceMinor: 150000, availableQuantity: 15 });
  assert.equal(updated.priceMinor, 150000);
  assert.equal(updated.availableQuantity, 15);
  assert.equal(calls[0].method, "PUT");
  const sent = JSON.parse(calls[0].body);
  assert.equal(sent.price, 1500);
  assert.equal(sent.available_quantity, 15);
  await assert.rejects(
    client.updateItem("MLA123456789", {}),
    (err) => err.code === "mercadolibre_invalid_request",
  );
  await assert.rejects(
    client.updateItem("MLA123456789", { availableQuantity: -1 }),
    (err) => err.code === "mercadolibre_invalid_amount",
  );
});

test("mercadolibre: 429 maps to rate_limited; 403 maps to auth error naming the app-validation gate", async () => {
  const limited = mockFetch({ "GET /items/MLA1": { status: 429, body: { message: "too_many_requests" } } });
  const clientA = createMercadoLibreClient({ accessToken: "test-token", fetchImpl: limited.fetchImpl });
  await assert.rejects(clientA.getItem("MLA1"), (err) => err.code === "mercadolibre_rate_limited");

  const denied = mockFetch({ "GET /items/MLA1": { status: 403, body: { message: "access_denied" } } });
  const clientB = createMercadoLibreClient({ accessToken: "test-token", fetchImpl: denied.fetchImpl });
  await assert.rejects(clientB.getItem("MLA1"), (err) => err.code === "mercadolibre_auth_error" && /validat/.test(err.message));
});

test("mercadolibre: unbuilt surfaces refuse with named errors, never fake data", async () => {
  const client = createMercadoLibreClient({ accessToken: "test-token", fetchImpl: async () => { throw new Error("must not be called"); } });
  await assert.rejects(client.getAdsCampaigns(), (err) => err.code === "mercadolibre_ads_unsupported");
  await assert.rejects(client.getSettlement(), (err) => err.code === "mercadolibre_settlement_unsupported");
  await assert.rejects(client.getReturns(), (err) => err.code === "mercadolibre_returns_unsupported");
  await assert.rejects(client.createItem(), (err) => err.code === "mercadolibre_create_item_unsupported");
});
