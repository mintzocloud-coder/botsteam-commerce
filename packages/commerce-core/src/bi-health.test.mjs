// Real-Postgres tests for the Wave 0065 health-scoreboard engine
// (bi-health.mjs): composite scores from live probes, incidents,
// stale outbox/inbox and data-quality checks; KPI threshold CRUD;
// breach detection + dedup + alerts; breach transitions; unknown
// handling; the health_scoreboard scheduler job.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_b65a node --test packages/commerce-core/src/bi-health.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  computeHealthScore,
  listHealthScores,
  setKpiThreshold,
  listKpiThresholds,
  removeKpiThreshold,
  checkKpiBreaches,
  listKpiBreaches,
  acknowledgeBreach,
  resolveBreach,
  runHealthScoreboard,
} from "./bi-health.mjs";
import { createSlo } from "./reliability-slo.mjs";

let ctx;
let savedPspSecret;
const DAY = "2026-11-07";
const TS = "2026-11-07T10:00:00Z";

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  savedPspSecret = process.env.PSP_TEST_WEBHOOK_SECRET;
  process.env.PSP_TEST_WEBHOOK_SECRET = "test-secret-for-health";
});
test.after(async () => {
  if (savedPspSecret === undefined) delete process.env.PSP_TEST_WEBHOOK_SECRET;
  else process.env.PSP_TEST_WEBHOOK_SECRET = savedPspSecret;
  if (ctx) await teardownTestDb(ctx);
});

function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

async function seedOrgStore(client, orgId, slug, { active = true } = {}) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query(
    "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}-brand`, `${slug} Brand`],
  );
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', $5) RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`, active ? "active" : "draft"],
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

// Everything the seven probes need to pass: an active store with a
// priced variant + shipping rule (checkout), a fresh inventory sync
// (supplier sync), a recent matched settlement batch (settlement
// import), the PSP test secret (psp connectivity, set in before),
// and an empty webhook inbox / job queue / stuck-payment set.
async function seedGreenStore(client, orgId, storeId, variantId) {
  await client.query(
    "INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 500, 'USD')",
    [orgId, storeId],
  );
  await client.query(
    "INSERT INTO inventory_records (org_id, variant_id, available_quantity, last_synced_at) VALUES ($1, $2, 10, now())",
    [orgId, variantId],
  );
  await client.query(
    `INSERT INTO settlement_batches (org_id, provider, batch_id, range_start, range_end, currency, captured_minor, refunded_minor, fees_minor, payout_minor, settlement_count, status)
     VALUES ($1, 'test', $2, now() - interval '1 day', now(), 'USD', 0, 0, 0, 0, 0, 'matched')`,
    [orgId, `batch-${randomUUID()}`],
  );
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
  // Orders are born 'placed' (the state-machine trigger enforces
  // it); walk to the wanted status afterwards.
  if (status !== "placed") {
    await client.query("UPDATE merchant_orders SET status = $1 WHERE id = $2", [status, order.id]);
  }
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')",
    [order.id, variantId, quoteId, qty, unitPrice],
  );
  return order.id;
}

async function seedSucceededIntent(client, orderId, totalMinor = 10000) {
  const { rows: [intent] } = await client.query(
    "INSERT INTO payment_intents (order_id, provider, amount_minor, currency, status) VALUES ($1, 'stripe', $2, 'USD', 'created') RETURNING id",
    [orderId, totalMinor],
  );
  await client.query("UPDATE payment_intents SET status = 'processing' WHERE id = $1", [intent.id]);
  await client.query("UPDATE payment_intents SET status = 'succeeded' WHERE id = $1", [intent.id]);
  return intent.id;
}

async function seedSucceededRefund(client, orderId, intentId, amountMinor = 10000) {
  const { rows: [refund] } = await client.query(
    "INSERT INTO refunds (order_id, payment_intent_id, amount_minor, currency, status, provider_refund_id, created_at, updated_at) VALUES ($1, $2, $3, 'USD', 'pending', $4, $5, $5) RETURNING id",
    [orderId, intentId, amountMinor, `re_${randomUUID()}`, TS],
  );
  await client.query("UPDATE refunds SET status = 'succeeded' WHERE id = $1", [refund.id]);
  return refund.id;
}

test("all-green store scores 100 with every input named", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "health-green");
    const { variantId } = await seedVariant(c, storeId, brandId, "health-green");
    await seedGreenStore(c, orgId, storeId, variantId);
    const result = await computeHealthScore(c, orgId, { storeId, date: DAY });
    assert.equal(result.score, 100);
    assert.equal(result.scoreDate, DAY);
    assert.equal(result.components.probes.passed, 7);
    assert.deepEqual(result.components.probes.failed, []);
    assert.equal(result.components.incidents.openCount, 0);
    assert.equal(result.components.stale.staleOutboxPending, 0);
    assert.equal(result.components.stale.unappliedPaymentEvents, 0);
    assert.equal(result.components.dataQuality.breaches, 0);
    assert.deepEqual(result.unknowns, []);
    // Upsert: a second run for the same day updates, never duplicates.
    await computeHealthScore(c, orgId, { storeId, date: DAY });
    const rows = await listHealthScores(c, orgId, { storeId });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].score, 100);
  });
});

// Wave 0066: SLO compliance is a named input to the health score —
// a breaching SLO deducts 5 (cap 10); an unmeasured SLO is unknown.
test("health: a breaching SLO deducts 5 as a named slo input", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "health-slo");
    const { variantId } = await seedVariant(c, storeId, brandId, "health-slo");
    await seedGreenStore(c, orgId, storeId, variantId);
    const slo = await createSlo(c, orgId, { storeId, surface: "checkout", targetBps: 9990 });
    await c.query(
      `INSERT INTO reliability_slo_measurements (org_id, store_id, slo_id, period_start, period_end, actual_bps, budget_remaining_bps, sample_count, notes)
       VALUES ($1, $2, $3, $4::date, $4::date, 9500, -490, 4, '{}'::jsonb)`,
      [orgId, storeId, slo.id, DAY],
    );
    const result = await computeHealthScore(c, orgId, { storeId, date: DAY });
    assert.equal(result.score, 95, "100 minus the 5-point SLO deduction");
    assert.equal(result.components.slo.sloCount, 1);
    assert.equal(result.components.slo.breaching, 1);
    assert.deepEqual(result.components.slo.breachingSurfaces, ["checkout"]);
    assert.equal(result.components.deductions.slo, 5);
    assert.deepEqual(result.unknowns, [], "a measured SLO is known, never unknown");
  });
});

test("health: an enabled but unmeasured SLO is unknown, not a pass", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "health-slo-unknown");
    const { variantId } = await seedVariant(c, storeId, brandId, "health-slo-unknown");
    await seedGreenStore(c, orgId, storeId, variantId);
    await createSlo(c, orgId, { storeId, surface: "api", targetBps: 9990 });
    const result = await computeHealthScore(c, orgId, { storeId, date: DAY });
    assert.equal(result.score, 100, "unmeasured SLOs deduct nothing");
    assert.equal(result.components.slo.sloCount, 1);
    assert.equal(result.components.slo.unmeasured, 1);
    assert.equal(result.components.deductions.slo, 0);
    assert.equal(result.unknowns.length, 1);
    assert.equal(result.unknowns[0].component, "slo");
    assert.equal(result.unknowns[0].reason, "slo_unmeasured");
  });
});

test("bare store scores below 100 and names the failing probes", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { storeId } = await seedOrgStore(c, orgId, "health-bare", { active: false });
    const result = await computeHealthScore(c, orgId, { storeId, date: DAY });
    assert.ok(result.score < 100, `expected a failing score, got ${result.score}`);
    assert.ok(result.components.probes.failed.includes("checkout_flow"));
    assert.ok(result.components.probes.failed.includes("supplier_sync"));
    assert.ok(result.components.probes.failed.includes("settlement_import"));
    assert.ok(result.components.incidents.openCount > 0);
    assert.equal(result.components.incidents.worstSeverity, "critical");
    // The failing probes opened real incidents.
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM ai_incidents WHERE org_id = $1 AND status IN ('open','investigating','recovering','failed')", [orgId]);
    assert.ok(rows[0].n > 0);
  });
});

test("stale outbox and a data-quality breach lower the score", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "health-stale");
    const { variantId } = await seedVariant(c, storeId, brandId, "health-stale");
    await seedGreenStore(c, orgId, storeId, variantId);
    // A pending outbox message older than an hour + an unresolved
    // settlement variance (a data-quality breach).
    await c.query(
      "INSERT INTO outbox_messages (org_id, destination, event_type, payload, idempotency_key, status, created_at) VALUES ($1, 'test', 'order.placed', '{}'::jsonb, $2, 'pending', now() - interval '2 hours')",
      [orgId, `key-${randomUUID()}`],
    );
    await c.query(
      `INSERT INTO settlement_batches (org_id, provider, batch_id, range_start, range_end, currency, captured_minor, refunded_minor, fees_minor, payout_minor, settlement_count, status, created_at)
       VALUES ($1, 'test', $2, now() - interval '1 day', now(), 'USD', 0, 0, 0, 0, 0, 'variance', now() - interval '2 hours')`,
      [orgId, `batch-${randomUUID()}`],
    );
    const result = await computeHealthScore(c, orgId, { storeId, date: DAY });
    assert.ok(result.score < 100, `expected a lowered score, got ${result.score}`);
    assert.ok(result.components.stale.staleOutboxPending >= 1);
    assert.ok(result.components.dataQuality.breaches >= 1);
  });
});

test("KPI threshold CRUD with Zod validation", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { storeId } = await seedOrgStore(c, orgId, "health-thresholds");
    const created = await setKpiThreshold(c, orgId, { storeId, kpi: "refund_rate_bps", thresholdValue: 500, comparison: "gt" });
    assert.equal(created.thresholdValue, 500);
    assert.equal(created.comparison, "gt");
    // Upsert: setting again replaces the value, never duplicates.
    const updated = await setKpiThreshold(c, orgId, { storeId, kpi: "refund_rate_bps", thresholdValue: 800, comparison: "gt" });
    assert.equal(updated.id, created.id);
    assert.equal(updated.thresholdValue, 800);
    // Org-wide threshold (storeId null) uses the KPI's default comparison.
    const orgWide = await setKpiThreshold(c, orgId, { kpi: "ad_roas_bps", thresholdValue: 10000 });
    assert.equal(orgWide.storeId, null);
    assert.equal(orgWide.comparison, "lt");
    const listed = await listKpiThresholds(c, orgId, { storeId });
    assert.equal(listed.length, 2);
    await assert.rejects(
      setKpiThreshold(c, orgId, { storeId, kpi: "not_a_kpi", thresholdValue: 1, comparison: "gt" }),
      (err) => err.issues?.[0]?.path?.includes("kpi") === true,
    );
    await assert.rejects(
      setKpiThreshold(c, orgId, { storeId, kpi: "refund_rate_bps", thresholdValue: 1, comparison: "sideways" }),
      (err) => err.issues?.[0]?.path?.includes("comparison") === true,
    );
    await assert.rejects(
      setKpiThreshold(c, orgId, { storeId: randomUUID(), kpi: "refund_rate_bps", thresholdValue: 1, comparison: "gt" }),
      (err) => err.code === "invalid_store",
    );
    const removed = await removeKpiThreshold(c, orgId, { storeId, kpi: "refund_rate_bps" });
    assert.equal(removed.kpi, "refund_rate_bps");
    await assert.rejects(
      removeKpiThreshold(c, orgId, { storeId, kpi: "refund_rate_bps" }),
      (err) => err.code === "threshold_not_found",
    );
  });
});

test("refund breach is recorded once, deduped while open, and fires one alert", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "health-breach");
    const { variantId, quoteId } = await seedVariant(c, storeId, brandId, "health-breach");
    // 10 paid orders on the day, 2 of them refunded: 2000 bps.
    for (let i = 0; i < 10; i += 1) {
      const orderId = await seedOrder(c, { orgId, storeId, slug: `health-breach-${i}`, variantId, quoteId });
      const intentId = await seedSucceededIntent(c, orderId);
      if (i < 2) await seedSucceededRefund(c, orderId, intentId);
    }
    await setKpiThreshold(c, orgId, { storeId, kpi: "refund_rate_bps", thresholdValue: 1000, comparison: "gt" });
    const first = await checkKpiBreaches(c, orgId, { storeId, date: DAY });
    assert.equal(first.breaches.length, 1);
    assert.equal(first.breaches[0].kpi, "refund_rate_bps");
    assert.equal(first.breaches[0].actualValue, 2000);
    assert.equal(first.breaches[0].thresholdValue, 1000);
    assert.equal(first.breaches[0].status, "open");
    assert.equal(first.breaches[0].deduped, false);
    assert.equal(first.alerts.length, 1);
    assert.match(first.alerts[0].trigger, /kpi_breach:refund_rate_bps/);
    assert.match(first.alerts[0].message, /2000/);
    // checkKpiBreaches reports the recorded score (null before any
    // score exists for the day).
    assert.equal(first.score, null);
    // Second check: same open breach, deduped, no second alert.
    const second = await checkKpiBreaches(c, orgId, { storeId, date: DAY });
    assert.equal(second.breaches.length, 1);
    assert.equal(second.breaches[0].deduped, true);
    assert.equal(second.breaches[0].id, first.breaches[0].id);
    assert.equal(second.alerts.length, 0);
    const open = await listKpiBreaches(c, orgId, { storeId, status: "open" });
    assert.equal(open.length, 1);
    // After scoring, checkKpiBreaches reports the score.
    await computeHealthScore(c, orgId, { storeId, date: DAY });
    const third = await checkKpiBreaches(c, orgId, { storeId, date: DAY });
    assert.equal(typeof third.score, "number");
  });
});

test("breach transitions follow the state machine", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "health-transitions");
    const { variantId, quoteId } = await seedVariant(c, storeId, brandId, "health-transitions");
    // 1 paid order, refunded: 10000 bps — breaches any sane floor.
    const orderId = await seedOrder(c, { orgId, storeId, slug: "health-transitions-0", variantId, quoteId });
    const intentId = await seedSucceededIntent(c, orderId);
    await seedSucceededRefund(c, orderId, intentId);
    await setKpiThreshold(c, orgId, { storeId, kpi: "refund_rate_bps", thresholdValue: 100, comparison: "gt" });
    const { breaches: [breach] } = await checkKpiBreaches(c, orgId, { storeId, date: DAY });
    const acked = await acknowledgeBreach(c, orgId, breach.id);
    assert.equal(acked.status, "acknowledged");
    const resolved = await resolveBreach(c, orgId, breach.id, { resolvedBy: "owner-1" });
    assert.equal(resolved.status, "resolved");
    assert.ok(resolved.resolvedAt !== null);
    assert.equal(resolved.resolvedBy, "owner-1");
    // A resolved breach cannot go back to acknowledged.
    await assert.rejects(
      acknowledgeBreach(c, orgId, breach.id),
      (err) => err.code === "invalid_transition",
    );
    // A fresh breach can resolve straight from open.
    const { breaches: [second] } = await checkKpiBreaches(c, orgId, { storeId, date: DAY });
    assert.equal(second.deduped, false, "a resolved breach must not block a new one");
    const direct = await resolveBreach(c, orgId, second.id);
    assert.equal(direct.status, "resolved");
    await assert.rejects(
      resolveBreach(c, orgId, randomUUID()),
      (err) => err.code === "breach_not_found",
    );
  });
});

test("unknown KPI actuals stay null with a named reason, never a breach", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { storeId } = await seedOrgStore(c, orgId, "health-unknown");
    // No orders at all: refund rate has no denominator.
    await setKpiThreshold(c, orgId, { storeId, kpi: "refund_rate_bps", thresholdValue: 1, comparison: "gt" });
    // No campaigns: ROAS has no source.
    await setKpiThreshold(c, orgId, { storeId, kpi: "ad_roas_bps", thresholdValue: 10000, comparison: "lt" });
    const result = await checkKpiBreaches(c, orgId, { storeId, date: DAY });
    assert.equal(result.breaches.length, 0);
    assert.equal(result.alerts.length, 0);
    const reasons = Object.fromEntries(result.unknowns.map((u) => [u.kpi, u.reason]));
    assert.equal(reasons.refund_rate_bps, "no_denominator");
    assert.equal(reasons.ad_roas_bps, "no_campaigns");
    // stockout_count is a real zero with no warnings and no stock.
    await setKpiThreshold(c, orgId, { storeId, kpi: "stockout_count", thresholdValue: 0, comparison: "gt" });
    const second = await checkKpiBreaches(c, orgId, { storeId, date: DAY });
    assert.equal(second.breaches.length, 0, "a zero stockout count does not breach a >0 threshold");
  });
});

test("stockout count counts open warnings plus zero-stock variants", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "health-stockout");
    const { variantId } = await seedVariant(c, storeId, brandId, "health-stockout");
    await c.query(
      "INSERT INTO inventory_records (org_id, variant_id, available_quantity, last_synced_at) VALUES ($1, $2, 0, now())",
      [orgId, variantId],
    );
    await c.query(
      "INSERT INTO p1_stockout_warnings (org_id, store_id, variant_id, days_of_cover, lead_time_days) VALUES ($1, $2, $3, 2, 5)",
      [orgId, storeId, variantId],
    );
    await setKpiThreshold(c, orgId, { storeId, kpi: "stockout_count", thresholdValue: 1, comparison: "gt" });
    const result = await checkKpiBreaches(c, orgId, { storeId, date: DAY });
    assert.equal(result.breaches.length, 1);
    assert.equal(result.breaches[0].actualValue, 2);
  });
});

test("failed-payment and cancellation rates breach from real rows", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, "health-rates");
    const { variantId, quoteId } = await seedVariant(c, storeId, brandId, "health-rates");
    // 4 orders: 1 failed intent, 1 cancelled order.
    for (let i = 0; i < 4; i += 1) {
      const status = i === 3 ? "cancelled" : "paid";
      const orderId = await seedOrder(c, { orgId, storeId, slug: `health-rates-${i}`, variantId, quoteId, status });
      const { rows: [intent] } = await c.query(
        "INSERT INTO payment_intents (order_id, provider, amount_minor, currency, status, created_at) VALUES ($1, 'stripe', 10000, 'USD', 'created', $2) RETURNING id",
        [orderId, TS],
      );
      await c.query("UPDATE payment_intents SET status = $1 WHERE id = $2", [i === 0 ? "failed" : "processing", intent.id]);
      if (i !== 0) await c.query("UPDATE payment_intents SET status = 'succeeded' WHERE id = $1", [intent.id]);
    }
    await setKpiThreshold(c, orgId, { storeId, kpi: "failed_payment_rate_bps", thresholdValue: 2000, comparison: "gt" });
    await setKpiThreshold(c, orgId, { storeId, kpi: "order_cancellation_rate_bps", thresholdValue: 2000, comparison: "gt" });
    const result = await checkKpiBreaches(c, orgId, { storeId, date: DAY });
    const byKpi = Object.fromEntries(result.breaches.map((b) => [b.kpi, b.actualValue]));
    assert.equal(byKpi.failed_payment_rate_bps, 2500);
    assert.equal(byKpi.order_cancellation_rate_bps, 2500);
  });
});

test("runHealthScoreboard scores every store in the org", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    const first = await seedOrgStore(c, orgId, "health-board-a");
    const second = await seedOrgStore(c, orgId, "health-board-b");
    const { variantId: v1 } = await seedVariant(c, first.storeId, first.brandId, "health-board-a");
    await seedGreenStore(c, orgId, first.storeId, v1);
    const result = await runHealthScoreboard(c, orgId, { date: DAY });
    assert.deepEqual([...result.stores].sort(), [first.storeId, second.storeId].sort());
    assert.equal(result.scores.length, 2);
    assert.equal(result.scores.find((s) => s.storeId === first.storeId).score, 100);
    assert.ok(result.scores.find((s) => s.storeId === second.storeId).score < 100);
    assert.ok(Array.isArray(result.breaches));
    // One store only, when asked.
    const single = await runHealthScoreboard(c, orgId, { storeId: first.storeId, date: DAY });
    assert.deepEqual(single.stores, [first.storeId]);
    assert.equal(single.scores.length, 1);
    await assert.rejects(
      runHealthScoreboard(c, orgId, { date: "not-a-date" }),
      (err) => err.code === "invalid_date",
    );
  });
});
