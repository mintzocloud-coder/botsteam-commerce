// Real-HTTP tests for the Wave 0074 public tracking page: GET /track
// (tracking number + order number, indistinguishable not-found) and
// GET /orders/:id/track (cart-token gated, NDR notice rides along).
//
//   TEST_DATABASE_URL=<redacted>
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { recordTrackingId, recordTrackingEvent } from "../../../packages/commerce-core/src/shipments.mjs";

let ctx;
let storefront;
let port;
const HOST = "shipments-track.example.test";
const CART_KEY = "track-page-cart-key";
let orgId;
let orderAId;
let orderANumber;
let orderBId;
let orderBNumber;

function request({ path, extraCookie }) {
  const headers = { host: HOST };
  if (extraCookie) headers.cookie = extraCookie;
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function seedOrder(c, orderNumber, trackingNumber, events) {
  const cartId = randomUUID();
  await c.query(
    "INSERT INTO carts (id, store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, 'USD', now() + interval '1 day')",
    [cartId, seedStoreId, createHash("sha256").update(`${CART_KEY}-${orderNumber}`).digest("hex")],
  );
  const checkoutId = randomUUID();
  await c.query(
    "INSERT INTO checkout_sessions (id, cart_id, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 hour')",
    [checkoutId, cartId],
  );
  const { rows: [customer] } = await c.query(
    "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
    [orgId, `track-${orderNumber}@example.test`, "Track Buyer"],
  );
  const { rows: [order] } = await c.query(
    "INSERT INTO merchant_orders (id, store_id, checkout_id, order_number, currency, customer_id) VALUES ($1, $2, $3, $4, 'USD', $5) RETURNING id",
    [randomUUID(), seedStoreId, checkoutId, orderNumber, customer.id],
  );
  const { rows: [purchase] } = await c.query(
    "INSERT INTO supplier_purchases (order_id, supplier_id, cost_minor, currency) VALUES ($1, $2, 500, 'USD') RETURNING id",
    [order.id, seedSupplierId],
  );
  const { rows: [f] } = await c.query(
    "INSERT INTO fulfillments (order_id, supplier_purchase_id, status) VALUES ($1, $2, 'pending') RETURNING id",
    [order.id, purchase.id],
  );
  await recordTrackingId(c, orgId, { fulfillmentId: f.id, trackingNumber, carrier: "test" });
  for (const [i, event] of events.entries()) {
    await recordTrackingEvent(c, orgId, {
      fulfillmentId: f.id,
      eventType: event.eventType,
      location: event.location,
      carrierEventId: `track-page-evt-${orderNumber}-${i}`,
      source: "manual",
      ndrReason: event.ndrReason ?? null,
    });
  }
  return order.id;
}

let seedStoreId;
let seedSupplierId;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "wave-0074-track", "Wave 0074 Track"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'wave-0074-track-brand', 'Wave 0074 Track Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "wave-0074-track-store", "Wave 0074 Track Store"],
    );
    seedStoreId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [supplier] } = await c.query(
      "INSERT INTO suppliers (org_id, name, adapter, status) VALUES ($1, $2, 'test', 'active') RETURNING id",
      [orgId, "Track Supplier"],
    );
    seedSupplierId = supplier.id;
    const { rows: [seqA] } = await c.query("SELECT nextval('order_number_seq') AS n");
    orderANumber = `ORD-${String(seqA.n).padStart(6, "0")}`;
    const { rows: [seqB] } = await c.query("SELECT nextval('order_number_seq') AS n");
    orderBNumber = `ORD-${String(seqB.n).padStart(6, "0")}`;
    // Order A: picked up, in transit, then an exception that opens
    // an NDR case (customer unavailable) — the timeline + notice.
    orderAId = await seedOrder(c, orderANumber, "TRACK-PAGE-A", [
      { eventType: "picked_up", location: "Rajkot" },
      { eventType: "in_transit", location: "Mumbai" },
      { eventType: "exception", location: "Surat", ndrReason: "customer_unavailable" },
    ]);
    // Order B: one in-transit event at a different location — the
    // cross-order leak check needs a distinguishable event.
    orderBId = await seedOrder(c, orderBNumber, "TRACK-PAGE-B", [
      { eventType: "in_transit", location: "Ahmedabad" },
    ]);
  });
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("public track: the lookup form renders; both params are required", { skip: !hasDb && skipReason }, async () => {
  const form = await request({ path: "/track" });
  assert.equal(form.status, 200);
  assert.ok(form.body.includes('name="tracking_id"'), "the form asks for a tracking number");
  assert.ok(form.body.includes('name="order_ref"'), "the form asks for an order number");
  const missingRef = await request({ path: "/track?tracking_id=TRACK-PAGE-A" });
  assert.equal(missingRef.status, 200);
  assert.ok(missingRef.body.includes("Enter a tracking number and an order number"), "missing order ref explains itself");
  const missingId = await request({ path: `/track?order_ref=${orderANumber}` });
  assert.ok(missingId.body.includes("Enter a tracking number and an order number"), "missing tracking id explains itself");
  assert.ok(!missingId.body.includes("Rajkot"), "a missing-param answer leaks no timeline");
});

test("public track: wrong tracking id and wrong order ref give the same not-found answer", { skip: !hasDb && skipReason }, async () => {
  const wrongId = await request({ path: `/track?tracking_id=TRACK-NOPE&order_ref=${orderANumber}` });
  const wrongRef = await request({ path: `/track?tracking_id=TRACK-PAGE-A&order_ref=${orderBNumber}` });
  assert.equal(wrongId.status, 200);
  assert.equal(wrongRef.status, 200);
  assert.ok(wrongId.body.includes("No shipment matches that tracking number and order number."), "wrong id: not found");
  assert.ok(wrongRef.body.includes("No shipment matches that tracking number and order number."), "wrong ref: same not found");
  assert.equal(wrongId.body, wrongRef.body, "the two not-found pages are byte-identical — no enumeration oracle");
  assert.ok(!wrongId.body.includes("Rajkot") && !wrongRef.body.includes("Rajkot"), "neither leaks the real timeline");
  assert.ok(!wrongId.body.includes("TRACK-PAGE-A") && !wrongRef.body.includes("TRACK-PAGE-A"), "neither leaks the real tracking number");
});

test("public track: the correct pair renders real events only, plus the NDR notice", { skip: !hasDb && skipReason }, async () => {
  const page = await request({ path: `/track?tracking_id=TRACK-PAGE-A&order_ref=${orderANumber}` });
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("TRACK-PAGE-A"), "the shipment shows");
  assert.ok(page.body.includes("Picked up"), "picked-up event renders in plain words");
  assert.ok(page.body.includes("Rajkot"), "picked-up location renders");
  assert.ok(page.body.includes("In transit"), "in-transit event renders");
  assert.ok(page.body.includes("Mumbai"), "in-transit location renders");
  assert.ok(page.body.includes("Delivery issue"), "the exception event renders in plain words");
  assert.ok(page.body.includes("Delivery issue: Customer unavailable"), "the open NDR case is flagged in plain words");
  assert.ok(!page.body.includes("Ahmedabad"), "order B's event does not leak into order A's page");
  assert.ok(!page.body.includes("TRACK-PAGE-B"), "order B's tracking number does not leak");
});

test("public track: order B's pair renders only order B — no cross-order leak", { skip: !hasDb && skipReason }, async () => {
  const page = await request({ path: `/track?tracking_id=TRACK-PAGE-B&order_ref=${orderBNumber}` });
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("Ahmedabad"), "order B's own event renders");
  assert.ok(!page.body.includes("Rajkot"), "order A's events do not leak");
  assert.ok(!page.body.includes("Delivery issue"), "order B has no open case, so no NDR notice");
});

test("public track: /orders/:id/track is cart-token gated and carries the NDR notice", { skip: !hasDb && skipReason }, async () => {
  const stranger = await request({ path: `/orders/${orderAId}/track` });
  assert.equal(stranger.status, 404, "no cart token: not found");
  const wrongCart = await request({ path: `/orders/${orderAId}/track`, extraCookie: "cart_token=<redacted>" });
  assert.equal(wrongCart.status, 404, "a stranger's cart key: not found");
  const placing = await request({ path: `/orders/${orderAId}/track`, extraCookie: `cart_token=${CART_KEY}-${orderANumber}` });
  assert.equal(placing.status, 200, "the placing cart sees the timeline");
  assert.ok(placing.body.includes("Rajkot"), "the gated page renders the real events");
  assert.ok(placing.body.includes("Delivery issue: Customer unavailable"), "the gated page carries the NDR notice");
  const otherOrder = await request({ path: `/orders/${orderBId}/track`, extraCookie: `cart_token=${CART_KEY}-${orderANumber}` });
  assert.equal(otherOrder.status, 404, "the same cart token does not open a different order");
});
