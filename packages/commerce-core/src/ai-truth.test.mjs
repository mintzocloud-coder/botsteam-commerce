import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import { importSettlementBatch } from "./settlements.mjs";
import { computeOrderMargin } from "./analytics.mjs";
import {
  computeDailyTruth,
  computeSupplierTruth,
  reconcileDay,
  listDailyTruth,
  listReconciliationRuns,
} from "./ai-truth.mjs";

// Real-Postgres tests for Enterprise P0 module 4: Financial Truth
// Engine. Rollups come from complete order margins only — a
// partial margin or a missing FX rate counts as unknown, never
// zero. Reconciliation compares the day's orders against the
// settlement batches, the ledger, and the ad metrics, and is
// 'reconciled' only when every delta is zero and nothing is
// unknown.

let ctx;
const provider = createTestProvider({ webhookSecret: "truth-test-secret" });
const BUYER = { email: "buyer@example.test", name: "Test Buyer" };
const today = new Date().toISOString().slice(0, 10);

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

async function seedStore(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', 'active') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { store, brand };
  });
}

// A paid order with a complete margin: cart → quote → checkout →
// capture → confirm → primary offer → settlement batch → margin.
// One unit, price 1999, freight 499, tax 10% of (1999 + 499) = 250,
// total 2748, realized margin 2748 − cost − 499 − 250 − 0.
async function seedPaidOrder(orgId, slug, { currency = "USD", price = 1999, cost = 1000, settle = true } = {}) {
  const { store, brand } = await seedStore(orgId, slug);
  const seeded = await runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, `${slug}-widget`, `${slug} Widget`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [product.id, `${slug}-SKU`, price, currency],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, $3, now(), now() + interval '1 hour') RETURNING id",
      [variant.id, price, currency],
    );
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, now() + interval '1 day') RETURNING id",
      [store.id, tokenHash(`${slug}-cart`), currency],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, $3, $4)", [cart.id, variant.id, price, currency]);
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, $2, now() + interval '1 hour') RETURNING id",
      [cart.id, currency],
    );
    await c.query(
      "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, $5)",
      [checkout.id, variant.id, quote.id, price, currency],
    );
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, $3)", [orgId, store.id, currency]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
    const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgId, `buyer-${slug}@example.test`, "Test Buyer"],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
       VALUES ($1, $2, $3, 'placed', $4, $5, $6, $7, $8, $9) RETURNING id`,
      [store.id, checkout.id, orderNumber, currency, customer.id, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id],
    );
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, $5)",
      [order.id, variant.id, quote.id, price, currency],
    );
    return { store, variant, order, orderNumber, totalMinor: priced.totalMinor };
  });
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId: seeded.order.id, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
  });
  let supplier;
  await runAsOrg(orgId, async (c) => {
    const { rows: [s] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `Test Supplier ${slug}`]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'SUP-TEE', 'Test T-Shirt') RETURNING id", [s.id]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, $3, $4, true)", [seeded.variant.id, sp.id, cost, currency]);
    supplier = s;
  });
  if (settle) {
    const from = new Date(Date.now() - 3600e3).toISOString();
    const to = new Date(Date.now() + 3600e3).toISOString();
    await runAsOrg(orgId, async (c) => {
      const batch = await provider.simulateSettlementBatch(c, { from, to, currency, batchId: `test_truth_${slug}` });
      await importSettlementBatch(c, orgId, batch);
    });
  }
  const margin = await runAsOrg(orgId, async (c) => computeOrderMargin(c, orgId, seeded.order.id));
  return { ...seeded, supplier, margin, providerIntentId: session.providerIntentId };
}

async function seedFxRate(base, quote, rate) {
  await ctx.app.query(
    "INSERT INTO fx_rates (base_currency, quote_currency, rate, valid_from, valid_until, source) VALUES ($1, $2, $3, now() - interval '1 hour', now() + interval '1 day', 'test') ON CONFLICT DO NOTHING",
    [base, quote, rate],
  );
}

async function seedLedgerRevenue(orgId, revenueMinor) {
  await runAsOrg(orgId, async (c) => {
    const { rows: [cash] } = await c.query("INSERT INTO ledger_accounts (org_id, code, name, account_type, currency) VALUES ($1, 'cash', 'Cash', 'asset', 'USD') RETURNING id", [orgId]);
    const { rows: [rev] } = await c.query("INSERT INTO ledger_accounts (org_id, code, name, account_type, currency) VALUES ($1, 'revenue', 'Revenue', 'revenue', 'USD') RETURNING id", [orgId]);
    const { rows: [journal] } = await c.query("INSERT INTO ledger_journals (org_id, reporting_currency, memo) VALUES ($1, 'USD', 'truth test') RETURNING id", [orgId]);
    await c.query("INSERT INTO ledger_entries (org_id, journal_id, account_id, entry_type, amount_minor, currency) VALUES ($1, $2, $3, 'debit', $4, 'USD')", [orgId, journal.id, cash.id, revenueMinor]);
    await c.query("INSERT INTO ledger_entries (org_id, journal_id, account_id, entry_type, amount_minor, currency) VALUES ($1, $2, $3, 'credit', $4, 'USD')", [orgId, journal.id, rev.id, revenueMinor]);
  });
}

test("truth: migration 0047 creates ai_daily_truth + ai_supplier_truth + ai_reconciliation_runs with RLS forced + 5 new machine rows (state total 841)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [["ai_daily_truth", "ai_supplier_truth", "ai_reconciliation_runs"]],
  );
  assert.equal(rows.length, 3, "all three tables must exist");
  const byTable = Object.fromEntries(rows.map((r) => [r.table_name, r.cols]));
  assert.equal(byTable.ai_daily_truth, "id,org_id,store_id,date,currency,revenue_minor,supplier_cost_minor,freight_minor,tax_minor,psp_fees_minor,refunds_minor,chargebacks_minor,ad_spend_minor,profit_minor,orders_count,unknowns_count,details,computed_at");
  assert.equal(byTable.ai_supplier_truth, "id,org_id,store_id,supplier_id,date,currency,revenue_minor,supplier_cost_minor,profit_minor,orders_count,unknowns_count,details,computed_at");
  assert.equal(byTable.ai_reconciliation_runs, "id,org_id,date,currency,status,orders_checked,orders_matched,orders_variance,variance_minor,details,created_at,updated_at");
  for (const table of ["ai_daily_truth", "ai_supplier_truth", "ai_reconciliation_runs"]) {
    const { rows: rls } = await ctx.app.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1", [table]);
    assert.equal(rls[0].relrowsecurity, true, `${table} RLS enabled`);
    assert.equal(rls[0].relforcerowsecurity, true, `${table} RLS forced`);
    const { rows: policies } = await ctx.app.query("SELECT policyname FROM pg_policies WHERE tablename = $1", [table]);
    assert.deepEqual(policies.map((r) => r.policyname), ["org_isolation"], `${table} policy`);
  }
  const { rows: machine } = await ctx.owner.query(
    "SELECT from_status, to_status FROM state_transitions WHERE entity = 'ai_reconciliation_runs' ORDER BY from_status NULLS FIRST, to_status",
  );
  assert.deepEqual(machine.map((r) => [r.from_status, r.to_status]), [
    [null, "running"], ["running", "failed"], ["running", "reconciled"], ["running", "variance"], ["variance", "reconciled"],
  ]);
  const { rows: total } = await ctx.owner.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total[0].n, 841, "271 + 5 (0047 truth: 5 ai_reconciliation_runs) = 353 + 8 (0049 multi-store part 2: 4 store_psp_configs + 4 store_policies) + 4 (0050 multi-store part 3: 4 store_marketing_budgets) + 29 (0051 B2B core: 5 companies + 4 price lists + 7 RFQs + 6 quotations + 7 POs) + 18 (0052 D2C extensions: 4 recommendations + 6 bundles + 5 subscriptions + 3 price rules) + 29 (0053 multi-vendor: 5 vendors + 5 vendor offers + 2 vendor commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders) + 3 (0054 strategy engine: 3 strategy_evaluations) + 5 (0055 ux delight: 5 ux_product_videos) + 30 (0056 p1 growth: 30 machine rows across 7 p1 entities) + 28 (0057 p2 growth: 6 brand_checks + 6 supplier_quality + 5 profit_allocations + 4 lab_scenarios + 7 tenants) + 22 (0058 agentic commerce: 7 agent_sessions + 6 checkout_sessions + 4 delegated_tokens + 5 order_webhooks) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("truth: daily rollup converts a EUR order at the pinned rate and counts a partial margin as unknown, never zero", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const usd = await seedPaidOrder(orgId, "truth-usd", { currency: "USD" });
  assert.equal(usd.margin.marginStatus, "complete");
  assert.equal(usd.margin.realizedMarginMinor, 999, "2748 − 1000 − 499 − 250 − 0 = 999");
  await seedFxRate("EUR", "USD", 1.2);
  const eur = await seedPaidOrder(orgId, "truth-eur", { currency: "EUR" });
  assert.equal(eur.margin.marginStatus, "complete");
  // Each seed lives in its own store, so the rollup is per store.
  const truthUsd = await runAsOrg(orgId, async (c) => computeDailyTruth(c, orgId, { storeId: usd.store.id, date: today, reportingCurrency: "USD" }));
  assert.equal(truthUsd.revenue_minor, 2748);
  assert.equal(truthUsd.supplier_cost_minor, 1000);
  assert.equal(truthUsd.freight_minor, 499);
  assert.equal(truthUsd.tax_minor, 250);
  assert.equal(truthUsd.profit_minor, 999);
  assert.equal(truthUsd.orders_count, 1);
  assert.equal(truthUsd.unknowns_count, 0);
  const truthEur = await runAsOrg(orgId, async (c) => computeDailyTruth(c, orgId, { storeId: eur.store.id, date: today, reportingCurrency: "USD" }));
  // EUR order converted at 1.20: revenue 2748 × 1.2 = 3298 (3297.6 rounds up),
  // cost 1200, freight 599 (598.8 rounds up), tax 300.
  assert.equal(truthEur.revenue_minor, 3298);
  assert.equal(truthEur.supplier_cost_minor, 1200);
  assert.equal(truthEur.freight_minor, 599);
  assert.equal(truthEur.tax_minor, 300);
  assert.equal(truthEur.profit_minor, 1199, "3298 − 1200 − 599 − 300");
  assert.equal(truthEur.orders_count, 1);
  assert.equal(truthEur.unknowns_count, 0);
  // A second store with a partial-margin order: the order is unknown.
  const org2 = randomUUID();
  const partial = await seedPaidOrder(org2, "truth-partial", { currency: "USD", settle: false });
  assert.equal(partial.margin.marginStatus, "partial", "no settlement line means the PSP fees are unknown");
  const truth2 = await runAsOrg(org2, async (c) => computeDailyTruth(c, org2, { storeId: partial.store.id, date: today, reportingCurrency: "USD" }));
  assert.equal(truth2.orders_count, 1);
  assert.equal(truth2.unknowns_count, 1);
  assert.equal(truth2.revenue_minor, 0, "a partial margin contributes nothing — never zero as a value");
  assert.equal(truth2.details.unknowns[0].reason, "margin is partial");
  // An EUR order with no FX rate is unknown too.
  const org3 = randomUUID();
  await ctx.app.query("DELETE FROM fx_rates WHERE base_currency = 'EUR' AND quote_currency = 'USD'");
  const noFx = await seedPaidOrder(org3, "truth-nofx", { currency: "EUR" });
  assert.equal(noFx.margin.marginStatus, "complete", "the margin itself is complete in EUR");
  const truth3 = await runAsOrg(org3, async (c) => computeDailyTruth(c, org3, { storeId: noFx.store.id, date: today, reportingCurrency: "USD" }));
  assert.equal(truth3.unknowns_count, 1);
  assert.equal(truth3.revenue_minor, 0);
  assert.match(truth3.details.unknowns[0].reason, /no pinned FX rate/);
  await seedFxRate("EUR", "USD", 1.2);
});

test("truth: supplier rollup attributes revenue and cost per supplier; freight, tax and fees stay store-level", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const a = await seedPaidOrder(orgId, "truth-sup-a", { currency: "USD", price: 1999, cost: 1000 });
  const b = await seedPaidOrder(orgId, "truth-sup-b", { currency: "USD", price: 2999, cost: 1100 });
  // Both orders live in different stores here (one seed per store) —
  // use the first store's supplier truth for its own order.
  const supplierA = await runAsOrg(orgId, async (c) => computeSupplierTruth(c, orgId, { storeId: a.store.id, supplierId: a.supplier.id, date: today, reportingCurrency: "USD" }));
  assert.equal(supplierA.revenue_minor, 1999);
  assert.equal(supplierA.supplier_cost_minor, 1000);
  assert.equal(supplierA.profit_minor, 999);
  assert.equal(supplierA.orders_count, 1);
  const supplierB = await runAsOrg(orgId, async (c) => computeSupplierTruth(c, orgId, { storeId: b.store.id, supplierId: b.supplier.id, date: today, reportingCurrency: "USD" }));
  assert.equal(supplierB.revenue_minor, 2999);
  assert.equal(supplierB.supplier_cost_minor, 1100);
  assert.equal(supplierB.profit_minor, 1899);
  // The store rollup carries the shared costs the supplier rows do not.
  const storeTruth = await runAsOrg(orgId, async (c) => computeDailyTruth(c, orgId, { storeId: a.store.id, date: today, reportingCurrency: "USD" }));
  assert.equal(storeTruth.profit_minor, 999, "store profit is the margin minus freight and tax, not the supplier profit alone");
  assert.equal(storeTruth.freight_minor, 499);
  assert.equal(storeTruth.tax_minor, 250);
});

test("truth: reconciliation is reconciled when orders, settlements, ledger and ads all agree", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const usd = await seedPaidOrder(orgId, "truth-rec-usd", { currency: "USD" });
  await seedFxRate("EUR", "USD", 1.2);
  const eur = await seedPaidOrder(orgId, "truth-rec-eur", { currency: "EUR" });
  // Ad spend on the day, in USD.
  await runAsOrg(orgId, async (c) => {
    const { rows: [campaign] } = await c.query("INSERT INTO ad_campaigns (org_id, store_id, platform, name, currency) VALUES ($1, $2, 'other', 'Truth Ads', 'USD') RETURNING id", [orgId, usd.store.id]);
    await c.query("INSERT INTO ad_metrics (org_id, store_id, campaign_id, metric_date, spend_minor, impressions, clicks, conversions, revenue_minor) VALUES ($1, $2, $3, $4, 500, 100, 10, 1, 0)", [orgId, usd.store.id, campaign.id, today]);
  });
  // Ledger revenue must equal orders revenue in USD: 2748 + 3298 = 6046.
  await seedLedgerRevenue(orgId, 6046);
  const run = await runAsOrg(orgId, async (c) => reconcileDay(c, orgId, { date: today, reportingCurrency: "USD" }));
  assert.equal(run.status, "reconciled");
  assert.equal(run.orders_checked, 2);
  assert.equal(run.orders_matched, 2);
  assert.equal(run.orders_variance, 0);
  assert.equal(run.variance_minor, 0);
  assert.deepEqual(run.details.missingSources, []);
  assert.equal(run.details.ads.spendMinor, 500);
  const truth = await runAsOrg(orgId, async (c) => listDailyTruth(c, orgId, {}));
  assert.equal(truth.length, 2, "one daily rollup row per store");
  const usdTruth = truth.find((r) => r.store_id === usd.store.id);
  assert.equal(usdTruth.profit_minor, 999 - 500, "ad spend is part of true profit");
  void eur;
});

test("truth: reconciliation is variance when the PSP report disagrees, and when a second source is missing", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const usd = await seedPaidOrder(orgId, "truth-var", { currency: "USD" });
  await seedLedgerRevenue(orgId, 2748);
  // Tamper with the PSP's report: the batch now claims 100 more captured.
  await runAsOrg(orgId, async (c) => c.query("UPDATE settlement_batches SET captured_minor = captured_minor + 100 WHERE org_id = $1", [orgId]));
  const run = await runAsOrg(orgId, async (c) => reconcileDay(c, orgId, { date: today, reportingCurrency: "USD" }));
  assert.equal(run.status, "variance");
  assert.equal(run.variance_minor, 100);
  assert.equal(run.details.deltas.revenueVsSettlements, -100);
  assert.equal(run.details.deltas.revenueVsLedger, 0, "the ledger still agrees — the variance is the PSP's");
  // No settlement batch and no ledger at all: variance with both sources named.
  const org2 = randomUUID();
  await seedPaidOrder(org2, "truth-missing", { currency: "USD", settle: false });
  const run2 = await runAsOrg(org2, async (c) => reconcileDay(c, org2, { date: today, reportingCurrency: "USD" }));
  assert.equal(run2.status, "variance");
  assert.deepEqual(run2.details.missingSources, ["settlements", "ledger"]);
  assert.equal(run2.orders_variance, 1, "the partial margin is an order in variance");
  void usd;
});

test("truth: RLS isolation hides another org's truth rows and runs", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const a = await seedPaidOrder(orgA, "truth-rls-a", { currency: "USD" });
  await seedPaidOrder(orgB, "truth-rls-b", { currency: "USD" });
  await runAsOrg(orgA, async (c) => computeDailyTruth(c, orgA, { storeId: a.store.id, date: today, reportingCurrency: "USD" }));
  const seenByB = await runAsOrg(orgB, async (c) => listDailyTruth(c, orgB, {}));
  assert.equal(seenByB.length, 0);
  const runsByB = await runAsOrg(orgB, async (c) => listReconciliationRuns(c, orgB, {}));
  assert.equal(runsByB.length, 0);
});
