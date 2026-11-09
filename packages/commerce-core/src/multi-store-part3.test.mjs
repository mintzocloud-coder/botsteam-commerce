import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  createStoreBudget,
  activateStoreBudget,
  pauseStoreBudget,
  getStoreBudgetSpend,
  checkStoreBudget,
  assertStoreBudget,
  verifyCustomerIsolation,
  getCrossStoreIntelligence,
  getStoreFinanceSummary,
} from "./multi-store-part3.mjs";
import { getStore } from "./multi-store.mjs";

// Real-Postgres tests for the Multi-Store Engine, part 3:
// per-store marketing budgets + customer-isolation probes +
// per-store finances (Truth Engine, reused) + cross-store AI
// decision intelligence.

let ctx;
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

async function seedStore(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, `${slug}-org`, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return store;
  });
}

async function seedAdSpend(orgId, storeId, spendMinor, metricDate = new Date().toISOString().slice(0, 10)) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [campaign] } = await c.query(
      "INSERT INTO ad_campaigns (org_id, store_id, platform, name, status, currency) VALUES ($1, $2, 'other', $3, 'active', 'USD') RETURNING id",
      [orgId, storeId, `Spend ${spendMinor}`],
    );
    await c.query(
      "INSERT INTO ad_metrics (org_id, store_id, campaign_id, metric_date, spend_minor, source) VALUES ($1, $2, $3, $4, $5, 'test')",
      [orgId, storeId, campaign.id, metricDate, spendMinor],
    );
    return campaign.id;
  });
}

test("multi-store part 3: migration 0050 creates the two tables with RLS forced + 4 new machine rows (state total 841)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [["store_marketing_budgets", "store_isolation_probes"]],
  );
  assert.equal(rows.length, 2, "both tables must exist");
  const byTable = Object.fromEntries(rows.map((r) => [r.table_name, r.cols]));
  assert.equal(byTable.store_marketing_budgets, "id,org_id,store_id,channel,cap_minor,period,status,created_at,updated_at");
  assert.equal(byTable.store_isolation_probes, "id,org_id,store_id,other_store_id,result,evidence,created_at");
  for (const table of ["store_marketing_budgets", "store_isolation_probes"]) {
    const { rows: rls } = await ctx.app.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1", [table]);
    assert.equal(rls[0].relrowsecurity, true, `${table} RLS enabled`);
    assert.equal(rls[0].relforcerowsecurity, true, `${table} RLS forced`);
  }
  const { rows: machine } = await ctx.owner.query(
    "SELECT entity, from_status, to_status FROM state_transitions WHERE entity = 'store_marketing_budgets' ORDER BY from_status NULLS FIRST, to_status",
  );
  assert.equal(machine.length, 4, "NULL→draft, draft→active, active→paused, paused→active");
  const { rows: total } = await ctx.owner.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total[0].n, 841, "302 + 4 (0050 multi-store part 3) + 29 (0051 B2B core) + 18 (0052 D2C extensions) + 29 (0053 multi-vendor) + 3 (0054 strategy engine) + 5 (0055 ux delight) + 30 (0056 p1 growth) + 28 (0057 p2 growth) + 22 (0058 agentic commerce) + 22 (0059 ads hub) + 10 (0060 notifications) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) = 755 + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("multi-store part 3: budgets cap real ad spend, and an over-cap launch is refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const store = await seedStore(orgId, "ms-budget");
  await assert.rejects(
    runAsOrg(orgId, async (c) => createStoreBudget(c, orgId, store.id, { channel: "ads", capMinor: -1, period: "monthly" })),
    (err) => err.code === "invalid_budget_cap",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => createStoreBudget(c, orgId, store.id, { channel: "billboards", capMinor: 1000, period: "monthly" })),
    (err) => err.code === "invalid_budget_channel",
  );
  const budget = await runAsOrg(orgId, async (c) => createStoreBudget(c, orgId, store.id, { channel: "ads", capMinor: 10000, period: "monthly" }));
  assert.equal(budget.status, "draft");
  // No active budget yet: a launch passes.
  await runAsOrg(orgId, async (c) => assertStoreBudget(c, orgId, store.id, "ads"));
  const active = await runAsOrg(orgId, async (c) => activateStoreBudget(c, orgId, budget.id));
  assert.equal(active.status, "active");
  // 6,000 spent of a 10,000 cap: within cap, 4,000 left.
  await seedAdSpend(orgId, store.id, 6000);
  const within = await runAsOrg(orgId, async (c) => checkStoreBudget(c, orgId, store.id, budget.id));
  assert.equal(within.spentMinor, 6000);
  assert.equal(within.withinCap, true);
  assert.equal(within.remainingMinor, 4000);
  await runAsOrg(orgId, async (c) => assertStoreBudget(c, orgId, store.id, "ads"));
  // Another 5,000 spent: 11,000 over the 10,000 cap.
  await seedAdSpend(orgId, store.id, 5000);
  const over = await runAsOrg(orgId, async (c) => checkStoreBudget(c, orgId, store.id, budget.id));
  assert.equal(over.spentMinor, 11000);
  assert.equal(over.withinCap, false);
  assert.equal(over.overByMinor, 1000);
  await assert.rejects(
    runAsOrg(orgId, async (c) => assertStoreBudget(c, orgId, store.id, "ads")),
    (err) => err.code === "store_budget_exceeded",
    "an over-cap launch is refused, not warned",
  );
  // Pausing the budget lifts the gate.
  await runAsOrg(orgId, async (c) => pauseStoreBudget(c, orgId, budget.id));
  await runAsOrg(orgId, async (c) => assertStoreBudget(c, orgId, store.id, "ads"));
  // A channel with no spend source never blocks and never claims zero.
  const influencer = await runAsOrg(orgId, async (c) => createStoreBudget(c, orgId, store.id, { channel: "influencer", capMinor: 1000, period: "monthly" }));
  await runAsOrg(orgId, async (c) => activateStoreBudget(c, orgId, influencer.id));
  const unknown = await runAsOrg(orgId, async (c) => checkStoreBudget(c, orgId, store.id, influencer.id));
  assert.equal(unknown.spentMinor, null);
  assert.equal(unknown.withinCap, null);
  await runAsOrg(orgId, async (c) => assertStoreBudget(c, orgId, store.id, "influencer"));
});

test("multi-store part 3: the isolation probe proves a session resolves to one store and never the other, and leaves nothing behind", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const storeA = await seedStore(orgId, "ms-iso-a");
  const storeB = await seedStore(orgId, "ms-iso-b");
  const probe = await runAsOrg(orgId, async (c) => verifyCustomerIsolation(c, orgId, storeA.id, storeB.id));
  assert.equal(probe.result, "pass");
  assert.equal(probe.evidence.resolvesToStoreA, true);
  assert.equal(probe.evidence.ordersInStoreB, 0);
  assert.equal(probe.evidence.ordersInStoreA, 0);
  // The probe cleaned up after itself.
  const { rows: [left] } = await runAsOrg(orgId, async (c) => {
    const r = await c.query("SELECT COUNT(*)::int AS n FROM customers WHERE email LIKE 'isolation-probe-%@example.test'", []);
    return r;
  });
  assert.equal(left.n, 0, "no probe customer is left in the store");
  await assert.rejects(
    runAsOrg(orgId, async (c) => verifyCustomerIsolation(c, orgId, storeA.id, storeA.id)),
    (err) => err.code === "isolation_same_store",
  );
});

test("multi-store part 3: cross-store intelligence ranks by real profit and never invents a number for an unknown store", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const rich = await seedStore(orgId, "ms-int-rich");
  const poor = await seedStore(orgId, "ms-int-poor");
  const unknownStore = await seedStore(orgId, "ms-int-unknown");
  // Real Truth rollups for two stores (seeded directly — the
  // Truth Engine computes these from orders; the intelligence
  // reads what the engine wrote).
  await runAsOrg(orgId, async (c) => {
    await c.query(
      "INSERT INTO ai_daily_truth (org_id, store_id, date, currency, revenue_minor, profit_minor, orders_count, unknowns_count) VALUES ($1, $2, CURRENT_DATE, 'USD', 50000, 20000, 10, 0)",
      [orgId, rich.id],
    );
    await c.query(
      "INSERT INTO ai_daily_truth (org_id, store_id, date, currency, revenue_minor, profit_minor, orders_count, unknowns_count) VALUES ($1, $2, CURRENT_DATE, 'USD', 10000, 2000, 2, 0)",
      [orgId, poor.id],
    );
    await c.query(
      "INSERT INTO ai_incidents (org_id, store_id, probe, severity, status, title) VALUES ($1, $2, 'store_qa', 'high', 'open', 'Poor store QA failed')",
      [orgId, poor.id],
    );
    await c.query("INSERT INTO store_qa_runs (org_id, store_id, status, checks) VALUES ($1, $2, 'pass', '[]'::jsonb)", [orgId, rich.id]);
  });
  const intel = await runAsOrg(orgId, async (c) => getCrossStoreIntelligence(c, orgId));
  const bySlug = Object.fromEntries(intel.stores.map((e) => [e.slug, e]));
  assert.equal(bySlug["ms-int-rich-store"].latestProfitMinor, 20000);
  assert.equal(bySlug["ms-int-poor-store"].latestProfitMinor, 2000);
  assert.equal(bySlug["ms-int-unknown-store"].latestProfitMinor, null, "a store with no rollup is unknown, never zero");
  assert.deepEqual(intel.ranked.slice(0, 2), [rich.id, poor.id], "ranked by profit, richest first");
  assert.ok(intel.unknown.includes(unknownStore.id));
  assert.equal(intel.recommendation.invest.storeId, rich.id, "invest in the top-profit store with a passing QA and no open incidents");
  assert.equal(intel.recommendation.attention.storeId, poor.id, "the store with the open incident needs attention");
  assert.equal(bySlug["ms-int-poor-store"].openIncidents, 1);
});

test("multi-store part 3: the per-store finance summary reuses the Truth Engine's rows", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const store = await seedStore(orgId, "ms-finance");
  await runAsOrg(orgId, async (c) => {
    await c.query(
      "INSERT INTO ai_daily_truth (org_id, store_id, date, currency, revenue_minor, profit_minor, orders_count, unknowns_count) VALUES ($1, $2, CURRENT_DATE, 'USD', 30000, 12000, 5, 0)",
      [orgId, store.id],
    );
    await c.query(
      "INSERT INTO ai_reconciliation_runs (org_id, date, currency, status, orders_checked, orders_matched, orders_variance, variance_minor) VALUES ($1, CURRENT_DATE, 'USD', 'reconciled', 5, 5, 0, 0)",
      [orgId],
    );
  });
  const summary = await runAsOrg(orgId, async (c) => getStoreFinanceSummary(c, orgId, store.id));
  assert.equal(summary.dailyTruth.length, 1);
  assert.equal(summary.dailyTruth[0].profit_minor, 12000);
  assert.equal(summary.latestRun.status, "reconciled");
  assert.equal(summary.budgets.length, 0);
  const storeRow = await runAsOrg(orgId, async (c) => getStore(c, orgId, store.id));
  assert.equal(storeRow.id, store.id);
});
