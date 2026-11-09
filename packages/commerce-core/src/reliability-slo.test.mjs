// Real-Postgres tests for the Wave 0066 SLO engine
// (reliability-slo.mjs): SLO CRUD, actual computation from real
// probe / order / outbox rows (including the null-actual cases),
// evaluation -> measurement + breach + alert + queued
// notification, breach dedupe, breach transitions, and the 0066
// state-total drift check (841, with the 0067 breakdown).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66a node --test packages/commerce-core/src/reliability-slo.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  SLO_SURFACES,
  createSlo,
  listSlos,
  listSloMeasurements,
  computeSloActual,
  evaluateSlos,
  acknowledgeSloBreach,
  resolveSloBreach,
  listSloBreaches,
} from "./reliability-slo.mjs";
import { setAlertRoute } from "./reliability-ops-alerts.mjs";

let ctx;
const DAY = "2026-11-07";
const TS = "2026-11-07T10:00:00Z";

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

async function seedOrgStore(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query(
    "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}-brand`, `${slug} Brand`],
  );
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', 'active') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`],
  );
  return { brandId: brand.id, storeId: store.id };
}

async function seedVariant(client, storeId, brandId, slug, priceMinor = 10000) {
  const { rows: [product] } = await client.query(
    "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
    [storeId, brandId, `${slug}-product`, `${slug} Product`],
  );
  const { rows: [variant] } = await client.query(
    "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
    [product.id, `${slug}-SKU`, priceMinor],
  );
  const { rows: [quote] } = await client.query(
    "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, 'USD', now(), now() + interval '1 day') RETURNING id",
    [variant.id, priceMinor],
  );
  return { productId: product.id, variantId: variant.id, quoteId: quote.id };
}

async function seedOrder(client, { orgId, storeId, slug, variantId, quoteId, qty = 1, unitPrice = 10000, status = "paid" }) {
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
    [storeId, tokenHash(`${slug}-cart`)],
  );
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
    [cart.id],
  );
  const totalMinor = qty * unitPrice;
  const { rows: [cpq] } = await client.query(
    `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
     VALUES ($1, $2, $3, 'USD', 'US', $4, 0, 0, 0, $4, now() + interval '1 hour', $5) RETURNING id`,
    [orgId, checkout.id, storeId, totalMinor, tokenHash(`${slug}-cpq`)],
  );
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, created_at, updated_at)
     VALUES ($1, $2, $3, 'placed', 'USD', 0, 0, 0, $4, $5, $5) RETURNING id`,
    [storeId, checkout.id, `ORD-${slug}-${seq.n}`, cpq.id, TS],
  );
  if (status !== "placed") {
    await client.query("UPDATE merchant_orders SET status = $1 WHERE id = $2", [status, order.id]);
  }
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')",
    [order.id, variantId, quoteId, qty, unitPrice],
  );
  return order.id;
}

async function seedProbe(client, orgId, storeId, status, checkedAt) {
  await client.query(
    "INSERT INTO ai_probes (org_id, store_id, probe, status, checked_at) VALUES ($1, $2, 'checkout_flow', $3, $4)",
    [orgId, storeId, status, checkedAt],
  );
}

async function seedOutbox(client, orgId, status, createdAt) {
  const { rows: [row] } = await client.query(
    "INSERT INTO outbox_messages (org_id, destination, event_type, payload, idempotency_key, status, created_at) VALUES ($1, 'test', 'order.placed', '{}'::jsonb, $2, 'pending', $3) RETURNING id",
    [orgId, `key-${randomUUID()}`, createdAt],
  );
  if (status === "pending") return row.id;
  await client.query("UPDATE outbox_messages SET status = 'sending' WHERE id = $1", [row.id]);
  if (status === "sent" || status === "failed") {
    await client.query("UPDATE outbox_messages SET status = $1 WHERE id = $2", [status, row.id]);
    return row.id;
  }
  if (status === "dead") {
    await client.query("UPDATE outbox_messages SET status = 'failed' WHERE id = $1", [row.id]);
    await client.query("UPDATE outbox_messages SET status = 'dead' WHERE id = $1", [row.id]);
    return row.id;
  }
  throw new Error(`unsupported seeded outbox status: ${status}`);
}

test("0067 drift: state total is 841 with the 0067 machine breakdown (63)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { rows: [total] } = await c.query("SELECT COUNT(*)::int AS n FROM state_transitions");
    assert.equal(total.n, 841, "628 (0065) + 44 (0066) + 63 (0067) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
    const { rows } = await c.query(
      "SELECT entity, COUNT(*)::int AS n FROM state_transitions WHERE entity LIKE 'reliability_%' GROUP BY entity ORDER BY entity",
    );
    const byEntity = Object.fromEntries(rows.map((r) => [r.entity, r.n]));
    assert.deepEqual(byEntity, {
      reliability_a11y_findings: 5,
      reliability_cdn_invalidations: 4,
      reliability_consent_records: 7,
      reliability_dlq_messages: 4,
      reliability_dsar_requests: 5,
      reliability_drills: 4,
      reliability_mfa_enrollments: 5,
      reliability_rate_limit_blocks: 3,
      reliability_retention_runs: 3,
      reliability_slo_breaches: 4,
    });
    assert.equal(Object.values(byEntity).reduce((a, b) => a + b, 0), 44);
  });
});

test("SLO create/list with Zod validation and upsert", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { storeId } = await seedOrgStore(c, orgId, "slo-crud");
    const created = await createSlo(c, orgId, { storeId, surface: "checkout", targetBps: 9900, windowDays: 30 });
    assert.equal(created.surface, "checkout");
    assert.equal(created.targetBps, 9900);
    assert.equal(created.windowDays, 30);
    assert.equal(created.enabled, true);
    // Upsert: same (store, surface) replaces, never duplicates.
    const updated = await createSlo(c, orgId, { storeId, surface: "checkout", targetBps: 9500, windowDays: 7 });
    assert.equal(updated.id, created.id);
    assert.equal(updated.targetBps, 9500);
    assert.equal(updated.windowDays, 7);
    // Org-wide SLO (storeId null) coexists with the store one.
    await createSlo(c, orgId, { surface: "webhooks", targetBps: 9990 });
    const listed = await listSlos(c, orgId, {});
    assert.equal(listed.length, 2);
    const forStore = await listSlos(c, orgId, { storeId });
    assert.equal(forStore.length, 2, "a store view shows its own SLO plus the org-wide one");
    await assert.rejects(
      createSlo(c, orgId, { storeId, surface: "not_a_surface", targetBps: 9900 }),
      (err) => err.issues?.[0]?.path?.includes("surface") === true,
    );
    await assert.rejects(
      createSlo(c, orgId, { storeId, surface: "checkout", targetBps: 10001 }),
      (err) => err.issues?.[0]?.path?.includes("targetBps") === true,
    );
    await assert.rejects(
      createSlo(c, orgId, { storeId, surface: "checkout", targetBps: 9900, windowDays: 0 }),
      (err) => err.issues?.[0]?.path?.includes("windowDays") === true,
    );
    await assert.rejects(
      createSlo(c, orgId, { storeId: randomUUID(), surface: "checkout", targetBps: 9900 }),
      (err) => err.code === "invalid_store",
    );
    assert.deepEqual([...SLO_SURFACES].sort(), ["api", "checkout", "storefront", "webhooks"]);
  });
});

test("storefront actual comes from checkout_flow probe rows in the window", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { storeId } = await seedOrgStore(c, orgId, "slo-storefront");
    const slo = await createSlo(c, orgId, { storeId, surface: "storefront", targetBps: 9900, windowDays: 30 });
    // 4 pass + 1 fail inside the 30-day window, plus 1 pass outside it.
    for (let i = 0; i < 4; i += 1) await seedProbe(c, orgId, storeId, "pass", TS);
    await seedProbe(c, orgId, storeId, "fail", TS);
    await seedProbe(c, orgId, storeId, "pass", "2026-09-01T10:00:00Z");
    const actual = await computeSloActual(c, orgId, slo, { date: DAY });
    assert.equal(actual.actualBps, 8000);
    assert.equal(actual.sampleCount, 5);
    assert.equal(actual.reason, null);
    assert.equal(actual.periodStart, "2026-10-09");
    assert.equal(actual.periodEnd, DAY);
    assert.equal(actual.inputs.probe, "checkout_flow");
  });
});

test("api actual is always null with reason no_probe_for_surface", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { storeId } = await seedOrgStore(c, orgId, "slo-api");
    const slo = await createSlo(c, orgId, { storeId, surface: "api", targetBps: 9990, windowDays: 30 });
    const actual = await computeSloActual(c, orgId, slo, { date: DAY });
    assert.equal(actual.actualBps, null);
    assert.equal(actual.sampleCount, 0);
    assert.equal(actual.reason, "no_probe_for_surface");
  });
});

test("checkout actual is paid orders / placed orders in the window", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "slo-checkout");
    const { variantId, quoteId } = await seedVariant(c, storeId, brandId, "slo-checkout");
    const slo = await createSlo(c, orgId, { storeId, surface: "checkout", targetBps: 9900, windowDays: 30 });
    for (let i = 0; i < 3; i += 1) {
      await seedOrder(c, { orgId, storeId, slug: `slo-checkout-paid-${i}`, variantId, quoteId, status: "paid" });
    }
    await seedOrder(c, { orgId, storeId, slug: "slo-checkout-placed", variantId, quoteId, status: "placed" });
    const actual = await computeSloActual(c, orgId, slo, { date: DAY });
    assert.equal(actual.actualBps, 7500);
    assert.equal(actual.sampleCount, 4);
    assert.deepEqual(actual.inputs, { paidOrders: 3, totalOrders: 4 });
  });
  // No orders at all: null with a named reason, never zero.
  const orgId2 = randomUUID();
  await runAsOrg(orgId2, async (c) => {
    const { storeId: storeId2 } = await seedOrgStore(c, orgId2, "slo-checkout-empty");
    const slo2 = await createSlo(c, orgId2, { storeId: storeId2, surface: "checkout", targetBps: 9900, windowDays: 30 });
    const empty = await computeSloActual(c, orgId2, slo2, { date: DAY });
    assert.equal(empty.actualBps, null);
    assert.equal(empty.reason, "no_orders_in_window");
  });
});

test("webhooks actual is sent / terminal outbox messages in the window", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await seedOrgStore(c, orgId, "slo-webhooks");
    const slo = await createSlo(c, orgId, { surface: "webhooks", targetBps: 9990, windowDays: 30 });
    for (let i = 0; i < 3; i += 1) await seedOutbox(c, orgId, "sent", TS);
    await seedOutbox(c, orgId, "failed", TS);
    await seedOutbox(c, orgId, "sent", "2026-09-01T10:00:00Z");
    await seedOutbox(c, orgId, "pending", TS);
    const actual = await computeSloActual(c, orgId, slo, { date: DAY });
    assert.equal(actual.actualBps, 7500);
    assert.equal(actual.sampleCount, 4, "pending rows are not terminal and are excluded; the old sent row is outside the window");
    assert.deepEqual(actual.inputs.sentMessages, 3);
  });
  // No terminal outbox rows: null with a named reason.
  const orgId2 = randomUUID();
  await runAsOrg(orgId2, async (c) => {
    await seedOrgStore(c, orgId2, "slo-webhooks-empty");
    const slo2 = await createSlo(c, orgId2, { surface: "webhooks", targetBps: 9990, windowDays: 30 });
    const empty = await computeSloActual(c, orgId2, slo2, { date: DAY });
    assert.equal(empty.actualBps, null);
    assert.equal(empty.reason, "no_outbox_messages_in_window");
  });
});

test("evaluate writes a measurement, opens a breach + alert + queued notification, and dedupes", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "slo-evaluate");
    const { variantId, quoteId } = await seedVariant(c, storeId, brandId, "slo-evaluate");
    for (let i = 0; i < 3; i += 1) {
      await seedOrder(c, { orgId, storeId, slug: `slo-evaluate-paid-${i}`, variantId, quoteId, status: "paid" });
    }
    await seedOrder(c, { orgId, storeId, slug: "slo-evaluate-placed", variantId, quoteId, status: "placed" });
    await createSlo(c, orgId, { storeId, surface: "checkout", targetBps: 9000, windowDays: 30 });
    await setAlertRoute(c, orgId, { severity: "critical", channel: "email", enabled: true });
    const first = await evaluateSlos(c, orgId, { date: DAY });
    assert.equal(first.measurements.length, 1);
    assert.equal(first.measurements[0].actualBps, 7500);
    assert.equal(first.measurements[0].budgetRemainingBps, -1500, "7500 - 9000: the budget is exhausted");
    assert.equal(first.measurements[0].sampleCount, 4);
    assert.equal(first.breaches.length, 1);
    assert.equal(first.breaches[0].status, "open");
    assert.equal(first.breaches[0].actualBps, 7500);
    assert.equal(first.breaches[0].targetBps, 9000);
    assert.equal(first.breaches[0].deduped, false);
    assert.equal(first.alerts.length, 1);
    assert.equal(first.alerts[0].severity, "critical");
    assert.match(first.alerts[0].trigger, /^slo_breach:/);
    assert.match(first.alerts[0].message, /7500/);
    assert.equal(first.notifications.length, 1);
    const { rows: [queued] } = await c.query("SELECT * FROM notifications WHERE org_id = $1", [orgId]);
    assert.equal(queued.status, "queued", "no provider is connected, so the row stays QUEUED");
    assert.equal(queued.provider, "email");
    assert.equal(queued.template, "ops_alert");
    assert.equal(queued.recipient, `org:${orgId}`);
    // Second evaluate: same measurement (upsert), same breach, no second alert or notification.
    const second = await evaluateSlos(c, orgId, { date: DAY });
    assert.equal(second.measurements.length, 1);
    assert.equal(second.measurements[0].id, first.measurements[0].id);
    assert.equal(second.breaches.length, 1);
    assert.equal(second.breaches[0].deduped, true);
    assert.equal(second.breaches[0].id, first.breaches[0].id);
    assert.equal(second.alerts.length, 0);
    assert.equal(second.notifications.length, 0);
    const { rows: alerts } = await c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1", [orgId]);
    assert.equal(alerts[0].n, 1);
    const { rows: notes } = await c.query("SELECT COUNT(*)::int AS n FROM notifications WHERE org_id = $1", [orgId]);
    assert.equal(notes[0].n, 1);
    const stored = await listSloMeasurements(c, orgId, {});
    assert.equal(stored.length, 1);
    assert.equal(stored[0].budgetRemainingBps, -1500);
  });
});

test("evaluate with a null actual writes a null measurement and opens nothing", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { storeId } = await seedOrgStore(c, orgId, "slo-evaluate-null");
    await createSlo(c, orgId, { storeId, surface: "api", targetBps: 9990, windowDays: 30 });
    await setAlertRoute(c, orgId, { severity: "critical", channel: "email", enabled: true });
    const result = await evaluateSlos(c, orgId, { date: DAY });
    assert.equal(result.measurements.length, 1);
    assert.equal(result.measurements[0].actualBps, null);
    assert.equal(result.measurements[0].budgetRemainingBps, null);
    assert.equal(result.measurements[0].notes.reason, "no_probe_for_surface");
    assert.equal(result.breaches.length, 0);
    assert.equal(result.alerts.length, 0);
    assert.equal(result.notifications.length, 0);
  });
});

test("evaluate skips disabled SLOs and sends no notification without an enabled route", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "slo-evaluate-disabled");
    const { variantId, quoteId } = await seedVariant(c, storeId, brandId, "slo-evaluate-disabled");
    await seedOrder(c, { orgId, storeId, slug: "slo-evaluate-disabled-0", variantId, quoteId, status: "placed" });
    await createSlo(c, orgId, { storeId, surface: "checkout", targetBps: 9000, windowDays: 30, enabled: false });
    const result = await evaluateSlos(c, orgId, { date: DAY });
    assert.equal(result.measurements.length, 0);
    assert.equal(result.breaches.length, 0);
    // Enabled SLO, breach, but no route at all: the alert is still recorded, nothing is queued.
    await createSlo(c, orgId, { storeId, surface: "checkout", targetBps: 9000, windowDays: 30, enabled: true });
    const second = await evaluateSlos(c, orgId, { date: DAY });
    assert.equal(second.breaches.length, 1);
    assert.equal(second.alerts.length, 1);
    assert.equal(second.notifications.length, 0);
    assert.equal(second.breaches[0].deduped, false);
  });
});

test("SLO breach transitions follow the state machine", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "slo-transitions");
    const { variantId, quoteId } = await seedVariant(c, storeId, brandId, "slo-transitions");
    await seedOrder(c, { orgId, storeId, slug: "slo-transitions-0", variantId, quoteId, status: "placed" });
    await createSlo(c, orgId, { storeId, surface: "checkout", targetBps: 9000, windowDays: 30 });
    const { breaches: [breach] } = await evaluateSlos(c, orgId, { date: DAY });
    const acked = await acknowledgeSloBreach(c, orgId, breach.id);
    assert.equal(acked.status, "acknowledged");
    const resolved = await resolveSloBreach(c, orgId, breach.id, { resolvedBy: "owner-1" });
    assert.equal(resolved.status, "resolved");
    assert.ok(resolved.resolvedAt !== null);
    assert.equal(resolved.resolvedBy, "owner-1");
    await assert.rejects(
      acknowledgeSloBreach(c, orgId, breach.id),
      (err) => err.code === "invalid_transition",
    );
    // A fresh breach can resolve straight from open.
    const { breaches: [second] } = await evaluateSlos(c, orgId, { date: DAY });
    assert.equal(second.deduped, false, "a resolved breach must not block a new one");
    const direct = await resolveSloBreach(c, orgId, second.id);
    assert.equal(direct.status, "resolved");
    await assert.rejects(
      resolveSloBreach(c, orgId, randomUUID()),
      (err) => err.code === "breach_not_found",
    );
    const open = await listSloBreaches(c, orgId, { storeId, status: "open" });
    assert.equal(open.length, 0);
    const all = await listSloBreaches(c, orgId, { sloId: breach.sloId });
    assert.equal(all.length, 2);
  });
});
