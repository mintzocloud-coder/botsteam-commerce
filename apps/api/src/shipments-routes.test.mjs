// @botsteam-commerce/api — Shipment tracking + NDR API routes (Wave 0074, Builder B).
//
// Real-HTTP + real-Postgres, same harness as whatsapp-api.test.mjs.
//   TEST_DATABASE_URL=<redacted>
//
// The engine (shipments.mjs / ndr.mjs) and migration 0074 have
// landed (Builder A), so these tests run against the real thing —
// no readiness gating, no invented schema.
//
// PUBLIC-TRACK NOTE (RLS): fulfillments / merchant_orders carry
// FORCED RLS keyed on app.org_id. An unauthenticated lookup
// resolves the org through the SECURITY DEFINER function
// resolve_fulfillment_by_tracking (migration 0074), which
// returns only (fulfillment_id, org_id); the full row is then
// re-read scoped by that org. A wrong pair is indistinguishable
// from an unknown tracking number (identical 404 either way).
// The storefront GET /track (shipments-track.test.mjs) is the
// other public surface (the store comes from the Host header).
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash, createHmac } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { createApiServer } from "./server.mjs";
import { sha256Hex } from "./auth.mjs";
import { registerShipmentCarrier, transitionShipmentCarrier } from "../../../packages/commerce-core/src/shipments.mjs";

let ctx;
let api;
let base;
let orgA;
let orgB;
let storeA;
let customerA;
let ownerTokenA;
let ownerTokenB;
let orderA;
let orderNumberA;
let fulfillmentA;
let fulfillmentHook;
let orderHook;
let orderNumberHook;

const WEBHOOK_CODE = "testhook";
const WEBHOOK_SECRET = "testhook-secret-123";
process.env.SHIPMENT_CARRIER_TESTHOOK_WEBHOOK_SECRET = WEBHOOK_SECRET;

async function rawToken() {
  return randomBytes(32).toString("hex");
}

async function call(method, path, token, body, extraHeaders = {}) {
  const headers = { "content-type": "application/json", ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const res = await fetch(`${base}${path}`, { method, headers, body: payload });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json, rawBody: payload };
}

function signWebhook(rawBody) {
  return createHmac("sha256", WEBHOOK_SECRET).update(rawBody).digest("hex");
}

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

async function seedOrg(orgId, slug) {
  return asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgId, `${slug}-buyer@example.test`, `${slug} Buyer`],
    );
    return { store, customer };
  });
}

async function seedOrder(orgId, storeId, customerId) {
  return asOrg(ctx.app, orgId, async (c) => {
    const cartId = randomUUID();
    await c.query(
      "INSERT INTO carts (id, store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, 'USD', now() + interval '1 day')",
      [cartId, storeId, tokenHash(`ship-cart-${cartId}`)],
    );
    const checkoutId = randomUUID();
    await c.query(
      "INSERT INTO checkout_sessions (id, cart_id, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 hour')",
      [checkoutId, cartId],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (id, store_id, checkout_id, order_number, currency, customer_id) VALUES ($1, $2, $3, $4, 'USD', $5) RETURNING id, order_number",
      [randomUUID(), storeId, checkoutId, `ORD-${String(seq.n).padStart(6, "0")}`, customerId],
    );
    return order;
  });
}

async function seedFulfillment(orgId, orderId) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [supplier] } = await c.query(
      "INSERT INTO suppliers (org_id, name, adapter, status) VALUES ($1, $2, 'test', 'active') RETURNING id",
      [orgId, `Ship Supplier ${randomUUID().slice(0, 8)}`],
    );
    const { rows: [purchase] } = await c.query(
      "INSERT INTO supplier_purchases (order_id, supplier_id, cost_minor, currency) VALUES ($1, $2, 500, 'USD') RETURNING id",
      [orderId, supplier.id],
    );
    const { rows: [fulfillment] } = await c.query(
      "INSERT INTO fulfillments (order_id, supplier_purchase_id, status) VALUES ($1, $2, 'pending') RETURNING *",
      [orderId, purchase.id],
    );
    return fulfillment;
  });
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  api = createApiServer(ctx.app);
  const address = await api.listen(0);
  base = `http://127.0.0.1:${address.port}`;

  orgA = randomUUID();
  const seedA = await seedOrg(orgA, "ship-api-a");
  storeA = seedA.store.id;
  customerA = seedA.customer.id;
  ownerTokenA = await rawToken();
  await asOrg(ctx.app, orgA, async (c) => {
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgA, randomUUID()],
    );
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgA, member.id, sha256Hex(ownerTokenA)],
    );
  });
  orderA = await seedOrder(orgA, storeA, customerA);
  orderNumberA = orderA.order_number;
  fulfillmentA = await seedFulfillment(orgA, orderA.id);
  orderHook = await seedOrder(orgA, storeA, customerA);
  orderNumberHook = orderHook.order_number;
  fulfillmentHook = await seedFulfillment(orgA, orderHook.id);

  orgB = randomUUID();
  await seedOrg(orgB, "ship-api-b");
  ownerTokenB = await rawToken();
  await asOrg(ctx.app, orgB, async (c) => {
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgB, randomUUID()],
    );
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgB, member.id, sha256Hex(ownerTokenB)],
    );
  });
});

test.after(async () => {
  if (api) await api.close();
  if (ctx) await teardownTestDb(ctx);
});

async function notificationTemplates(orgId) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT template, channel, recipient FROM notifications WHERE org_id = $1 ORDER BY created_at ASC", [orgId]);
    return rows;
  });
}

async function eventCount(fulfillmentId) {
  return asOrg(ctx.app, orgA, async (c) => {
    const { rows: [{ n }] } = await c.query("SELECT COUNT(*)::int AS n FROM tracking_events WHERE fulfillment_id = $1", [fulfillmentId]);
    return n;
  });
}

test("shipments API: owner records a tracking number; tracking_id_shared is queued (email, never claimed sent)", { skip: !hasDb && skipReason }, async () => {
  const res = await call("POST", `/v1/shipments/${fulfillmentA.id}/tracking`, ownerTokenA, { trackingNumber: "TRACK-1", carrier: "test" });
  assert.equal(res.status, 200, `record tracking: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.fulfillment.tracking_number, "TRACK-1");
  assert.equal(res.body.fulfillment.carrier, "test");
  assert.equal(res.body.fulfillment.status, "packed");
  assert.equal(res.body.notified, true, "the first message is queued");
  assert.equal(res.body.channel, "email", "no opted-in phone, so email fallback");
  assert.equal(res.body.template, "tracking_id_shared");
  const queued = await notificationTemplates(orgA);
  assert.ok(queued.some((n) => n.template === "tracking_id_shared" && n.channel === "email"), "tracking_id_shared queued in notifications");
});

test("shipments API: unknown carrier is a 400, unknown fulfilment and wrong org are 404s", { skip: !hasDb && skipReason }, async () => {
  const unknown = await call("POST", `/v1/shipments/${fulfillmentA.id}/tracking`, ownerTokenA, { trackingNumber: "TRACK-X", carrier: "no-such-carrier" });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error.code, "shipment_unknown_carrier");
  const missing = await call("POST", `/v1/shipments/${randomUUID()}/tracking`, ownerTokenA, { trackingNumber: "TRACK-X", carrier: "test" });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "shipment_fulfillment_not_found");
  const wrongOrg = await call("POST", `/v1/shipments/${fulfillmentA.id}/tracking`, ownerTokenB, { trackingNumber: "TRACK-X", carrier: "test" });
  assert.equal(wrongOrg.status, 404, "another org's fulfilment reads as not found");
  const noAuth = await call("POST", `/v1/shipments/${fulfillmentA.id}/tracking`, null, { trackingNumber: "TRACK-X", carrier: "test" });
  assert.equal(noAuth.status, 401, "owner routes need auth");
});

test("shipments API: event round trip + duplicate carrier_event_id deduped", { skip: !hasDb && skipReason }, async () => {
  const first = await call("POST", `/v1/shipments/${fulfillmentA.id}/events`, ownerTokenA, {
    eventType: "picked_up", location: "Surat", carrierEventId: "evt-1", source: "manual",
  });
  assert.equal(first.status, 200, `record event: ${JSON.stringify(first.body)}`);
  assert.equal(first.body.deduped, false);
  assert.equal(first.body.event.event_type, "picked_up");
  assert.equal(first.body.event.event_label, "Picked up by the carrier");
  assert.equal(first.body.fulfillment.status, "shipped");
  assert.equal(await eventCount(fulfillmentA.id), 1);
  const repeat = await call("POST", `/v1/shipments/${fulfillmentA.id}/events`, ownerTokenA, {
    eventType: "picked_up", location: "Surat", carrierEventId: "evt-1", source: "manual",
  });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.deduped, true, "the repeat is deduped, not a second event");
  assert.equal(repeat.body.notified, false);
  assert.equal(await eventCount(fulfillmentA.id), 1, "still one event row");
  const badEvent = await call("POST", `/v1/shipments/${fulfillmentA.id}/events`, ownerTokenA, { eventType: "teleported", source: "manual" });
  assert.equal(badEvent.status, 400);
  assert.equal(badEvent.body.error.code, "shipment_event_unknown");
});

test("shipments API: exception + ndrReason opens an NDR case; GET shipment shows it", { skip: !hasDb && skipReason }, async () => {
  const res = await call("POST", `/v1/shipments/${fulfillmentA.id}/events`, ownerTokenA, {
    eventType: "exception", location: "Mumbai", carrierEventId: "evt-2", source: "manual", ndrReason: "customer_unavailable",
  });
  assert.equal(res.status, 200, `exception event: ${JSON.stringify(res.body)}`);
  assert.ok(res.body.ndr_case, "an NDR case opened");
  assert.equal(res.body.ndr_case.reason, "customer_unavailable");
  assert.equal(res.body.ndr_case.reason_label, "Customer unavailable");
  assert.equal(res.body.ndr_case.status, "ndr_raised");
  const got = await call("GET", `/v1/shipments/${fulfillmentA.id}`, ownerTokenA);
  assert.equal(got.status, 200);
  assert.equal(got.body.fulfillment.tracking_number, "TRACK-1");
  assert.equal(got.body.events.length, 2, "picked_up + exception");
  assert.equal(got.body.ndr_case.reason, "customer_unavailable");
  const badReason = await call("POST", `/v1/shipments/${fulfillmentA.id}/events`, ownerTokenA, {
    eventType: "exception", carrierEventId: "evt-3", source: "manual", ndrReason: "not-a-reason",
  });
  assert.equal(badReason.status, 400);
  assert.equal(badReason.body.error.code, "ndr_reason_unknown");
  assert.equal(await eventCount(fulfillmentA.id), 2, "the bad reason burned no event row");
});

test("shipments API: list with status + carrier filters", { skip: !hasDb && skipReason }, async () => {
  const all = await call("GET", "/v1/shipments", ownerTokenA);
  assert.equal(all.status, 200);
  assert.ok(all.body.shipments.length >= 2, "both seeded shipments list");
  const shipped = await call("GET", "/v1/shipments?status=shipped", ownerTokenA);
  assert.ok(shipped.body.shipments.some((s) => s.id === fulfillmentA.id), "shipped filter finds the shipped fulfilment");
  assert.ok(shipped.body.shipments.every((s) => s.status === "shipped"), "filter is honoured");
  const delivered = await call("GET", "/v1/shipments?status=delivered", ownerTokenA);
  assert.equal(delivered.body.shipments.length, 0, "nothing delivered yet");
  const byCarrier = await call("GET", "/v1/shipments?carrier=test", ownerTokenA);
  assert.ok(byCarrier.body.shipments.some((s) => s.id === fulfillmentA.id), "carrier filter finds the test shipment");
  const otherOrg = await call("GET", "/v1/shipments", ownerTokenB);
  assert.equal(otherOrg.body.shipments.length, 0, "org B sees none of org A's shipments");
});

test("shipments API: webhook without a configured carrier is refused (400)", { skip: !hasDb && skipReason }, async () => {
  // fulfillmentA rides carrier 'test', which has no webhook row at all.
  const res = await call("POST", `/v1/shipments/${fulfillmentA.id}/events`, ownerTokenA, {
    eventType: "in_transit", carrierEventId: "hook-1", source: "webhook",
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "shipment_carrier_not_configured");
});

test("shipments API: webhook with a bad or missing signature is refused (401); a good signature is accepted + deduped", { skip: !hasDb && skipReason }, async () => {
  // Register the webhook carrier and move it to 'configured'.
  const carrier = await asOrg(ctx.app, orgA, async (c) => {
    const registered = await registerShipmentCarrier(c, orgA, {
      code: WEBHOOK_CODE, name: "Test Hook Carrier", kind: "webhook",
      config: { signature_secret_ref: "vault://shipment-carrier/testhook/webhook-secret", signature_scheme: "hmac-sha256" },
    });
    return transitionShipmentCarrier(c, orgA, registered.id, "configured");
  });
  assert.equal(carrier.status, "configured");
  await call("POST", `/v1/shipments/${fulfillmentHook.id}/tracking`, ownerTokenA, { trackingNumber: "TRACK-HOOK", carrier: WEBHOOK_CODE });

  const body = { eventType: "in_transit", location: "Delhi", carrierEventId: "hook-2", source: "webhook" };
  const raw = JSON.stringify(body);
  const noSig = await call("POST", `/v1/shipments/${fulfillmentHook.id}/events`, ownerTokenA, body);
  assert.equal(noSig.status, 401, "no signature: refused");
  assert.equal(noSig.body.error.code, "shipment_webhook_signature_invalid");
  const badSig = await call("POST", `/v1/shipments/${fulfillmentHook.id}/events`, ownerTokenA, body, { "x-carrier-signature": "deadbeef" });
  assert.equal(badSig.status, 401, "bad signature: refused");
  assert.equal(badSig.body.error.code, "shipment_webhook_signature_invalid");
  assert.equal(await eventCount(fulfillmentHook.id), 0, "refused webhooks record nothing");

  const good = await call("POST", `/v1/shipments/${fulfillmentHook.id}/events`, ownerTokenA, body, { "x-carrier-signature": signWebhook(raw) });
  assert.equal(good.status, 200, `good signature: ${JSON.stringify(good.body)}`);
  assert.equal(good.body.deduped, false);
  assert.equal(good.body.event.event_type, "in_transit");
  assert.equal(good.body.event.source, "webhook");
  assert.equal(await eventCount(fulfillmentHook.id), 1);
  const replay = await call("POST", `/v1/shipments/${fulfillmentHook.id}/events`, ownerTokenA, body, { "x-carrier-signature": signWebhook(raw) });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.deduped, true, "the replayed delivery is deduped");
  assert.equal(await eventCount(fulfillmentHook.id), 1);
});

test("shipments API: webhook carrier with no secret ref is refused (401, never unsigned)", { skip: !hasDb && skipReason }, async () => {
  const carrier = await asOrg(ctx.app, orgA, async (c) => {
    const registered = await registerShipmentCarrier(c, orgA, {
      code: "nosecret", name: "No Secret Carrier", kind: "webhook", config: {},
    });
    return transitionShipmentCarrier(c, orgA, registered.id, "configured");
  });
  assert.equal(carrier.status, "configured");
  const order = await seedOrder(orgA, storeA, customerA);
  const fulfillment = await seedFulfillment(orgA, order.id);
  await call("POST", `/v1/shipments/${fulfillment.id}/tracking`, ownerTokenA, { trackingNumber: "TRACK-NOSECRET", carrier: "nosecret" });
  const res = await call("POST", `/v1/shipments/${fulfillment.id}/events`, ownerTokenA, {
    eventType: "picked_up", carrierEventId: "hook-3", source: "webhook",
  }, { "x-carrier-signature": "anything" });
  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, "shipment_webhook_signature_invalid");
});

test("shipments API: public track requires both params", { skip: !hasDb && skipReason }, async () => {
  const none = await call("GET", "/v1/track", null);
  assert.equal(none.status, 400);
  const oneParam = await call("GET", "/v1/track?tracking_id=TRACK-1", null);
  assert.equal(oneParam.status, 400);
  const otherParam = await call("GET", `/v1/track?order_ref=${orderNumberA}`, null);
  assert.equal(otherParam.status, 400);
});

test("shipments API: public track — wrong order ref gives the same 404 as an unknown tracking id", { skip: !hasDb && skipReason }, async () => {
  const wrongRef = await call("GET", `/v1/track?tracking_id=TRACK-1&order_ref=ORD-999999`, null);
  assert.equal(wrongRef.status, 404);
  const unknownId = await call("GET", `/v1/track?tracking_id=TRACK-NOPE&order_ref=${orderNumberA}`, null);
  assert.equal(unknownId.status, 404);
  assert.deepEqual(wrongRef.body, unknownId.body, "identical 404 bodies — never an enumeration oracle");
  assert.equal(wrongRef.body.error.code, "not_found");
  assert.equal(wrongRef.body.error.message, "not found");
});

test("shipments API: public track — unauthenticated correct pair returns the timeline (resolver)", { skip: !hasDb && skipReason }, async () => {
  // The SECURITY DEFINER resolver (migration 0074) maps the bare
  // pair to (fulfillment_id, org_id); the timeline reads scoped
  // by that org — no session needed, no data leaked to a wrong pair.
  const res = await call("GET", `/v1/track?tracking_id=TRACK-1&order_ref=${orderNumberA}`, null);
  assert.equal(res.status, 200, `public track unauthenticated: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.tracking_number, "TRACK-1");
  assert.equal(res.body.order_number, orderNumberA);
  assert.equal(res.body.status, "shipped");
  assert.equal(res.body.events.length, 2, "only the real events, in order");
  assert.equal(res.body.events[0].event_type, "picked_up");
  assert.ok(res.body.ndr_notice, "the open NDR case is disclosed");
});

test("shipments API: public track — correct pair with a session returns the timeline + NDR notice", { skip: !hasDb && skipReason }, async () => {
  const res = await call("GET", `/v1/track?tracking_id=TRACK-1&order_ref=${orderNumberA}`, ownerTokenA);
  assert.equal(res.status, 200, `public track: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.tracking_number, "TRACK-1");
  assert.equal(res.body.order_number, orderNumberA);
  assert.equal(res.body.status, "shipped");
  assert.equal(res.body.status_label, "shipped");
  assert.equal(res.body.events.length, 2, "only the real events, in order");
  assert.equal(res.body.events[0].event_type, "picked_up");
  assert.equal(res.body.events[0].event_label, "Picked up by the carrier");
  assert.equal(res.body.events[1].event_type, "exception");
  assert.ok(res.body.ndr_notice, "the open NDR case is disclosed");
  assert.equal(res.body.ndr_notice.reason, "customer_unavailable");
  assert.equal(res.body.ndr_notice.reason_label, "Customer unavailable");
  assert.equal(res.body.ndr_notice.status, "ndr_raised");
  assert.match(res.body.ndr_notice.what_to_do, /contact support/, "the notice says what to do");
});

test("shipments API: NDR contact then resolve moves the case; RTO cancels the fulfilment", { skip: !hasDb && skipReason }, async () => {
  const contact = await call("POST", `/v1/shipments/${fulfillmentA.id}/ndr`, ownerTokenA, { action: "contact" });
  assert.equal(contact.status, 200, `NDR contact: ${JSON.stringify(contact.body)}`);
  assert.equal(contact.body.action, "contact");
  assert.equal(contact.body.attempt.attempt_no, 1);
  assert.equal(contact.body.ndr_case.status, "customer_contacted");
  const resolved = await call("POST", `/v1/shipments/${fulfillmentA.id}/ndr`, ownerTokenA, { action: "rescheduled" });
  assert.equal(resolved.status, 200, `NDR resolve: ${JSON.stringify(resolved.body)}`);
  assert.equal(resolved.body.ndr_case.status, "rescheduled");
  const rto = await call("POST", `/v1/shipments/${fulfillmentA.id}/ndr`, ownerTokenA, { action: "returned_to_origin" });
  assert.equal(rto.status, 200, `NDR RTO: ${JSON.stringify(rto.body)}`);
  assert.equal(rto.body.ndr_case.status, "returned_to_origin");
  assert.equal(rto.body.fulfillment_moved, true, "the shipped fulfilment is cancelled on RTO");
  assert.equal(rto.body.fulfillment.status, "cancelled");
  const gone = await call("POST", `/v1/shipments/${fulfillmentA.id}/ndr`, ownerTokenA, { action: "contact" });
  assert.equal(gone.status, 404, "a terminal case is no longer open");
  assert.equal(gone.body.error.code, "ndr_case_not_found");
});

test("shipments API: NDR action with no open case 404s; unknown action 400s", { skip: !hasDb && skipReason }, async () => {
  const order = await seedOrder(orgA, storeA, customerA);
  const fulfillment = await seedFulfillment(orgA, order.id);
  const missing = await call("POST", `/v1/shipments/${fulfillment.id}/ndr`, ownerTokenA, { action: "contact" });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "ndr_case_not_found");
  const bad = await call("POST", `/v1/shipments/${fulfillment.id}/ndr`, ownerTokenA, { action: "explode" });
  assert.equal(bad.status, 400);
});
