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
import { createTestProvider } from "../../psp/src/test-provider.mjs";

// Real-Postgres tests for Phase 4 v2.1: multi-agent
// orchestration (the event bus, the CEO's routing, handoffs),
// the Workflow Engine, the Integration Registry, True Profit,
// Decision records and the morning brief. A connection is only
// ever 'connected' when a live check passed — a credential-gated
// one stays needs_credential, never a fake pass.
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



test("v2.1 orchestration: departments talk through the event bus, the CEO routes, and a handoff is recorded", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "v21-orch", "v21-orch Org"]);
    await assert.rejects(
      publishAgentEvent(c, orgId, { department: "Not A Department", eventType: "x" }),
      /unknown department/,
    );
    const risk = await publishAgentEvent(c, orgId, { department: "compliance_manager", eventType: "risk_high", payload: { area: "refunds", score: 90 } });
    const routed = await routeAgentEvent(c, orgId, risk.id);
    assert.equal(routed.action.kind, "alert_created");
    const again = await routeAgentEvent(c, orgId, risk.id);
    assert.equal(again.routed, false);
    const opp = await publishAgentEvent(c, orgId, { department: "product_discovery", eventType: "opportunity_found", payload: { title: "Test widget sells", demand: 80 } });
    const routedOpp = await routeAgentEvent(c, orgId, opp.id);
    assert.equal(routedOpp.action.kind, "opportunity_created");
    const unknown = await publishAgentEvent(c, orgId, { department: "ai_ceo", eventType: "something_new", payload: {} });
    const routedUnknown = await routeAgentEvent(c, orgId, unknown.id);
    assert.equal(routedUnknown.action.kind, "logged_only");
    const conversation = await getAgentConversation(c, orgId, {});
    assert.equal(conversation.length, 3);
    const { rows: [alerts] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE trigger = $1", [`event:${risk.id}`]);
    assert.equal(alerts.n, 1);
  });
  // A handoff needs a real execution.
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [orgId, "v21-orch", "v21-orch Org"]);
    const agent = await createAgent(c, orgId, { department: "finance_manager" });
    const plan = await createActionPlan(c, orgId, { steps: [{ kind: "create_alert", payload: { trigger: "ai_plan", message: "hi" } }] });
    await transitionPlan(c, orgId, plan.id, "approved");
    await setPolicy(c, orgId, { authorityMode: "supervised_autonomy" });
    const { results } = await executePlan(c, orgId, { planId: plan.id });
    assert.equal(results[0].state, "succeeded");
    const { rows: [execution] } = await c.query("SELECT id FROM ai_executions WHERE plan_id = $1 LIMIT 1", [plan.id]);
    const handoff = await handoffStep(c, orgId, { executionId: execution.id, fromDepartment: "finance_manager", toDepartment: "ai_ceo", reason: "needs the CEO's call" });
    assert.equal(handoff.event.event_type, "handoff");
    assert.equal(handoff.event.payload.toDepartment, "ai_ceo");
    const decisions = await listDecisions(c, orgId, {});
    assert.equal(decisions.length, 1, "executing the plan recorded one decision with its evidence");
    assert.equal(decisions[0].department, "ai_ceo");
    assert.equal(decisions[0].outcome, "pending");
    await setDecisionOutcome(c, orgId, decisions[0].id, "confirmed");
    assert.equal((await listDecisions(c, orgId, {}))[0].outcome, "confirmed");
    await assert.rejects(
      recordDecision(c, orgId, { department: "ai_ceo", decision: "No evidence", evidence: {} }),
      /needs evidence/,
    );
    void agent;
  });
});

test("v2.1 workflows: a money action is refused at creation, and a fired workflow acts only on the safe actions", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "v21-wf", "v21-wf Org"]);
    await assert.rejects(
      createWorkflow(c, orgId, { name: "Bad", trigger: "schedule_daily", conditions: [], actions: [{ kind: "set_price", params: {} }] }),
      /money action/,
    );
    await assert.rejects(
      createWorkflow(c, orgId, { name: "Bad", trigger: "schedule_daily", conditions: [{ metric: "x", operator: ">>", value: 1 }], actions: [{ kind: "create_alert" }] }),
      /unknown operator/,
    );
    const workflow = await createWorkflow(c, orgId, {
      name: "Refund watch",
      trigger: "refund_spike",
      conditions: [{ metric: "open_alerts", operator: ">=", value: 0 }],
      actions: [{ kind: "create_alert", message: "Refund watch fired", severity: "high" }, { kind: "record_memory", title: "Refund watch fired", memoryKind: "fact" }],
    });
    assert.equal(workflow.status, "draft");
    await assert.rejects(runWorkflow(c, orgId, workflow.id, { ...windowAroundNow(), currency: "USD" }), (err) => err.code === "workflow_not_active");
    await transitionWorkflow(c, orgId, workflow.id, "active");
    const result = await runWorkflow(c, orgId, workflow.id, { ...windowAroundNow(), currency: "USD" });
    assert.equal(result.fired, true);
    assert.equal(result.ran.length, 2);
    const { rows: [alerts] } = await c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE trigger = $1", [`workflow:${workflow.id}`]);
    assert.equal(alerts.n, 1);
    const memories = await recallMemories(c, orgId, {});
    assert.equal(memories.length, 1);
    // A condition that does not hold: nothing runs.
    const quiet = await createWorkflow(c, orgId, {
      name: "Quiet watch",
      trigger: "schedule_daily",
      conditions: [{ metric: "risk_overall", operator: ">=", value: 100 }],
      actions: [{ kind: "create_alert", message: "never" }],
    });
    await transitionWorkflow(c, orgId, quiet.id, "active");
    const quietResult = await runWorkflow(c, orgId, quiet.id, { ...windowAroundNow(), currency: "USD" });
    assert.equal(quietResult.fired, false);
    assert.equal(quietResult.ran.length, 0);
  });
});

test("v2.1 registry: test connections check live, credential-gated ones stay needs_credential", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "v21-reg", "v21-reg Org"]);
    const seeded = await seedRegistry(c, orgId);
    assert.equal(seeded.length, 8);
    const integrations = await listIntegrations(c, orgId);
    assert.equal(integrations.length, 8);
    const testPsp = integrations.find((i) => i.name === "psp_test");
    const checked = await checkIntegration(c, orgId, testPsp.id);
    assert.equal(checked.status, "connected");
    const spApi = integrations.find((i) => i.name === "amazon_sp_api");
    const spChecked = await checkIntegration(c, orgId, spApi.id);
    assert.equal(spChecked.status, "needs_credential");
    assert.match(spChecked.last_check_note, /not attempted/);
    const merchant = integrations.find((i) => i.name === "google_merchant_center");
    const merchantChecked = await checkIntegration(c, orgId, merchant.id);
    assert.equal(merchantChecked.status, "not_configured");
    // Re-seeding is idempotent — the same 8 rows, not 16.
    await seedRegistry(c, orgId);
    assert.equal((await listIntegrations(c, orgId)).length, 8);
  });
});

test("v2.1 true profit + brief: every component is named, and the brief reads yesterday's records", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let paid;
  await runAsOrg(orgId, async (c) => { paid = await seedPaidOrder(orgId, "v21-profit", { withOffer: true, withSettlement: true }); });
  const window = windowAroundNow();
  const profit = await runAsOrg(orgId, async (c) => getTrueProfit(c, orgId, { ...window, currency: "USD" }));
  assert.equal(profit.realizedMarginMinor, 1998, "the seeded order's complete margin (settlement line present, so the PSP fee is known)");
  assert.equal(profit.adSpendMinor, 0);
  assert.equal(profit.aiCostKnownMinor, 0);
  assert.equal(profit.trueProfitMinor, 1998);
  assert.equal(profit.partialMargins, 0);
  const breakEven = await runAsOrg(orgId, async (c) => getBreakEvenAdCost(c, orgId, { ...window, currency: "USD" }));
  assert.equal(breakEven.variants.length, 1);
  assert.equal(breakEven.variants[0].breakEvenPerUnitMinor, 999, "contribution 1998 over 2 units — the most one unit's acquisition can cost");
  // The brief reads yesterday (UTC) and the payment events are
  // append-only — so the brief is read "as of" tomorrow, making
  // today (when the order was placed) its yesterday.
  const tomorrow = new Date();
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const brief = await runAsOrg(orgId, async (c) => getMorningBrief(c, orgId, { currency: "USD", asOf: tomorrow }));
  assert.equal(brief.yesterday.orders, 1);
  assert.equal(brief.yesterday.revenueMinor, 4947);
  assert.equal(brief.risk.level, "low");
  assert.equal(brief.openOpportunities, 0);
  void paid;
});
