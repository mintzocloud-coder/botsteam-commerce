import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { issueRefund } from "./refunds.mjs";
import { importSettlementBatch } from "./settlements.mjs";
import { recordMemory, recallMemories, forgetMemory } from "./ai-memory.mjs";
import { createExperiment, transitionExperiment, recordOutcome, concludeExperiment, getExperiment } from "./ai-experiments.mjs";
import { scanOpportunities } from "./ai-radar.mjs";
import { assessRisk, fireRiskAlerts } from "./ai-risk.mjs";
import { createAgent, createActionPlan, transitionPlan, setPolicy, executePlan } from "./ai-manager.mjs";
import { publishAgentEvent, routeAgentEvent, routeUnprocessedEvents, handoffStep, getAgentConversation } from "./ai-orchestration.mjs";
import { createWorkflow, transitionWorkflow, runWorkflow } from "./ai-workflows.mjs";
import { registerIntegration, listIntegrations, checkIntegration, seedRegistry } from "./ai-integrations.mjs";
import { getTrueProfit, getBreakEvenAdCost } from "./ai-profit.mjs";
import { recordDecision, setDecisionOutcome, listDecisions } from "./ai-decisions.mjs";
import { getMorningBrief } from "./ai-brief.mjs";
import { checkBudgetBurn, checkMarginFloor, listBudgetChecks } from "./ai-budgets.mjs";
import { getCashFlow, listCashFlowSnapshots } from "./ai-cashflow.mjs";
import { createLaunchFlow, getLaunchFlow, transitionLaunchFlow, runLaunchFlow, runLaunchStep } from "./ai-launch.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";

// Real-Postgres tests for Phase 4 v2.2: Authority & Budget
// Control depth (budget burn, the margin floor at plan
// creation), Cash Flow Manager depth (expected vs received,
// runway), and the 9-step launch flow. A launch never publishes
// without the owner's yes; a step that cannot be done honestly
// stops the flow.
// Every number comes from a real record; a value with no record is
// unknown, never zero. Test files run serially (--test-concurrency=1)
// because every file resets the same disposable database.

let ctx;
const provider = createTestProvider({ webhookSecret: "reports-test-secret" });
const BUYER = { email: "buyer@example.test", name: "Test Buyer" };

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

async function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

function windowAroundNow() {
  return { from: new Date(Date.now() - 3600e3).toISOString(), to: new Date(Date.now() + 3600e3).toISOString() };
}

async function seedPlacedOrder(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`],
  );
  const { rows: [product] } = await client.query(
    "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
    [store.id, brand.id, `${slug}-widget`, `${slug} Widget`],
  );
  const { rows: [variant] } = await client.query(
    "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
    [product.id, `${slug}-SKU`],
  );
  const { rows: [quote] } = await client.query(
    "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id",
    [variant.id],
  );
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
    [store.id, tokenHash(`${slug}-cart`)],
  );
  await client.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 2, 1999, 'USD')", [cart.id, variant.id]);
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
    [cart.id],
  );
  await client.query(
    "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, 'USD')",
    [checkout.id, variant.id, quote.id],
  );
  await client.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
  await client.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
  const quotePriced = await priceCheckout(client, { checkoutId: checkout.id, country: "US" });
  const { rows: [customer] } = await client.query(
    "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
    [orgId, "buyer@example.test", "Test Buyer"],
  );
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
     VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8) RETURNING id`,
    [store.id, checkout.id, orderNumber, customer.id, quotePriced.freightMinor, quotePriced.taxMinor, quotePriced.discountMinor, quotePriced.id],
  );
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, 'USD')",
    [order.id, variant.id, quote.id],
  );
  return { orderId: order.id, orderNumber, variantId: variant.id, storeId: store.id, customerId: customer.id, totalMinor: quotePriced.totalMinor };
}

async function seedPaidOrder(orgId, slug, { withOffer = false, withSettlement = false } = {}) {
  let seeded;
  await runAsOrg(orgId, async (c) => { seeded = await seedPlacedOrder(c, orgId, slug); });
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId: seeded.orderId, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
  });
  if (withOffer) {
    await runAsOrg(orgId, async (c) => {
      const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, 'Test Supplier', 'test') RETURNING id", [orgId]);
      const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'SUP-TEE', 'Test T-Shirt') RETURNING id", [supplier.id]);
      await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1000, 'USD', true)", [seeded.variantId, sp.id]);
      seeded.supplierId = supplier.id;
    });
  }
  if (withSettlement) {
    const { from, to } = windowAroundNow();
    await runAsOrg(orgId, async (c) => {
      const batch = await provider.simulateSettlementBatch(c, { from, to, currency: "USD", batchId: `test_reports_${slug}` });
      await importSettlementBatch(c, orgId, batch);
    });
  }
  return { ...seeded, providerIntentId: session.providerIntentId };
}




test("v2.2 budgets: the burn is recorded, and a price below the margin floor refuses the plan at creation", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let paid;
  await runAsOrg(orgId, async (c) => { paid = await seedPaidOrder(orgId, "v22-budget", { withOffer: true, withSettlement: true }); });
  const window = windowAroundNow();
  // No policy yet: the burn says so, and the floor check refuses.
  const noPolicy = await runAsOrg(orgId, async (c) => checkBudgetBurn(c, orgId, { ...window, currency: "USD" }));
  assert.equal(noPolicy.policy, null);
  await assert.rejects(
    runAsOrg(orgId, async (c) => checkMarginFloor(c, orgId, { variantId: paid.variantId, priceMinor: 1999 })),
    (err) => err.code === "no_policy",
  );
  await runAsOrg(orgId, async (c) => {
    await setPolicy(c, orgId, { authorityMode: "bounded_autonomy", marginFloorBps: 2000, dailyAdBudgetMinor: 5000 });
  });
  const burn = await runAsOrg(orgId, async (c) => checkBudgetBurn(c, orgId, { ...window, currency: "USD" }));
  assert.equal(burn.policy.dailyAdBudgetMinor, 5000);
  assert.equal(burn.spentMinor, 0);
  assert.equal(burn.exceeded, false);
  assert.equal((await runAsOrg(orgId, async (c) => listBudgetChecks(c, orgId, {}))).length, 1);
  // Cost 1000, floor 20% -> floor price 1200. A price of 1100 is
  // refused at plan creation; 1500 is allowed.
  const floor = await runAsOrg(orgId, async (c) => checkMarginFloor(c, orgId, { variantId: paid.variantId, priceMinor: 1500 }));
  assert.equal(floor.costMinor, 1000);
  assert.equal(floor.floorPriceMinor, 1200);
  assert.equal(floor.passes, true);
  await assert.rejects(
    runAsOrg(orgId, async (c) => createActionPlan(c, orgId, { steps: [{ kind: "set_price", payload: { variantId: paid.variantId, newPriceMinor: 1100 } }] })),
    (err) => err.code === "margin_floor_violated",
  );
  const plan = await runAsOrg(orgId, async (c) => createActionPlan(c, orgId, { steps: [{ kind: "set_price", payload: { variantId: paid.variantId, newPriceMinor: 1500 } }] }));
  assert.ok(plan.id);
  void paid;
});

test("v2.2 cash flow: expected vs received, cash, and a runway only when there is burn", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => { await seedPaidOrder(orgId, "v22-cash", { withOffer: true, withSettlement: true }); });
  const window = windowAroundNow();
  const flow = await runAsOrg(orgId, async (c) => getCashFlow(c, orgId, { ...window, currency: "USD" }));
  assert.equal(flow.capturedMinor, 4947);
  assert.equal(flow.expectedMinor, 4947, "the settlement batch's payout is what the PSP said it would pay");
  assert.equal(flow.receivedMinor, 4947, "the matched settlement is what arrived");
  assert.equal(flow.receivedShortfallMinor, 0);
  assert.equal(flow.cashMinor, 4947, "captured 4947, no refunds, no chargebacks, no ad spend, no AI cost");
  assert.equal(flow.runwayDays, null, "no burn in this window — no runway is stated");
  assert.equal((await runAsOrg(orgId, async (c) => listCashFlowSnapshots(c, orgId, {}))).length, 1);
});

test("v2.2 launch: the 9 steps run in order, step 7 asks the owner when the policy is not bounded, and a step that cannot run stops the flow", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let paid;
  await runAsOrg(orgId, async (c) => { paid = await seedPaidOrder(orgId, "v22-launch", { withOffer: true, withSettlement: true }); });
  const window = windowAroundNow();
  // The seeded order gives the flow a real product + variant.
  const { rows: [product] } = await runAsOrg(orgId, async (c) => c.query("SELECT id FROM products WHERE slug = $1", ["v22-launch-widget"]));
  const { rows: [store] } = await runAsOrg(orgId, async (c) => c.query("SELECT id FROM stores WHERE slug = $1", ["v22-launch-store"]));
  const flow = await runAsOrg(orgId, async (c) => createLaunchFlow(c, orgId, { storeId: store.id, productId: product.id, name: "Launch v22 widget" }));
  assert.equal(flow.steps.length, 9);
  assert.equal(flow.steps[0].name, "research");
  assert.equal(flow.steps[8].name, "optimize");
  await runAsOrg(orgId, async (c) => { await setPolicy(c, orgId, { authorityMode: "supervised_autonomy", marginFloorBps: 2000, dailyAdBudgetMinor: 5000 }); });
  await runAsOrg(orgId, async (c) => { await transitionLaunchFlow(c, orgId, flow.id, "running"); });
  const result = await runAsOrg(orgId, async (c) => runLaunchFlow(c, orgId, flow.id, { ...window, currency: "USD" }));
  assert.equal(result.status, "done");
  const done = await runAsOrg(orgId, async (c) => getLaunchFlow(c, orgId, flow.id));
  assert.equal(done.status, "done");
  const step7 = done.steps.find((s) => s.name === "launch");
  assert.equal(step7.result.autonomous, false, "supervised autonomy does not allow an autonomous launch");
  assert.match(step7.result.reason, /Supervised Autonomy|supervised_autonomy/);
  const step3 = done.steps.find((s) => s.name === "profit");
  assert.equal(step3.result.variants[0].breakEvenPerUnitMinor, 999);
  const step9 = done.steps.find((s) => s.name === "optimize");
  assert.equal(step9.result.radarCreated, 1, "R1 fires once: the seeded variant has a known positive contribution and no campaign, so the Radar opens one promote opportunity");
  // A flow with no product stops at step 5 (store needs a product).
  const flow2 = await runAsOrg(orgId, async (c) => createLaunchFlow(c, orgId, { storeId: store.id, name: "Launch without a product" }));
  await runAsOrg(orgId, async (c) => { await transitionLaunchFlow(c, orgId, flow2.id, "running"); });
  const failedRun = await runAsOrg(orgId, async (c) => runLaunchFlow(c, orgId, flow2.id, { ...window, currency: "USD" }));
  assert.equal(failedRun.status, "failed");
  assert.equal(failedRun.error, "launch_needs_product");
  const failed = await runAsOrg(orgId, async (c) => getLaunchFlow(c, orgId, flow2.id));
  assert.equal(failed.status, "failed");
  assert.equal(failed.steps.find((s) => s.name === "store").status, "pending", "the step that refused never ran, and the earlier steps stay done");
  void paid;
});
