// @botsteam-commerce/commerce-core — Shipment Tracking tests
// (Wave 0074). Real-Postgres tests. SKIP loudly when no
// database is configured.
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_track npm test -- packages/commerce-core/src/shipments.test.mjs
// Test files run serially because every file resets the same disposable database.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { walkMachine } from "./ai-manager.mjs";
import { recordOptIn } from "./whatsapp.mjs";
import {
  TRACKING_EVENT_TYPES,
  TRACKING_EVENT_TEMPLATES,
  recordTrackingId,
  recordTrackingEvent,
  notifyCustomerForEvent,
  resolveCustomerContact,
  pollTestCarrier,
  runTrackingPoll,
  registerShipmentCarrier,
  transitionShipmentCarrier,
} from "./shipments.mjs";

const TABLES = ["shipment_carriers", "shipment_ndr_cases", "ndr_attempts", "ndr_reasons", "shipment_tracking_refs"];
const EXPECTED_COLUMNS = {
  shipment_carriers: ["id", "org_id", "code", "name", "kind", "status", "config", "created_at", "updated_at"],
  shipment_ndr_cases: ["id", "org_id", "fulfillment_id", "order_id", "store_id", "customer_id", "reason", "status", "attempt_count", "max_attempts", "last_carrier_reason", "customer_phone", "customer_email", "resolution", "sla_due_at", "escalated_at", "resolved_at", "created_at", "updated_at"],
  ndr_attempts: ["id", "org_id", "case_id", "attempt_no", "direction", "channel", "template", "status", "carrier_reason", "note", "created_at"],
  ndr_reasons: ["id", "org_id", "reason", "label", "active", "created_at", "updated_at"],
  shipment_tracking_refs: ["id", "org_id", "store_id", "fulfillment_id", "tracking_number", "order_number", "created_at"],
};

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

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

async function seedFulfillment(orgId, orderId, { carrier = null, trackingNumber = null } = {}) {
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
      "INSERT INTO fulfillments (order_id, supplier_purchase_id, status, carrier, tracking_number) VALUES ($1, $2, 'pending', $3, $4) RETURNING *",
      [orderId, purchase.id, carrier, trackingNumber],
    );
    return fulfillment;
  });
}

async function fulfillmentStatus(orgId, fulfillmentId) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status, shipped_at, delivered_at FROM fulfillments WHERE id = $1", [fulfillmentId]);
    return row;
  });
}

async function waTemplates(orgId) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT template FROM wa_messages WHERE org_id = $1 ORDER BY created_at ASC", [orgId]);
    return rows.map((r) => r.template);
  });
}

async function notificationTemplates(orgId) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT template, channel, recipient FROM notifications WHERE org_id = $1 ORDER BY created_at ASC", [orgId]);
    return rows;
  });
}

test("shipments: migration 0074 creates all 5 tables with the expected columns, RLS (refs deliberately unforced), state total 841", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 5, "all 5 wave-0074 tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
  const rls = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rls.rows.length, 5);
  for (const row of rls.rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    if (row.relname === "shipment_tracking_refs") {
      // Deliberately NOT forced (payment_intent_refs precedent, 0020):
      // the SECURITY DEFINER resolver reads the refs as the table
      // owner, which bypasses non-forced RLS. Every other role still
      // hits the org_isolation policy.
      assert.equal(row.relforcerowsecurity, false, "shipment_tracking_refs RLS deliberately not forced");
    } else {
      assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
    }
  }
  const policies = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TABLES],
  );
  assert.equal(policies.rows.length, 5, "org_isolation policy on every table");
  // tracking_events gained the intake columns.
  const { rows: eventCols } = await ctx.app.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'tracking_events' AND column_name IN ('carrier_event_id', 'source', 'payload_hash')",
  );
  assert.equal(eventCols.length, 3, "tracking_events has carrier_event_id, source, payload_hash");
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "771 (through 0072) + 35 (0073 fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases) + 16 (0075 telegram)");
  const byEntity = await ctx.app.query(
    "SELECT entity, COUNT(*)::int AS n FROM state_transitions WHERE entity IN ('shipment_carriers', 'shipment_ndr_cases') GROUP BY entity ORDER BY entity",
  );
  assert.deepEqual(Object.fromEntries(byEntity.rows.map((r) => [r.entity, r.n])), {
    shipment_carriers: 5,
    shipment_ndr_cases: 13,
  });
  const { rows: [edge] } = await ctx.app.query(
    "SELECT 1 AS ok FROM state_transitions WHERE entity = 'fulfillments' AND from_status = 'shipped' AND to_status = 'cancelled'",
  );
  assert.ok(edge, "the new ('fulfillments','shipped','cancelled') edge exists");
  const { rows: [jobCheck] } = await ctx.app.query(
    "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'scheduler_runs_job_check'",
  );
  assert.match(jobCheck.def, /tracking_poll/, "scheduler runs admit tracking_poll");
  assert.match(jobCheck.def, /ndr_escalation_scan/, "scheduler runs admit ndr_escalation_scan");
  assert.match(jobCheck.def, /supplier_feed_refresh/, "0073 job still admitted");
});

test("shipments: tracking refs are maintained by trigger; resolver answers only the exact pair", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "refs");
  const order = await seedOrder(orgId, store.id, customer.id);
  const fulfillment = await seedFulfillment(orgId, order.id, { carrier: "test", trackingNumber: "TRACK-REF-1" });
  // Seeded with a tracking number at INSERT: the trigger wrote the ref.
  const refs = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query(
      "SELECT * FROM shipment_tracking_refs WHERE fulfillment_id = $1",
      [fulfillment.id],
    );
    return rows;
  });
  assert.equal(refs.length, 1, "one ref row for the seeded tracking number");
  assert.equal(refs[0].org_id, orgId);
  assert.equal(refs[0].tracking_number, "TRACK-REF-1");
  assert.equal(refs[0].order_number, order.order_number);
  // The resolver (SECURITY DEFINER, owner bypass of the NOT-forced refs
  // table) answers the exact pair and nothing else — run unscoped, as
  // the API route does (no app.org_id set on this client).
  const exact = await ctx.app.query(
    "SELECT * FROM resolve_fulfillment_by_tracking($1, $2)",
    ["TRACK-REF-1", order.order_number],
  );
  assert.equal(exact.rows.length, 1, "exact pair resolves");
  assert.equal(exact.rows[0].fulfillment_id, fulfillment.id);
  assert.equal(exact.rows[0].org_id, orgId);
  const wrong = await ctx.app.query(
    "SELECT * FROM resolve_fulfillment_by_tracking($1, $2)",
    ["TRACK-REF-1", "ORD-999999"],
  );
  assert.equal(wrong.rows.length, 0, "wrong order ref resolves to nothing");
  const blank = await ctx.app.query(
    "SELECT * FROM resolve_fulfillment_by_tracking($1, $2)",
    ["", order.order_number],
  );
  assert.equal(blank.rows.length, 0, "blank tracking number resolves to nothing");
  // Changing the number retires the old ref and writes the new one.
  await asOrg(ctx.app, orgId, async (c) => {
    await recordTrackingId(c, orgId, { fulfillmentId: fulfillment.id, trackingNumber: "TRACK-REF-2", carrier: "test" });
  });
  const after = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query(
      "SELECT tracking_number FROM shipment_tracking_refs WHERE fulfillment_id = $1",
      [fulfillment.id],
    );
    return rows;
  });
  assert.deepEqual(after.map((r) => r.tracking_number), ["TRACK-REF-2"], "old ref retired, new ref present");
  const oldPair = await ctx.app.query(
    "SELECT * FROM resolve_fulfillment_by_tracking($1, $2)",
    ["TRACK-REF-1", order.order_number],
  );
  assert.equal(oldPair.rows.length, 0, "superseded number no longer resolves");
  const newPair = await ctx.app.query(
    "SELECT * FROM resolve_fulfillment_by_tracking($1, $2)",
    ["TRACK-REF-2", order.order_number],
  );
  assert.equal(newPair.rows.length, 1, "new pair resolves");
});

test("shipments: fulfilment machine walks the legal chain, refuses illegal jumps, new shipped->cancelled edge works", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "machine");
  const order = await seedOrder(orgId, store.id, customer.id);
  const fulfillment = await seedFulfillment(orgId, order.id);
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      walkMachine(c, "fulfillments", "fulfillments", fulfillment.id, "delivered"),
      (err) => err.code === "invalid_transition",
      "pending cannot jump straight to delivered",
    );
    await walkMachine(c, "fulfillments", "fulfillments", fulfillment.id, "packed");
    await walkMachine(c, "fulfillments", "fulfillments", fulfillment.id, "shipped");
    await walkMachine(c, "fulfillments", "fulfillments", fulfillment.id, "delivered");
    await assert.rejects(
      walkMachine(c, "fulfillments", "fulfillments", fulfillment.id, "cancelled"),
      (err) => err.code === "invalid_transition",
      "delivered is terminal — no move to cancelled",
    );
  });
  assert.equal((await fulfillmentStatus(orgId, fulfillment.id)).status, "delivered");
  // The new edge: shipped -> cancelled.
  const order2 = await seedOrder(orgId, store.id, customer.id);
  const second = await seedFulfillment(orgId, order2.id);
  await asOrg(ctx.app, orgId, async (c) => {
    await walkMachine(c, "fulfillments", "fulfillments", second.id, "packed");
    await walkMachine(c, "fulfillments", "fulfillments", second.id, "shipped");
    await walkMachine(c, "fulfillments", "fulfillments", second.id, "cancelled");
  });
  assert.equal((await fulfillmentStatus(orgId, second.id)).status, "cancelled");
});

test("shipments: recordTrackingId sets number+carrier, walks pending->packed, queues tracking_id_shared first", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "trackid");
  await asOrg(ctx.app, orgId, async (c) => {
    await recordOptIn(c, orgId, { storeId: store.id, customerId: customer.id, phone: "+919999999991", source: "test" });
  });
  const order = await seedOrder(orgId, store.id, customer.id);
  const fulfillment = await seedFulfillment(orgId, order.id);
  let result;
  await asOrg(ctx.app, orgId, async (c) => {
    result = await recordTrackingId(c, orgId, { fulfillmentId: fulfillment.id, trackingNumber: "TEST-1001", carrier: "test" });
  });
  assert.equal(result.fulfillment.trackingNumber, "TEST-1001");
  assert.equal(result.fulfillment.carrier, "test");
  assert.equal(result.fulfillment.status, "packed", "pending -> packed, nothing stamped yet");
  assert.equal(result.fulfillment.shippedAt, null);
  assert.equal(result.notified, true);
  assert.equal(result.channel, "whatsapp");
  assert.equal(result.template, "tracking_id_shared");
  assert.deepEqual(await waTemplates(orgId), ["tracking_id_shared"]);
  // Unknown carrier is refused; 'test' needs no row.
  const order2 = await seedOrder(orgId, store.id, customer.id);
  const second = await seedFulfillment(orgId, order2.id);
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => recordTrackingId(c, orgId, { fulfillmentId: second.id, trackingNumber: "X-1", carrier: "dhl-unknown" })),
    (err) => err.code === "shipment_unknown_carrier",
  );
  // A registered carrier works; a plaintext secret in its config is refused.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => registerShipmentCarrier(c, orgId, { code: "fastship", name: "FastShip", kind: "poll", config: { apiKey: "live-secret-value" } })),
    (err) => err.code === "shipment_plaintext_secret_refused",
  );
  const carrier = await asOrg(ctx.app, orgId, (c) => registerShipmentCarrier(c, orgId, { code: "fastship", name: "FastShip", kind: "poll", config: { apiKeyRef: "vault://fastship/key" } }));
  assert.equal(carrier.status, "needs_credential");
  let third;
  await asOrg(ctx.app, orgId, async (c) => {
    third = await recordTrackingId(c, orgId, { fulfillmentId: second.id, trackingNumber: "FS-55", carrier: "fastship" });
  });
  assert.equal(third.fulfillment.carrier, "fastship");
  assert.equal(third.notified, true);
  // Carrier machine: needs_credential -> configured -> disabled -> configured.
  await asOrg(ctx.app, orgId, async (c) => {
    await transitionShipmentCarrier(c, orgId, carrier.id, "configured");
    await transitionShipmentCarrier(c, orgId, carrier.id, "disabled");
    const back = await transitionShipmentCarrier(c, orgId, carrier.id, "configured");
    assert.equal(back.status, "configured");
  });
});

test("shipments: every transition queues the right template, stamps shipped/delivered", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "transitions");
  await asOrg(ctx.app, orgId, async (c) => {
    await recordOptIn(c, orgId, { storeId: store.id, customerId: customer.id, phone: "+919999999992", source: "test" });
  });
  const order = await seedOrder(orgId, store.id, customer.id);
  const fulfillment = await seedFulfillment(orgId, order.id, { carrier: "test", trackingNumber: "TEST-2002" });
  const steps = ["label_created", "picked_up", "in_transit", "out_for_delivery", "delivered"];
  for (const eventType of steps) {
    const result = await asOrg(ctx.app, orgId, (c) => recordTrackingEvent(c, orgId, {
      fulfillmentId: fulfillment.id, eventType, location: "Mumbai", occurredAt: new Date(),
      carrierEventId: `evt-${eventType}`, source: "manual",
    }));
    assert.equal(result.deduped, false);
    assert.equal(result.notified, true, `${eventType} notifies`);
    assert.equal(result.template, TRACKING_EVENT_TEMPLATES[eventType], `${eventType} template`);
  }
  assert.deepEqual(await waTemplates(orgId), [
    "tracking_id_shared", "tracking_picked_up", "tracking_in_transit", "tracking_out_for_delivery", "tracking_delivered",
  ]);
  const status = await fulfillmentStatus(orgId, fulfillment.id);
  assert.equal(status.status, "delivered");
  assert.ok(status.shipped_at, "shipped_at stamped on the first shipped move");
  assert.ok(status.delivered_at, "delivered_at stamped on delivered");
  // Terminal: a later event is RECORDED but moves no status and sends no message.
  const late = await asOrg(ctx.app, orgId, (c) => recordTrackingEvent(c, orgId, {
    fulfillmentId: fulfillment.id, eventType: "in_transit", location: "Delhi", occurredAt: new Date(), carrierEventId: "evt-late", source: "manual",
  }));
  assert.equal(late.notified, false);
  assert.equal(late.reason, "shipment_terminal_no_message");
  assert.equal((await fulfillmentStatus(orgId, fulfillment.id)).status, "delivered");
  assert.deepEqual(await waTemplates(orgId), [
    "tracking_id_shared", "tracking_picked_up", "tracking_in_transit", "tracking_out_for_delivery", "tracking_delivered",
  ], "no message for the post-terminal event");
  const eventCount = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM tracking_events WHERE fulfillment_id = $1", [fulfillment.id]);
    return row.n;
  });
  assert.equal(eventCount, 6, "the late event was still recorded");
});

test("shipments: duplicate carrier_event_id is deduped — no second row, no second message", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "dedupe");
  const order = await seedOrder(orgId, store.id, customer.id);
  const fulfillment = await seedFulfillment(orgId, order.id, { carrier: "test", trackingNumber: "TEST-3003" });
  const input = {
    fulfillmentId: fulfillment.id, eventType: "picked_up", location: "Surat", occurredAt: new Date(),
    carrierEventId: "carrier-evt-1", source: "manual",
  };
  const first = await asOrg(ctx.app, orgId, (c) => recordTrackingEvent(c, orgId, input));
  assert.equal(first.deduped, false);
  assert.equal(first.notified, true, "email fallback notifies (no WhatsApp opt-in)");
  assert.equal(first.channel, "email");
  const second = await asOrg(ctx.app, orgId, (c) => recordTrackingEvent(c, orgId, input));
  assert.equal(second.deduped, true);
  assert.equal(second.notified, false);
  assert.equal(second.reason, "tracking_event_duplicate");
  const counts = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [events] } = await c.query("SELECT COUNT(*)::int AS n FROM tracking_events WHERE fulfillment_id = $1", [fulfillment.id]);
    const { rows: [notes] } = await c.query("SELECT COUNT(*)::int AS n FROM notifications WHERE org_id = $1", [orgId]);
    return { events: events.n, notifications: notes.n };
  });
  assert.deepEqual(counts, { events: 1, notifications: 1 });
});

test("shipments: no-contact case returns shipment_no_contact, never throws; email fallback queues", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "nocontact");
  // Guest order: no customer at all.
  const guestOrder = await seedOrder(orgId, store.id, null);
  const guestFulfillment = await seedFulfillment(orgId, guestOrder.id, { carrier: "test", trackingNumber: "TEST-4004" });
  const result = await asOrg(ctx.app, orgId, (c) => recordTrackingEvent(c, orgId, {
    fulfillmentId: guestFulfillment.id, eventType: "picked_up", occurredAt: new Date(), carrierEventId: "evt-guest", source: "manual",
  }));
  assert.equal(result.notified, false);
  assert.equal(result.reason, "shipment_no_contact");
  assert.equal(result.fulfillment.status, "shipped", "the event still moved the status");
  const contact = await asOrg(ctx.app, orgId, (c) => resolveCustomerContact(c, orgId, guestOrder.id));
  assert.deepEqual(contact, { customerId: null, email: null, phone: null });
  // Email-only customer: no opt-in, so the message goes by email.
  const emailOrgId = randomUUID();
  const { store: emailStore, customer: emailCustomer } = await seedOrg(emailOrgId, "emailonly");
  const emailOrder = await seedOrder(emailOrgId, emailStore.id, emailCustomer.id);
  const emailFulfillment = await seedFulfillment(emailOrgId, emailOrder.id, { carrier: "test", trackingNumber: "TEST-4005" });
  const emailed = await asOrg(ctx.app, emailOrgId, (c) => notifyCustomerForEvent(c, emailOrgId, {
    fulfillment: emailFulfillment, eventType: "in_transit",
  }));
  assert.equal(emailed.notified, true);
  assert.equal(emailed.channel, "email");
  assert.equal(emailed.template, "tracking_in_transit");
  const notes = await notificationTemplates(emailOrgId);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].recipient, "emailonly-buyer@example.test");
  assert.equal(notes[0].channel, "email");
});

test("shipments: unknown event refused; webhook is fail-closed without a configured carrier", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "webhook");
  const order = await seedOrder(orgId, store.id, customer.id);
  const fulfillment = await seedFulfillment(orgId, order.id, { carrier: "test", trackingNumber: "TEST-5005" });
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => recordTrackingEvent(c, orgId, {
      fulfillmentId: fulfillment.id, eventType: "teleported", occurredAt: new Date(), source: "manual",
    })),
    (err) => err.code === "shipment_event_unknown",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => recordTrackingEvent(c, orgId, {
      fulfillmentId: fulfillment.id, eventType: "picked_up", occurredAt: new Date(), carrierEventId: "wh-1", source: "webhook",
    })),
    (err) => err.code === "shipment_carrier_not_configured",
    "the test carrier has no configured row, so a webhook event is refused",
  );
  // Register + configure the carrier, point the fulfilment at it, webhook now records.
  const carrier = await asOrg(ctx.app, orgId, (c) => registerShipmentCarrier(c, orgId, { code: "dhl", name: "DHL", kind: "webhook", config: {} }));
  await asOrg(ctx.app, orgId, async (c) => {
    await transitionShipmentCarrier(c, orgId, carrier.id, "configured");
    await c.query("UPDATE fulfillments SET carrier = 'dhl' WHERE id = $1", [fulfillment.id]);
    const recorded = await recordTrackingEvent(c, orgId, {
      fulfillmentId: fulfillment.id, eventType: "picked_up", occurredAt: new Date(), carrierEventId: "wh-1", source: "webhook",
    });
    assert.equal(recorded.deduped, false);
    assert.equal(recorded.event.source, "webhook");
  });
  // lost -> failed; returned_to_origin -> cancelled.
  const lostOrder = await seedOrder(orgId, store.id, customer.id);
  const lost = await seedFulfillment(orgId, lostOrder.id, { carrier: "test", trackingNumber: "TEST-5006" });
  await asOrg(ctx.app, orgId, async (c) => {
    await recordTrackingEvent(c, orgId, { fulfillmentId: lost.id, eventType: "picked_up", occurredAt: new Date(), carrierEventId: "lost-1", source: "manual" });
    const failed = await recordTrackingEvent(c, orgId, { fulfillmentId: lost.id, eventType: "lost", occurredAt: new Date(), carrierEventId: "lost-2", source: "manual" });
    assert.equal(failed.fulfillment.status, "failed");
    assert.equal(failed.template, "tracking_exception");
  });
  const rtoOrder = await seedOrder(orgId, store.id, customer.id);
  const rto = await seedFulfillment(orgId, rtoOrder.id, { carrier: "test", trackingNumber: "TEST-5007" });
  await asOrg(ctx.app, orgId, async (c) => {
    await recordTrackingEvent(c, orgId, { fulfillmentId: rto.id, eventType: "picked_up", occurredAt: new Date(), carrierEventId: "rto-1", source: "manual" });
    const cancelled = await recordTrackingEvent(c, orgId, { fulfillmentId: rto.id, eventType: "returned_to_origin", occurredAt: new Date(), carrierEventId: "rto-2", source: "manual" });
    assert.equal(cancelled.fulfillment.status, "cancelled");
  });
});

test("shipments: test-carrier poll advances one scripted step per call, then reports complete", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "polltest");
  const order = await seedOrder(orgId, store.id, customer.id);
  // No tracking number yet: the script starts at label_created.
  const fulfillment = await seedFulfillment(orgId, order.id, { carrier: "test" });
  const seen = [];
  for (let i = 0; i < 5; i++) {
    const result = await asOrg(ctx.app, orgId, (c) => pollTestCarrier(c, orgId, { fulfillmentId: fulfillment.id }));
    assert.equal(result.advanced, true, `step ${i + 1} advances`);
    seen.push(result.event.eventType);
  }
  assert.deepEqual(seen, ["label_created", "picked_up", "in_transit", "out_for_delivery", "delivered"]);
  assert.equal((await fulfillmentStatus(orgId, fulfillment.id)).status, "delivered");
  const done = await asOrg(ctx.app, orgId, (c) => pollTestCarrier(c, orgId, { fulfillmentId: fulfillment.id }));
  assert.equal(done.advanced, false);
  assert.equal(done.reason, "tracking_poll_complete");
  // A fulfilment whose tracking id is already shared starts at
  // picked_up — the label step is already done.
  const order2 = await seedOrder(orgId, store.id, customer.id);
  const second = await seedFulfillment(orgId, order2.id);
  await asOrg(ctx.app, orgId, async (c) => {
    await recordTrackingId(c, orgId, { fulfillmentId: second.id, trackingNumber: "TEST-6006", carrier: "test" });
    const first = await pollTestCarrier(c, orgId, { fulfillmentId: second.id });
    assert.equal(first.advanced, true);
    assert.equal(first.event.eventType, "picked_up");
  });
  // Non-test carriers refuse pollTestCarrier outright.
  const order3 = await seedOrder(orgId, store.id, customer.id);
  const third = await seedFulfillment(orgId, order3.id, { carrier: "dhl", trackingNumber: "DHL-1" });
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => pollTestCarrier(c, orgId, { fulfillmentId: third.id })),
    (err) => err.code === "shipment_not_test_carrier",
  );
});

test("shipments: runTrackingPoll advances stale test shipments, skips unconfigured poll carriers, never fails the job", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "pollrun");
  const order = await seedOrder(orgId, store.id, customer.id);
  const stale = await seedFulfillment(orgId, order.id, { carrier: "test", trackingNumber: "TEST-7007" });
  // A fresh event means "no poll needed" at the default 6h threshold.
  const freshOrder = await seedOrder(orgId, store.id, customer.id);
  const fresh = await seedFulfillment(orgId, freshOrder.id, { carrier: "test", trackingNumber: "TEST-7008" });
  await asOrg(ctx.app, orgId, async (c) => {
    await recordTrackingEvent(c, orgId, { fulfillmentId: fresh.id, eventType: "picked_up", occurredAt: new Date(), carrierEventId: "fresh-1", source: "manual" });
  });
  // An unconfigured poll carrier is skipped, never failed.
  const carrier = await asOrg(ctx.app, orgId, (c) => registerShipmentCarrier(c, orgId, { code: "fastship", name: "FastShip", kind: "poll", config: {} }));
  const pollOrder = await seedOrder(orgId, store.id, customer.id);
  const pollFulfillment = await seedFulfillment(orgId, pollOrder.id, { carrier: "fastship", trackingNumber: "FS-7009" });
  const first = await asOrg(ctx.app, orgId, (c) => runTrackingPoll(c, orgId, {}));
  assert.equal(first.polled, 2, "stale test + unconfigured poll carrier; fresh is within threshold");
  assert.equal(first.advanced, 1, "only the test carrier advanced");
  assert.deepEqual(first.skipped, [{ fulfillmentId: pollFulfillment.id, reason: "carrier_poll_not_configured" }]);
  assert.equal((await fulfillmentStatus(orgId, stale.id)).status, "shipped", "label_created step moved it to shipped");
  // Second run: the stale test shipment now has a fresh event, so
  // only the (still event-less) poll-carrier fulfilment is a candidate.
  const second = await asOrg(ctx.app, orgId, (c) => runTrackingPoll(c, orgId, {}));
  assert.equal(second.polled, 1);
  assert.equal(second.advanced, 0);
  assert.deepEqual(second.skipped, [{ fulfillmentId: pollFulfillment.id, reason: "carrier_poll_not_configured" }]);
  // An event 7h old is past the default 6h threshold: that
  // fulfilment is polled again and advances one step.
  const oldOrder = await seedOrder(orgId, store.id, customer.id);
  const old = await seedFulfillment(orgId, oldOrder.id, { carrier: "test", trackingNumber: "TEST-7010" });
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query(
      "INSERT INTO tracking_events (fulfillment_id, event_type, occurred_at, created_at) VALUES ($1, 'picked_up', now() - interval '7 hours', now() - interval '7 hours')",
      [old.id],
    );
  });
  const third = await asOrg(ctx.app, orgId, (c) => runTrackingPoll(c, orgId, {}));
  assert.equal(third.polled, 2, "old-event test shipment + event-less poll carrier");
  assert.equal(third.advanced, 1, "the old-event shipment advanced picked_up -> in_transit");
  // Configured poll carrier: skipped with no-transport, never failed.
  await asOrg(ctx.app, orgId, async (c) => {
    await transitionShipmentCarrier(c, orgId, carrier.id, "configured");
    const fourth = await runTrackingPoll(c, orgId, {});
    const skipped = fourth.skipped.find((s) => s.fulfillmentId === pollFulfillment.id);
    assert.equal(skipped.reason, "carrier_poll_no_transport");
  });
});

test("shipments: RLS isolation — another org sees no tracking rows", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const { store, customer } = await seedOrg(orgA, "rls-a");
  await seedOrg(orgB, "rls-b");
  const order = await seedOrder(orgA, store.id, customer.id);
  const fulfillment = await seedFulfillment(orgA, order.id, { carrier: "test", trackingNumber: "TEST-8008" });
  await asOrg(ctx.app, orgA, async (c) => {
    await recordTrackingEvent(c, orgA, { fulfillmentId: fulfillment.id, eventType: "picked_up", occurredAt: new Date(), carrierEventId: "rls-1", source: "manual" });
  });
  const seenByB = await asOrg(ctx.app, orgB, async (c) => {
    const { rows: [events] } = await c.query("SELECT COUNT(*)::int AS n FROM tracking_events");
    const { rows: [fulfillments] } = await c.query("SELECT COUNT(*)::int AS n FROM fulfillments");
    return { events: events.n, fulfillments: fulfillments.n };
  });
  assert.deepEqual(seenByB, { events: 0, fulfillments: 0 });
  // resolveCustomerContact is org-scoped too.
  await assert.rejects(
    asOrg(ctx.app, orgB, (c) => resolveCustomerContact(c, orgB, order.id)),
    (err) => err.code === "shipment_order_not_found",
  );
});
