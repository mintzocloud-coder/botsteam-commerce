import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  contributionPerUnit,
  breakEvenAdCostPerUnit,
  projectFunnel,
  projectCashImpact,
  projectRunway,
  createTwinSnapshot,
  runSimulation,
  getSimulation,
  listSimulations,
} from "./ai-twin.mjs";
import { setPolicy } from "./ai-manager.mjs";
import { createLaunchFlow, getLaunchFlow, transitionLaunchFlow, runLaunchStep } from "./ai-launch.mjs";

// Real-Postgres tests for Enterprise P0 module 1: Digital Business
// Twin + Commerce Simulation Lab (shared infra). The calculators are
// deterministic and pure; an unknown input produces an unknown
// output, never a guessed one. A simulation never changes the
// business — it only computes outcomes from a point-in-time
// snapshot of real facts. The v2.2 Launch Flow calls the Twin
// before its launch step and records the simulation as evidence.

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

function windowAroundNow() {
  return { from: new Date(Date.now() - 3600e3).toISOString(), to: new Date(Date.now() + 3600e3).toISOString(), currency: "USD" };
}

async function seedStore(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, `${slug}-widget`, `${slug} Widget`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-SKU`],
    );
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, 'Test Supplier', 'test') RETURNING id", [orgId]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'SUP-TEE', 'Test T-Shirt') RETURNING id", [supplier.id]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1000, 'USD', true)", [variant.id, sp.id]);
    return { store, product, variant };
  });
}

test("twin: deterministic calculators — known inputs give exact numbers, unknown inputs give null", async () => {
  assert.equal(contributionPerUnit({ priceMinor: 1999, landedCostMinor: 1000, pspFeeMinor: 49 }), 950);
  assert.equal(contributionPerUnit({ priceMinor: 1999, landedCostMinor: null, pspFeeMinor: 49 }), null);
  assert.equal(contributionPerUnit({ priceMinor: null, landedCostMinor: 1000 }), null);
  assert.equal(breakEvenAdCostPerUnit(950), 950);
  assert.equal(breakEvenAdCostPerUnit(null), null);
  assert.deepEqual(
    projectFunnel({ visits: 10000, visitToCartRateBps: 2000, cartToCheckoutRateBps: 5000, checkoutToPaidRateBps: 8000 }),
    { visits: 10000, cart: 2000, checkout: 1000, paid: 800, unknown: [] },
  );
  const unknownFunnel = projectFunnel({ visits: 10000, visitToCartRateBps: 2000, cartToCheckoutRateBps: null, checkoutToPaidRateBps: 8000 });
  assert.equal(unknownFunnel.cart, 2000);
  assert.equal(unknownFunnel.checkout, null);
  assert.equal(unknownFunnel.paid, null);
  assert.deepEqual(unknownFunnel.unknown, ["cartToCheckoutRateBps", "checkoutToPaidRateBps"]);
  assert.equal(projectCashImpact({ units: 100, contributionPerUnitMinor: 950, adSpendMinor: 5000, fixedCostsMinor: 1000 }), 89000);
  assert.equal(projectCashImpact({ units: null, contributionPerUnitMinor: 950 }), null);
  assert.equal(projectRunway({ cashMinor: 30000, dailyBurnMinor: 1000 }), 30);
  assert.equal(projectRunway({ cashMinor: 30000, dailyBurnMinor: 0 }), null, "no burn -> no runway, never infinity");
  assert.equal(projectRunway({ cashMinor: 0, dailyBurnMinor: 1000 }), null, "no cash -> no runway");
});

test("twin: migration 0043 creates ai_simulations with RLS forced + 5 new machine rows (state total 841)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ai_simulations' ORDER BY ordinal_position",
  );
  assert.deepEqual(rows.map((r) => r.column_name), ["id", "org_id", "store_id", "kind", "name", "inputs", "snapshot", "outputs", "status", "created_at", "updated_at"]);
  const { rows: rls } = await ctx.app.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = 'ai_simulations'");
  assert.equal(rls[0].relrowsecurity, true);
  assert.equal(rls[0].relforcerowsecurity, true);
  const machine = await ctx.app.query("SELECT from_status, to_status FROM state_transitions WHERE entity = 'ai_simulations' ORDER BY from_status NULLS FIRST, to_status");
  assert.deepEqual(
    machine.rows.map((r) => [r.from_status, r.to_status]),
    [[null, "draft"], ["draft", "cancelled"], ["draft", "running"], ["running", "done"], ["running", "failed"]],
  );
  const { rows: [total] } = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.n, 841, "222 + 5 (0043 ai_simulations) + 16 (0044 excel import: 12 import_jobs + 4 import_job_rows) + 10 (0045 self-evaluation: 3 ai_predictions + 7 ai_rule_weights) + 18 (0046 qa: 13 ai_incidents + 5 ai_recoveries) + 5 (0047 truth: 5 ai_reconciliation_runs) = 353 + 8 (0049 multi-store part 2: 4 store_psp_configs + 4 store_policies) + 4 (0050 multi-store part 3: 4 store_marketing_budgets) + 29 (0051 B2B core: 5 companies + 4 price lists + 7 RFQs + 6 quotations + 7 POs) + 18 (0052 D2C extensions: 4 recommendations + 6 bundles + 5 subscriptions + 3 price rules) + 29 (0053 multi-vendor: 5 vendors + 5 vendor offers + 2 vendor commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders) + 3 (0054 strategy engine: 3 strategy_evaluations) + 5 (0055 ux delight: 5 ux_product_videos) + 30 (0056 p1 growth: 30 machine rows across 7 p1 entities) + 28 (0057 p2 growth: 6 brand_checks + 6 supplier_quality + 5 profit_allocations + 4 lab_scenarios + 7 tenants) + 22 (0058 agentic commerce: 7 agent_sessions + 6 checkout_sessions + 4 delegated_tokens + 5 order_webhooks) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("twin: snapshot captures real point-in-time facts; launch simulation with full inputs is exact", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "twin-launch");
  const snapshot = await runAsOrg(orgId, async (c) => createTwinSnapshot(c, orgId, { storeId: store.id }));
  assert.equal(snapshot.products.total, 1);
  assert.equal(snapshot.products.active, 1);
  assert.equal(snapshot.variants.total, 1);
  assert.equal(snapshot.offers.primaryOffers, 1);
  assert.equal(snapshot.offers.unknownCost, 0);
  assert.equal(snapshot.policy, null, "no policy set yet — the snapshot says so, it does not invent one");
  const sim = await runAsOrg(orgId, async (c) => runSimulation(c, orgId, {
    kind: "launch", name: "Launch twin widget", storeId: store.id,
    inputs: { priceMinor: 1999, landedCostMinor: 1000, pspFeeMinor: 49, expectedUnits: 100, adSpendMinor: 5000 },
  }));
  assert.equal(sim.status, "done");
  assert.equal(sim.outputs.contributionPerUnitMinor, 950);
  assert.equal(sim.outputs.breakEvenAdCostPerUnitMinor, 950);
  assert.equal(sim.outputs.expectedContributionMinor, 90000, "100 x 950 - 5000");
  assert.equal(sim.outputs.verdict, "positive");
  assert.deepEqual(sim.outputs.unknown, []);
  assert.equal(sim.snapshot.products.total, 1, "the snapshot travelled with the simulation");
  const fetched = await runAsOrg(orgId, async (c) => getSimulation(c, orgId, sim.id));
  assert.equal(fetched.name, "Launch twin widget");
  const list = await runAsOrg(orgId, async (c) => listSimulations(c, orgId));
  assert.equal(list.some((s) => s.id === sim.id), true);
});

test("twin: unknown inputs stay unknown — no guessed forecast", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedStore(orgId, "twin-unknown");
  const sim = await runAsOrg(orgId, async (c) => runSimulation(c, orgId, {
    kind: "launch", name: "Launch with no forecast",
    inputs: { priceMinor: 1999, landedCostMinor: 1000, pspFeeMinor: null, expectedUnits: null, adSpendMinor: null },
  }));
  assert.equal(sim.outputs.contributionPerUnitMinor, 999, "the known part is still computed — price minus cost; the PSP fee is unknown so it is excluded and named, not silently zeroed");
  assert.equal(sim.outputs.expectedContributionMinor, null);
  assert.equal(sim.outputs.verdict, "unknown");
  assert.deepEqual(sim.outputs.unknown, ["pspFeeMinor", "expectedUnits", "adSpendMinor"]);
  const price = await runAsOrg(orgId, async (c) => runSimulation(c, orgId, {
    kind: "price_change", name: "Price rise",
    inputs: { oldPriceMinor: 1999, newPriceMinor: 2499, landedCostMinor: 1000, expectedUnits: 100 },
  }));
  assert.equal(price.outputs.oldContributionPerUnitMinor, 999);
  assert.equal(price.outputs.newContributionPerUnitMinor, 1499);
  assert.equal(price.outputs.deltaTotalMinor, 50000);
  assert.equal(price.outputs.verdict, "positive");
  const budget = await runAsOrg(orgId, async (c) => runSimulation(c, orgId, {
    kind: "budget_change", name: "Budget rise, no orders forecast",
    inputs: { dailyBudgetMinor: 5000, days: 30, expectedOrdersPerDay: null, contributionPerUnitMinor: 950 },
  }));
  assert.equal(budget.outputs.totalSpendMinor, 150000);
  assert.equal(budget.outputs.expectedContributionMinor, null);
  assert.equal(budget.outputs.verdict, "unknown");
  await assert.rejects(
    runAsOrg(orgId, async (c) => runSimulation(c, orgId, { kind: "teleport", name: "Bad kind", inputs: {} })),
    (err) => err.code === "invalid_simulation_kind",
  );
});

test("twin: launch step 7 records the Twin simulation before deciding", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, product } = await seedStore(orgId, "twin-flow");
  await runAsOrg(orgId, async (c) => { await setPolicy(c, orgId, { authorityMode: "bounded_autonomy", marginFloorBps: 2000, dailyAdBudgetMinor: 5000 }); });
  const flow = await runAsOrg(orgId, async (c) => createLaunchFlow(c, orgId, { storeId: store.id, productId: product.id, name: "Twin launch flow" }));
  await runAsOrg(orgId, async (c) => { await transitionLaunchFlow(c, orgId, flow.id, "running"); });
  const { step } = await runAsOrg(orgId, async (c) => runLaunchStep(c, orgId, flow.id, 7, windowAroundNow()));
  assert.equal(step.name, "launch");
  assert.equal(step.result.autonomous, true, "bounded autonomy + every variant clears the floor");
  assert.equal(typeof step.result.twin.simulationId, "string");
  assert.equal(step.result.twin.verdict, "unknown", "expected units are unknown at launch time — the Twin says so");
  const sim = await runAsOrg(orgId, async (c) => getSimulation(c, orgId, step.result.twin.simulationId));
  assert.equal(sim.kind, "launch");
  assert.equal(sim.status, "done");
  assert.equal(sim.outputs.contributionPerUnitMinor, 999, "1999 - 1000, no PSP fee known");
  const done = await runAsOrg(orgId, async (c) => getLaunchFlow(c, orgId, flow.id));
  assert.equal(done.steps.find((s) => s.name === "launch").status, "done");
});
