// Real-Postgres tests for the Wave 0062 scheduler jobs
// (dunning_retry + promise_accuracy_recompute) plus the Wave
// 0063 retention jobs (abandoned_cart_mark, winback_send,
// replenishment_remind), registered in scheduler.mjs.
// The pre-existing scheduler.test.mjs now also asserts 11 jobs.
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_cx_c node --test packages/commerce-core/src/cx-scheduler-jobs.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { createPaymentSession } from "./order-capture.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import { recordPromisesForOrder } from "./cx-promises.mjs";
import { SCHEDULER_JOBS, runScheduler, listSchedulerRuns, listSchedulerJobs, setSchedulerJobEnabled } from "./scheduler.mjs";

let ctx;
const provider = createTestProvider({ webhookSecret: "cx-scheduler-test-secret" });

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

async function seedOrg(orgId, slug) {
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  });
}

async function seedStuckFailedPayment(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, `${slug}-product`, `${slug} Product`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-SKU`],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id",
      [variant.id],
    );
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, createHash("sha256").update(`${slug}-cart`).digest("hex")],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'USD')", [cart.id, variant.id]);
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
      [cart.id],
    );
    await c.query(
      "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')",
      [checkout.id, variant.id, quote.id],
    );
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
    const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgId, "buyer@example.test", "Test Buyer"],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
       VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8) RETURNING id`,
      [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, customer.id, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id],
    );
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')",
      [order.id, variant.id, quote.id],
    );
    return { orderId: order.id, storeId: store.id };
  });
}

test("scheduler: the two Wave 0062 jobs plus the three Wave 0063 jobs plus the two Wave 0064 jobs plus the six Wave 0065 jobs plus the five Wave 0066 jobs plus the four Wave 0067 jobs plus the one Wave 0069 job plus the one Wave 0072 job plus the one Wave 0073 job plus the one Wave 0068 job plus the two Wave 0074 jobs plus the one Wave 0075 job are registered, in order, after the six existing jobs", () => {
  assert.deepEqual(SCHEDULER_JOBS, [
    "notification_flush", "stale_outbox_probe", "subscription_charges",
    "profit_leakage_detect", "catalog_quality_recompute", "supplier_risk_score",
    "dunning_retry", "promise_accuracy_recompute",
    "abandoned_cart_mark", "winback_send", "replenishment_remind",
    "usage_metering_rollup", "saas_trial_expiry",
    "health_scoreboard", "lifecycle_recompute", "sentiment_recompute",
    "trend_recompute", "market_ranking_recompute", "returns_prevention_recompute",
    "slo_evaluate", "ops_alerting_scan", "dr_restore_drill", "outbox_relay", "retention_enforce",
    "preorder_capture_sweep", "b2b_collections_scan", "edi_document_poll", "substitute_expiry_sweep",
    "brain_cycle",
    "whatsapp_cart_recovery_sweep",
    "supplier_feed_refresh",
    "voice_suggestion_digest",
    "telegram_update_poll",
    "tracking_poll",
    "ndr_escalation_scan",
  ]);
});

test("scheduler: run-all runs thirty-five jobs and records thirty-five runs", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "run-all-0062");
  const results = await runAsOrg(orgId, (c) => runScheduler(c, orgId, { provider: provider }));
  assert.equal(results.length, 35, "one result per job");
  assert.deepEqual(results.map((r) => r.job), SCHEDULER_JOBS);
  for (const r of results) assert.equal(r.status, "succeeded", `${r.job} succeeds`);
  assert.deepEqual(results[6].outcome, { processed: 0, succeeded: 0, failed: 0, needsManualReview: 0, skippedMaxAttempts: 0, attempts: [] }, "no stuck payments, so dunning processes nothing");
  assert.deepEqual(results[7].outcome, { checked: 0, updated: 0, onTime: 0, late: 0 }, "no pending promises, so recompute flips nothing");
  assert.deepEqual(results[8].outcome, { marked: [], skippedDisabledStores: [] }, "no stores, so no carts marked abandoned");
  assert.deepEqual(results[9].outcome, { stores: 0, sent: [], skipped: [] }, "no stores, so no winback sent");
  assert.deepEqual(results[10].outcome, { sent: [], skipped: [] }, "no stores, so no replenishment reminders");
  assert.deepEqual(results[11].outcome, { tenants: 0, results: [] }, "no tenants, so no metering rollup");
  assert.deepEqual(results[12].outcome, { processed: 0, activated: [], cancelled: [], failed: [] }, "no lapsed trials, so no trial expiry");
  assert.deepEqual(results[13].outcome, { stores: [], scores: [], breaches: [] }, "no stores, so no health scores");
  assert.deepEqual(results[14].outcome, { stores: 0, results: [] }, "no stores, so no lifecycle recomputed");
  assert.equal(results[15].outcome.scored, 0, "no reviews, so no sentiment scored");
  assert.deepEqual(results[15].outcome.products, [], "no reviews, so no sentiment aggregates");
  assert.equal(results[16].outcome.stores, 0, "no stores, so no trend signals");
  assert.equal(results[16].outcome.signals, 0, "no stores, so no trend signals");
  assert.equal(results[17].outcome.products, 0, "no stores, so no market rankings");
  assert.equal(results[17].outcome.rankingCount, 0, "no stores, so no market rankings");
  assert.deepEqual(results[18].outcome, { stores: 0, results: [] }, "no stores, so no returns prevention recomputed");
  assert.deepEqual(results[24].outcome, { captured: [], failed: [] }, "no due preorder holds, so nothing captured");
  assert.deepEqual(results[25].outcome, { outcome: "ok", scanned: 0, opened: 0, updated: 0, paidButCaseOpen: 0, note: null }, "no overdue POs, so no collections cases");
  assert.equal(results[26].outcome.outcome, "no_partner_configured", "no EDI partner, so the poll writes nothing");
  assert.deepEqual(results[27].outcome, { expired: 0, ids: [] }, "no stale substitute proposals, so nothing expired");
  assert.equal(results[28].outcome.status, "done", "brain cycle completes with no opportunities to draft for");
  assert.equal(results[28].outcome.outcome.llmUsed, false, "no LLM configured, so no LLM used");
  assert.deepEqual(results[29].outcome, { sent: [], queued: [], skipped: [] }, "no stores, so no WhatsApp cart recovery queued");
  assert.deepEqual(results[30].outcome, { feeds: 0, refreshed: [], failed: [] }, "no supplier feeds, so nothing refreshed");
  assert.deepEqual(results[31].outcome, { suggestions: 0, notified: false }, "no spoken voice suggestions, so no digest queued");
  assert.deepEqual(results[32].outcome, { skipped: true, reason: "telegram_not_configured", processed: 0 }, "no Telegram bot, so the poll skips fail-closed");
  assert.deepEqual(results[33].outcome, { polled: 0, advanced: 0, skipped: [] }, "no shipments to poll, so nothing advances");
  assert.deepEqual(results[34].outcome, { escalated: [] }, "no overdue NDR cases, so nothing escalates");
  const runs = await runAsOrg(orgId, (c) => listSchedulerRuns(c, orgId, { limit: 100 }));
  assert.equal(runs.length, 35, "one run record per job");
  const jobs = await runAsOrg(orgId, (c) => listSchedulerJobs(c, orgId));
  assert.equal(jobs.length, 35);
  for (const job of jobs) assert.equal(job.enabled, true, "all thirty-five jobs enabled by default");
});

test("scheduler: dunning_retry run through runScheduler works a stuck failed payment", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { orderId } = await seedStuckFailedPayment(orgId, "sched-dunning");
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId, buyer: { email: "buyer@example.test", name: "Test Buyer" } });
  });
  await runAsOrg(orgId, async (c) => {
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "failed" });
  });
  const result = await runAsOrg(orgId, (c) => runScheduler(c, orgId, { job: "dunning_retry", provider }));
  assert.equal(result.job, "dunning_retry");
  assert.equal(result.status, "succeeded");
  assert.equal(result.outcome.processed, 1);
  assert.equal(result.outcome.succeeded, 1);
  const attempts = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT status FROM cx_dunning_attempts WHERE org_id = $1", [orgId]);
    return rows;
  });
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].status, "succeeded");
});

test("scheduler: promise_accuracy_recompute run through runScheduler flips a delivered promise", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "sched-promise", "Sched Promise Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'sched-promise-brand', 'Sched Promise Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, 'sched-promise-store', 'Sched Promise Store', 'USD', 'US') RETURNING id",
      [orgId, brand.id],
    );
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, 'Sched Supplier', 'test') RETURNING id", [orgId]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'sched-product', 'Sched Product', 'active') RETURNING id",
      [store.id, brand.id],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, 'SCHED-SKU', 1999, 'USD', 'active') RETURNING id",
      [product.id],
    );
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'SCHED-SUP', 'Sched Supply') RETURNING id", [supplier.id]);
    await c.query(
      "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, 1000, 'USD', 5, true)",
      [variant.id, sp.id],
    );
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, 'buyer@example.test', 'Test Buyer', 'active') RETURNING id",
      [orgId],
    );
    await c.query("INSERT INTO customer_addresses (customer_id, label, line1, city, country) VALUES ($1, 'shipping', '1 Test St', 'Testville', 'US')", [customer.id]);
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, createHash("sha256").update("sched-promise-cart").digest("hex")],
    );
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
      [cart.id],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, created_at) VALUES ($1, $2, $3, 'placed', 'USD', $4, '2026-11-02T10:00:00Z') RETURNING id",
      [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, customer.id],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id",
      [variant.id],
    );
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')",
      [order.id, variant.id, quote.id],
    );
    await recordPromisesForOrder(c, orgId, order.id);
    const { rows: [purchase] } = await c.query(
      "INSERT INTO supplier_purchases (order_id, supplier_id, cost_minor, currency) VALUES ($1, $2, 1000, 'USD') RETURNING id",
      [order.id, supplier.id],
    );
    const { rows: [fulfilment] } = await c.query(
      "INSERT INTO fulfillments (order_id, supplier_purchase_id, status) VALUES ($1, $2, 'pending') RETURNING id",
      [order.id, purchase.id],
    );
    await c.query("UPDATE fulfillments SET status = 'packed' WHERE id = $1", [fulfilment.id]);
    await c.query("UPDATE fulfillments SET status = 'shipped' WHERE id = $1", [fulfilment.id]);
    await c.query("UPDATE fulfillments SET status = 'delivered', delivered_at = $2 WHERE id = $1", [fulfilment.id, "2026-11-14T09:00:00Z"]);
    return { orderId: order.id };
  });
  const result = await runAsOrg(orgId, (c) => runScheduler(c, orgId, { job: "promise_accuracy_recompute" }));
  assert.equal(result.job, "promise_accuracy_recompute");
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.outcome, { checked: 1, updated: 1, onTime: 1, late: 0 });
  const outcome = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT outcome FROM cx_delivery_promises WHERE org_id = $1 AND order_id = $2", [orgId, seeded.orderId]);
    return row.outcome;
  });
  assert.equal(outcome, "on_time");
});

test("scheduler: a disabled Wave 0062 job is skipped and writes no run row", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "disabled-0062");
  await runAsOrg(orgId, (c) => setSchedulerJobEnabled(c, orgId, "dunning_retry", false));
  const result = await runAsOrg(orgId, (c) => runScheduler(c, orgId, { job: "dunning_retry", provider }));
  assert.equal(result.status, "skipped");
  assert.equal(result.runId, null);
  const runs = await runAsOrg(orgId, (c) => listSchedulerRuns(c, orgId, { job: "dunning_retry" }));
  assert.equal(runs.length, 0, "a skipped job writes no run row");
});
