// @botsteam-commerce/commerce-core — NDR tests (Wave 0074).
// Real-Postgres tests. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_track npm test -- packages/commerce-core/src/ndr.test.mjs
// Test files run serially because every file resets the same disposable database.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { recordOptIn } from "./whatsapp.mjs";
import { recordTrackingEvent } from "./shipments.mjs";
import {
  NDR_REASONS,
  getOrSeedNdrReasons,
  openNdrCase,
  contactNdrCustomer,
  recordNdrCustomerReply,
  resolveNdrCase,
  runNdrEscalationScan,
  getNdrCase,
  listNdrCases,
} from "./ndr.mjs";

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
      [cartId, storeId, tokenHash(`ndr-cart-${cartId}`)],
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
      [orgId, `NDR Supplier ${randomUUID().slice(0, 8)}`],
    );
    const { rows: [purchase] } = await c.query(
      "INSERT INTO supplier_purchases (order_id, supplier_id, cost_minor, currency) VALUES ($1, $2, 500, 'USD') RETURNING id",
      [orderId, supplier.id],
    );
    const { rows: [fulfillment] } = await c.query(
      "INSERT INTO fulfillments (order_id, supplier_purchase_id, status, carrier, tracking_number) VALUES ($1, $2, 'pending', 'test', $3) RETURNING *",
      [orderId, purchase.id, `TEST-NDR-${randomUUID().slice(0, 8)}`],
    );
    return fulfillment;
  });
}

async function seedShippedFulfillment(orgId, storeId, customerId, { optInPhone = null } = {}) {
  const order = await seedOrder(orgId, storeId, customerId);
  const fulfillment = await seedFulfillment(orgId, order.id);
  if (optInPhone) {
    await asOrg(ctx.app, orgId, async (c) => {
      await recordOptIn(c, orgId, { storeId, customerId, phone: optInPhone, source: "test" });
    });
  }
  await asOrg(ctx.app, orgId, async (c) => {
    await recordTrackingEvent(c, orgId, {
      fulfillmentId: fulfillment.id, eventType: "picked_up", occurredAt: new Date(),
      carrierEventId: `ship-${fulfillment.id.slice(0, 8)}`, source: "manual",
    });
  });
  return { order, fulfillment };
}

async function caseStatus(orgId, caseId) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status, attempt_count, resolved_at, escalated_at FROM shipment_ndr_cases WHERE id = $1", [caseId]);
    return row;
  });
}

test("ndr: taxonomy seeds 6 reasons, idempotent on second call", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "taxonomy");
  const first = await asOrg(ctx.app, orgId, (c) => getOrSeedNdrReasons(c, orgId));
  assert.deepEqual(first.map((r) => r.reason), NDR_REASONS.map((r) => r.reason).sort());
  assert.deepEqual(
    Object.fromEntries(first.map((r) => [r.reason, r.label])),
    Object.fromEntries(NDR_REASONS.map((r) => [r.reason, r.label])),
  );
  const second = await asOrg(ctx.app, orgId, (c) => getOrSeedNdrReasons(c, orgId));
  assert.equal(second.length, 6, "a second seed inserts nothing");
  const count = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM ndr_reasons WHERE org_id = $1", [orgId]);
    return row.n;
  });
  assert.equal(count, 6);
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => openNdrCase(c, orgId, { fulfillmentId: randomUUID(), reason: "alien_abduction", carrierReason: null })),
    (err) => err.code === "ndr_reason_unknown",
  );
});

test("ndr: one open case per fulfilment — second open dedupes and updates the carrier reason", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "oneopen");
  const { order, fulfillment } = await seedShippedFulfillment(orgId, store.id, customer.id);
  let first;
  await asOrg(ctx.app, orgId, async (c) => {
    first = await openNdrCase(c, orgId, { fulfillmentId: fulfillment.id, reason: "customer_unavailable", carrierReason: "Door locked" });
  });
  assert.equal(first.deduped, false);
  assert.equal(first.case.status, "ndr_raised");
  assert.equal(first.case.attemptCount, 0);
  assert.equal(first.case.maxAttempts, 3);
  assert.equal(first.case.orderId, order.id);
  assert.equal(first.case.storeId, store.id);
  assert.equal(first.case.customerEmail, "oneopen-buyer@example.test");
  assert.equal(first.case.customerPhone, null, "no opt-in, so no phone is stored on the case");
  assert.ok(first.case.slaDueAt, "SLA is set");
  const slaMs = new Date(first.case.slaDueAt).getTime() - Date.now();
  assert.ok(slaMs > 47 * 3600 * 1000 && slaMs <= 48 * 3600 * 1000, "SLA is ~48h out");
  let second;
  await asOrg(ctx.app, orgId, async (c) => {
    second = await openNdrCase(c, orgId, { fulfillmentId: fulfillment.id, reason: "address_issue", carrierReason: "Wrong flat number" });
  });
  assert.equal(second.deduped, true);
  assert.equal(second.case.id, first.case.id, "the same open case is returned");
  assert.equal(second.case.reason, "customer_unavailable", "the original reason stands");
  assert.equal(second.case.lastCarrierReason, "Wrong flat number", "the carrier reason is updated");
  const count = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM shipment_ndr_cases WHERE fulfillment_id = $1", [fulfillment.id]);
    return row.n;
  });
  assert.equal(count, 1);
  // An audit row records the opening.
  const audits = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT action FROM audit_events WHERE org_id = $1 AND entity_type = 'shipment_ndr_cases'", [orgId]);
    return rows.map((r) => r.action);
  });
  assert.deepEqual(audits, ["ndr_case_opened"]);
});

test("ndr: exception event opens an NDR case; a second exception updates it, no duplicate case", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "exception");
  const { fulfillment } = await seedShippedFulfillment(orgId, store.id, customer.id);
  const first = await asOrg(ctx.app, orgId, (c) => recordTrackingEvent(c, orgId, {
    fulfillmentId: fulfillment.id, eventType: "exception", location: "Mumbai hub", occurredAt: new Date(),
    carrierEventId: "exc-1", source: "manual", ndrReason: "customer_unavailable",
  }));
  assert.ok(first.ndrCase, "the exception opened an NDR case");
  assert.equal(first.ndrCase.reason, "customer_unavailable");
  assert.equal(first.ndrCase.status, "ndr_raised");
  assert.equal(first.template, "tracking_exception", "the customer is told about the exception");
  const second = await asOrg(ctx.app, orgId, (c) => recordTrackingEvent(c, orgId, {
    fulfillmentId: fulfillment.id, eventType: "exception", location: "Mumbai hub", occurredAt: new Date(),
    carrierEventId: "exc-2", source: "manual", ndrReason: "address_issue",
  }));
  assert.equal(second.ndrCase.id, first.ndrCase.id, "the same open case is updated, not duplicated");
  const count = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM shipment_ndr_cases WHERE fulfillment_id = $1", [fulfillment.id]);
    return row.n;
  });
  assert.equal(count, 1);
  // An exception WITHOUT an ndrReason records the event and notifies, but opens no case.
  const order2 = await seedOrder(orgId, store.id, customer.id);
  const fulfillment2 = await seedFulfillment(orgId, order2.id);
  const bare = await asOrg(ctx.app, orgId, (c) => recordTrackingEvent(c, orgId, {
    fulfillmentId: fulfillment2.id, eventType: "exception", occurredAt: new Date(),
    carrierEventId: "exc-3", source: "manual",
  }));
  assert.equal(bare.ndrCase, null);
  const count2 = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM shipment_ndr_cases WHERE fulfillment_id = $1", [fulfillment2.id]);
    return row.n;
  });
  assert.equal(count2, 0);
});

test("ndr: contact increments attempts, queues ndr_customer_contact, walks to customer_contacted; max attempts refuse", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "contact");
  const { fulfillment } = await seedShippedFulfillment(orgId, store.id, customer.id, { optInPhone: "+919999999993" });
  const { case: ndrCase } = await asOrg(ctx.app, orgId, (c) => openNdrCase(c, orgId, {
    fulfillmentId: fulfillment.id, reason: "address_issue", carrierReason: "Incomplete address",
  }));
  assert.equal(ndrCase.customerPhone, "+919999999993", "the opted-in phone lands on the case");
  for (const attemptNo of [1, 2, 3]) {
    const result = await asOrg(ctx.app, orgId, (c) => contactNdrCustomer(c, orgId, { caseId: ndrCase.id }));
    assert.equal(result.attempt.attemptNo, attemptNo);
    assert.equal(result.attempt.direction, "outbound");
    assert.equal(result.attempt.channel, "whatsapp");
    assert.equal(result.attempt.template, "ndr_customer_contact");
    assert.equal(result.attempt.status, "queued");
    assert.equal(result.notified.notified, true);
    assert.equal(result.notified.template, "ndr_customer_contact");
    assert.equal((await caseStatus(orgId, ndrCase.id)).status, "customer_contacted");
    assert.equal((await caseStatus(orgId, ndrCase.id)).attempt_count, attemptNo);
  }
  const wa = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT template FROM wa_messages WHERE org_id = $1 ORDER BY created_at ASC", [orgId]);
    return rows.map((r) => r.template);
  });
  assert.deepEqual(wa, ["tracking_picked_up", "ndr_customer_contact", "ndr_customer_contact", "ndr_customer_contact"]);
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => contactNdrCustomer(c, orgId, { caseId: ndrCase.id })),
    (err) => err.code === "ndr_max_attempts_reached",
    "the 4th contact is refused — the case stays open for the owner",
  );
  assert.equal((await caseStatus(orgId, ndrCase.id)).status, "customer_contacted");
  assert.equal((await caseStatus(orgId, ndrCase.id)).attempt_count, 3);
  // ndr_attempts are append-only: an update is refused by the trigger.
  await assert.rejects(
    asOrg(ctx.app, orgId, async (c) => {
      await c.query("UPDATE ndr_attempts SET note = 'edited' WHERE case_id = $1", [ndrCase.id]);
    }),
    /append-only/,
  );
});

test("ndr: a customer reply is recorded, never auto-interpreted — no status move, suggested null", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "reply");
  const { fulfillment } = await seedShippedFulfillment(orgId, store.id, customer.id, { optInPhone: "+919999999994" });
  const { case: ndrCase } = await asOrg(ctx.app, orgId, (c) => openNdrCase(c, orgId, {
    fulfillmentId: fulfillment.id, reason: "customer_unavailable", carrierReason: null,
  }));
  await asOrg(ctx.app, orgId, async (c) => {
    await contactNdrCustomer(c, orgId, { caseId: ndrCase.id });
  });
  const reply = await asOrg(ctx.app, orgId, (c) => recordNdrCustomerReply(c, orgId, {
    caseId: ndrCase.id, channel: "whatsapp", text: "Please deliver tomorrow after 6pm, I am travelling today",
  }));
  assert.deepEqual(
    { recorded: reply.recorded, suggested: reply.suggested },
    { recorded: true, suggested: null },
  );
  assert.equal(reply.attempt.direction, "inbound");
  assert.equal(reply.attempt.note, "Please deliver tomorrow after 6pm, I am travelling today");
  assert.equal((await caseStatus(orgId, ndrCase.id)).status, "customer_contacted", "no auto-move from free text");
  const full = await asOrg(ctx.app, orgId, (c) => getNdrCase(c, orgId, ndrCase.id));
  assert.equal(full.attempts.length, 2, "one outbound + one inbound attempt");
  assert.equal(full.attempts[1].direction, "inbound");
});

test("ndr: resolve paths — reschedule, address fix, refused->rma->returned_to_origin cancels the fulfilment", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "resolve");
  const { fulfillment } = await seedShippedFulfillment(orgId, store.id, customer.id, { optInPhone: "+919999999995" });
  const { case: ndrCase } = await asOrg(ctx.app, orgId, (c) => openNdrCase(c, orgId, {
    fulfillmentId: fulfillment.id, reason: "customer_unavailable", carrierReason: null,
  }));
  // rma from customer_contacted is refused: refused is its own step first.
  await asOrg(ctx.app, orgId, async (c) => {
    await contactNdrCustomer(c, orgId, { caseId: ndrCase.id });
    await assert.rejects(
      resolveNdrCase(c, orgId, { caseId: ndrCase.id, action: "rma" }),
      (err) => err.code === "invalid_transition",
      "rma requires current status refused",
    );
    const rescheduled = await resolveNdrCase(c, orgId, { caseId: ndrCase.id, action: "rescheduled", note: "Deliver tomorrow" });
    assert.equal(rescheduled.case.status, "rescheduled");
    assert.equal(rescheduled.case.resolution, "Deliver tomorrow");
    assert.equal(rescheduled.case.resolvedAt, null, "rescheduled is not terminal — no resolved_at");
    // Contact again after a reschedule walks back to customer_contacted.
    // (Read with the same client: a nested asOrg would use another
    // connection and could not see this transaction's walk.)
    await contactNdrCustomer(c, orgId, { caseId: ndrCase.id });
    const { rows: [afterSecondContact] } = await c.query("SELECT status FROM shipment_ndr_cases WHERE id = $1", [ndrCase.id]);
    assert.equal(afterSecondContact.status, "customer_contacted");
    const refused = await resolveNdrCase(c, orgId, { caseId: ndrCase.id, action: "refused", note: "Customer refused at the door" });
    assert.equal(refused.case.status, "refused");
    const rma = await resolveNdrCase(c, orgId, { caseId: ndrCase.id, action: "rma", note: "Return to warehouse" });
    assert.equal(rma.case.status, "rma");
    assert.ok(rma.case.resolvedAt, "rma is terminal — resolved_at is set");
    const rto = await resolveNdrCase(c, orgId, { caseId: ndrCase.id, action: "returned_to_origin", note: "Back at origin" });
    assert.equal(rto.case.status, "returned_to_origin");
    assert.ok(rto.case.resolvedAt);
    assert.equal(rto.fulfillmentMoved, true);
    assert.equal(rto.fulfillment.status, "cancelled", "the fulfilment walks shipped -> cancelled");
  });
  // The returned_to_origin tracking event was recorded.
  const events = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT event_type FROM tracking_events WHERE fulfillment_id = $1 ORDER BY created_at ASC", [fulfillment.id]);
    return rows.map((r) => r.event_type);
  });
  assert.deepEqual(events, ["picked_up", "returned_to_origin"]);
  // A resolved case no longer counts as open: a new case can be opened for the same fulfilment.
  const reopened = await asOrg(ctx.app, orgId, (c) => openNdrCase(c, orgId, {
    fulfillmentId: fulfillment.id, reason: "damaged", carrierReason: "Parcel came back damaged",
  }));
  assert.equal(reopened.deduped, false);
  assert.notEqual(reopened.case.id, ndrCase.id);
});

test("ndr: ndr_raised can resolve straight to returned_to_origin; address_corrected path works", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "directrto");
  const { fulfillment } = await seedShippedFulfillment(orgId, store.id, customer.id);
  const { case: ndrCase } = await asOrg(ctx.app, orgId, (c) => openNdrCase(c, orgId, {
    fulfillmentId: fulfillment.id, reason: "address_issue", carrierReason: null,
  }));
  const resolved = await asOrg(ctx.app, orgId, (c) => resolveNdrCase(c, orgId, { caseId: ndrCase.id, action: "returned_to_origin" }));
  assert.equal(resolved.case.status, "returned_to_origin");
  assert.equal(resolved.fulfillment.status, "cancelled");
  // address_corrected from customer_contacted.
  const { fulfillment: second } = await seedShippedFulfillment(orgId, store.id, customer.id);
  const { case: secondCase } = await asOrg(ctx.app, orgId, (c) => openNdrCase(c, orgId, {
    fulfillmentId: second.id, reason: "address_issue", carrierReason: null,
  }));
  await asOrg(ctx.app, orgId, async (c) => {
    await contactNdrCustomer(c, orgId, { caseId: secondCase.id });
    const fixed = await resolveNdrCase(c, orgId, { caseId: secondCase.id, action: "address_corrected", note: "Flat 302, Wing B" });
    assert.equal(fixed.case.status, "address_corrected");
    assert.equal(fixed.fulfillment, null, "no fulfilment move for a non-RTO resolve");
  });
  const list = await asOrg(ctx.app, orgId, (c) => listNdrCases(c, orgId, { status: "returned_to_origin" }));
  assert.equal(list.length, 1);
  const all = await asOrg(ctx.app, orgId, (c) => listNdrCases(c, orgId, { storeId: store.id }));
  assert.equal(all.length, 2);
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => listNdrCases(c, orgId, { status: "bogus" })),
    (err) => err.name === "ZodError" || err.code === "invalid_type",
  );
});

test("ndr: escalation scan only past-SLA un-escalated cases, stamps escalated_at, creates ai_alerts", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, customer } = await seedOrg(orgId, "escalate");
  const { fulfillment: past } = await seedShippedFulfillment(orgId, store.id, customer.id);
  const { case: pastCase } = await asOrg(ctx.app, orgId, (c) => openNdrCase(c, orgId, {
    fulfillmentId: past.id, reason: "customer_unavailable", carrierReason: null,
  }));
  const { fulfillment: future } = await seedShippedFulfillment(orgId, store.id, customer.id);
  const { case: futureCase } = await asOrg(ctx.app, orgId, (c) => openNdrCase(c, orgId, {
    fulfillmentId: future.id, reason: "damaged", carrierReason: null,
  }));
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("UPDATE shipment_ndr_cases SET sla_due_at = now() - interval '1 hour' WHERE id = $1", [pastCase.id]);
  });
  const first = await asOrg(ctx.app, orgId, (c) => runNdrEscalationScan(c, orgId, {}));
  assert.deepEqual(first.escalated, [pastCase.id], "only the past-SLA case escalates");
  const checks = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [pastRow] } = await c.query("SELECT escalated_at FROM shipment_ndr_cases WHERE id = $1", [pastCase.id]);
    const { rows: [futureRow] } = await c.query("SELECT escalated_at FROM shipment_ndr_cases WHERE id = $1", [futureCase.id]);
    const { rows: alerts } = await c.query("SELECT trigger, severity, status, message FROM ai_alerts WHERE org_id = $1", [orgId]);
    const { rows: [notes] } = await c.query("SELECT COUNT(*)::int AS n FROM notifications WHERE org_id = $1", [orgId]);
    return { pastEscalated: pastRow.escalated_at, futureEscalated: futureRow.escalated_at, alerts, notifications: notes.n };
  });
  assert.ok(checks.pastEscalated, "escalated_at is stamped");
  assert.equal(checks.futureEscalated, null, "the future-SLA case is untouched");
  assert.equal(checks.alerts.length, 1, "exactly one ai_alerts row");
  assert.equal(checks.alerts[0].trigger, "ndr_escalation");
  assert.equal(checks.alerts[0].severity, "high");
  assert.equal(checks.alerts[0].status, "open");
  assert.match(checks.alerts[0].message, /past its 48h SLA/);
  assert.equal(checks.notifications, 2, "no owner notification is queued — the two rows are the picked_up emails from the two seedings");
  // A second scan does not re-escalate.
  const second = await asOrg(ctx.app, orgId, (c) => runNdrEscalationScan(c, orgId, {}));
  assert.deepEqual(second.escalated, []);
  const alertCount = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1", [orgId]);
    return row.n;
  });
  assert.equal(alertCount, 1);
});

test("ndr: RLS isolation — another org sees no NDR cases", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const { store, customer } = await seedOrg(orgA, "rls-a");
  await seedOrg(orgB, "rls-b");
  const { fulfillment } = await seedShippedFulfillment(orgA, store.id, customer.id);
  const { case: ndrCase } = await asOrg(ctx.app, orgA, (c) => openNdrCase(c, orgA, {
    fulfillmentId: fulfillment.id, reason: "refused", carrierReason: null,
  }));
  assert.deepEqual(await asOrg(ctx.app, orgB, (c) => listNdrCases(c, orgB, {})), []);
  assert.equal(await asOrg(ctx.app, orgB, (c) => getNdrCase(c, orgB, ndrCase.id)), null);
  await assert.rejects(
    asOrg(ctx.app, orgB, (c) => contactNdrCustomer(c, orgB, { caseId: ndrCase.id })),
    (err) => err.code === "ndr_case_not_found",
  );
});
