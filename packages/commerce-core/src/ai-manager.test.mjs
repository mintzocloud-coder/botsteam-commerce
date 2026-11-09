import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  DEPARTMENTS,
  createAgent,
  transitionAgent,
  setPolicy,
  getActivePolicy,
  createOpportunity,
  transitionOpportunity,
  createActionPlan,
  transitionPlan,
  requestApproval,
  decideApproval,
  listPendingApprovals,
  createAlert,
  transitionAlert,
  executePlan,
  takeFinancialSnapshot,
  getCommandCenter,
} from "./ai-manager.mjs";
import { registerSupplier, walkCapability } from "./supplier-capabilities.mjs";
import { priceCheckout } from "./pricing.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";

// Real-Postgres tests for the Phase 4 v1 AI Business Manager
// (command center, authority modes, decision engine, workflow
// engine, approvals, deterministic snapshots, alerts). Launch mode
// is Supervised Autonomy: low-risk steps run automatically, money
// steps need the owner's yes. Test files run serially
// (--test-concurrency=1) because every file resets the same
// disposable database.

let ctx;
const provider = createTestProvider({ webhookSecret: "ai-test-secret" });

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

async function seedOrg(orgId, slug) {
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  });
}

async function seedVerifiedTestSupplier(orgId) {
  let supplier;
  await runAsOrg(orgId, async (c) => {
    supplier = await registerSupplier(c, orgId, { name: "Test Supplier", adapter: "test" });
    await walkCapability(c, orgId, { supplierId: supplier.id, capability: "create_order", to: "verified_sandbox", verifiedBy: "test" });
  });
  return supplier;
}

test("ai manager: migration 0038 creates eight tables with RLS forced + 33 new machine rows (state total 841)", { skip: !hasDb && skipReason }, async () => {
  for (const [table, cols] of [
    ["ai_agents", ["id", "org_id", "department", "model", "status", "created_at", "updated_at"]],
    ["ai_policies", ["id", "org_id", "authority_mode", "margin_floor_bps", "daily_ad_budget_minor", "price_min_bps", "price_max_bps", "approved_suppliers", "allowed_regions", "is_active", "created_at", "updated_at"]],
    ["ai_opportunities", ["id", "org_id", "source", "title", "scores", "status", "created_at", "updated_at"]],
    ["ai_action_plans", ["id", "org_id", "opportunity_id", "steps", "status", "created_at", "updated_at"]],
    ["ai_executions", ["id", "org_id", "plan_id", "step_index", "step_kind", "state", "attempts", "idempotency_key", "result", "error", "created_at", "updated_at"]],
    ["ai_approvals", ["id", "org_id", "execution_id", "action", "risk", "summary", "status", "decided_by", "decided_at", "created_at"]],
    ["ai_financial_snapshots", ["id", "org_id", "period_start", "period_end", "currency", "revenue_minor", "orders_paid", "realized_margin_minor", "refund_rate", "data", "created_at"]],
    ["ai_alerts", ["id", "org_id", "trigger", "severity", "status", "message", "created_at", "updated_at"]],
  ]) {
    const { rows } = await ctx.app.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position",
      [table],
    );
    assert.deepEqual(rows.map((r) => r.column_name), cols, `${table} columns`);
    const { rows: rls } = await ctx.app.query(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = $1",
      [table],
    );
    assert.equal(rls[0].relrowsecurity, true, `${table} RLS enabled`);
    assert.equal(rls[0].relforcerowsecurity, true, `${table} RLS forced`);
  }
  const { rows: [total] } = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.n, 841, "171 + 33 (0038 ai manager: 4 agents + 9 opportunities + 7 plans + 6 executions + 3 approvals + 4 alerts) + 5 (0040 ai_experiments) + 6 (0041 ai_workflows) + 7 (0042 ai_launch_flows) + 5 (0043 ai_simulations) + 16 (0044 excel import: 12 import_jobs + 4 import_job_rows) + 10 (0045 self-evaluation: 3 ai_predictions + 7 ai_rule_weights) + 18 (0046 qa: 13 ai_incidents + 5 ai_recoveries) + 5 (0047 truth: 5 ai_reconciliation_runs) = 353 + 8 (0049 multi-store part 2: 4 store_psp_configs + 4 store_policies) + 4 (0050 multi-store part 3: 4 store_marketing_budgets) + 29 (0051 B2B core: 5 companies + 4 price lists + 7 RFQs + 6 quotations + 7 POs) + 18 (0052 D2C extensions: 4 recommendations + 6 bundles + 5 subscriptions + 3 price rules) + 29 (0053 multi-vendor: 5 vendors + 5 vendor offers + 2 vendor commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders) + 3 (0054 strategy engine: 3 strategy_evaluations) + 5 (0055 ux delight: 5 ux_product_videos) + 30 (0056 p1 growth: 30 machine rows across 7 p1 entities) + 28 (0057 p2 growth: 6 brand_checks + 6 supplier_quality + 5 profit_allocations + 4 lab_scenarios + 7 tenants) + 22 (0058 agentic commerce: 7 agent_sessions + 6 checkout_sessions + 4 delegated_tokens + 5 order_webhooks) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("ai manager: agents are the 21 departments (incl. b2b_manager); the policy sets the authority mode and the limits", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "ai-agents");
  assert.equal(DEPARTMENTS.length, 21);
  let agent;
  await runAsOrg(orgId, async (c) => {
    agent = await createAgent(c, orgId, { department: "ai_ceo", model: "test" });
  });
  assert.equal(agent.status, "active");
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await createAgent(c, orgId, { department: "not_a_department" }); }),
    (err) => err.code === "unknown_department",
  );
  let walked;
  await runAsOrg(orgId, async (c) => {
    walked = await transitionAgent(c, orgId, agent.id, "paused");
  });
  assert.equal(walked.to, "paused");
  let policy;
  await runAsOrg(orgId, async (c) => {
    policy = await setPolicy(c, orgId, { authorityMode: "supervised_autonomy", marginFloorBps: 1500, dailyAdBudgetMinor: 5000 });
  });
  assert.equal(policy.authority_mode, "supervised_autonomy");
  assert.equal(policy.margin_floor_bps, 1500);
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await setPolicy(c, orgId, { authorityMode: "unlimited" }); }),
    (err) => err.code === "unknown_authority_mode",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await setPolicy(c, orgId, { authorityMode: "bounded_autonomy", priceMinBps: 5000, priceMaxBps: 1000 }); }),
    (err) => err.code === "invalid_price_bounds",
  );
});

test("ai manager: the opportunity machine walks new -> researching -> approved -> planned -> executing -> done, and refuses a jump", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "ai-opp");
  let opp;
  await runAsOrg(orgId, async (c) => {
    opp = await createOpportunity(c, orgId, { source: "competitor_research", title: "Underpriced tee", scores: { demand: 0.8, profitability: 0.7, risk: 0.2 } });
  });
  assert.equal(opp.status, "new");
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await transitionOpportunity(c, orgId, opp.id, "done"); }),
    (err) => err.code === "invalid_transition",
  );
  await runAsOrg(orgId, async (c) => {
    await transitionOpportunity(c, orgId, opp.id, "researching");
    await transitionOpportunity(c, orgId, opp.id, "approved");
    await transitionOpportunity(c, orgId, opp.id, "planned");
    await transitionOpportunity(c, orgId, opp.id, "executing");
    await transitionOpportunity(c, orgId, opp.id, "done");
  });
  let status;
  await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM ai_opportunities WHERE id = $1", [opp.id]);
    status = row.status;
  });
  assert.equal(status, "done");
});

test("ai manager: a money step in supervised mode waits for the owner's yes, then runs — and a re-run never double-executes", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "ai-gate");
  const supplier = await seedVerifiedTestSupplier(orgId);
  await runAsOrg(orgId, async (c) => {
    await setPolicy(c, orgId, { authorityMode: "supervised_autonomy", approvedSuppliers: [supplier.id], allowedRegions: ["US"] });
  });
  let plan;
  await runAsOrg(orgId, async (c) => {
    plan = await createActionPlan(c, orgId, {
      steps: [
        { kind: "create_alert", payload: { trigger: "ai_plan", message: "Low-risk step" } },
        { kind: "place_supplier_order", payload: { supplierId: supplier.id, provider: "test", productCode: "TEST-TEE-001", variantCode: "S", quantity: 1, destinationCountry: "US", currency: "USD", idempotencyKey: "ai-test-order-1" } },
      ],
    });
  });
  // A plan with an unverified createOrder is refused at creation.
  let unverifiedSupplier;
  await runAsOrg(orgId, async (c) => {
    unverifiedSupplier = await registerSupplier(c, orgId, { name: "Unverified Supplier", adapter: "test" });
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      await createActionPlan(c, orgId, {
        steps: [{ kind: "place_supplier_order", payload: { supplierId: unverifiedSupplier.id, productCode: "X", variantCode: "S", quantity: 1, destinationCountry: "US", currency: "USD" } }],
      });
    }),
    (err) => err.code === "capability_not_verified",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      await createActionPlan(c, orgId, {
        steps: [{ kind: "place_supplier_order", payload: { supplierId: randomUUID(), productCode: "X", variantCode: "S", quantity: 1, destinationCountry: "US", currency: "USD" } }],
      });
    }),
    (err) => err.code === "supplier_not_found",
  );
  let first;
  await runAsOrg(orgId, async (c) => {
    await transitionPlan(c, orgId, plan.id, "approved");
    first = await executePlan(c, orgId, { planId: plan.id });
  });
  assert.equal(first.status, "failed");
  assert.equal(first.results[0].state, "succeeded", "the low-risk alert step ran");
  assert.equal(first.results[1].state, "failed");
  assert.equal(first.results[1].error, "approval_required");
  let pending;
  await runAsOrg(orgId, async (c) => {
    pending = await listPendingApprovals(c, orgId);
  });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].action, "place_supplier_order");
  // The owner says yes; the plan goes back to approved and runs again.
  let second;
  await runAsOrg(orgId, async (c) => {
    await decideApproval(c, orgId, pending[0].id, "approved");
    await transitionPlan(c, orgId, plan.id, "approved");
    second = await executePlan(c, orgId, { planId: plan.id });
  });
  assert.equal(second.status, "done");
  assert.equal(second.results[0].replayed, true, "the alert step was not created twice");
  assert.equal(second.results[1].state, "succeeded");
  assert.equal(second.results[1].result.effect, "created");
  let alerts;
  await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM ai_alerts WHERE org_id = $1", [orgId]);
    alerts = rows[0].n;
  });
  assert.equal(alerts, 1, "the alert was created exactly once across both runs");
});

test("ai manager: bounded autonomy enforces the policy limits, and observe-only refuses everything", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "ai-bounded");
  let storeId;
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [orgId, "ai-bounded", "AI Bounded Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "ai-bounded-brand", "AI Bounded Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "ai-bounded-store", "AI Bounded Store"],
    );
    storeId = store.id;
    await setPolicy(c, orgId, { authorityMode: "bounded_autonomy", dailyAdBudgetMinor: 5000 });
  });
  let overPlan;
  let underPlan;
  await runAsOrg(orgId, async (c) => {
    overPlan = await createActionPlan(c, orgId, { steps: [{ kind: "launch_ad", payload: { storeId, name: "Too big", dailyBudgetMinor: 9000, currency: "USD" } }] });
    underPlan = await createActionPlan(c, orgId, { steps: [{ kind: "launch_ad", payload: { storeId, name: "Within cap", dailyBudgetMinor: 4000, currency: "USD" } }] });
    await transitionPlan(c, orgId, overPlan.id, "approved");
    await transitionPlan(c, orgId, underPlan.id, "approved");
  });
  let over;
  let under;
  await runAsOrg(orgId, async (c) => {
    over = await executePlan(c, orgId, { planId: overPlan.id });
    under = await executePlan(c, orgId, { planId: underPlan.id });
  });
  assert.equal(over.status, "failed");
  assert.match(over.results[0].error, /exceeds the policy cap/);
  assert.equal(under.status, "done");
  assert.equal(under.results[0].result.effect, "campaign_created_paused", "a created campaign starts paused — it never spends on its own");
  // Observe Only: nothing may change.
  await runAsOrg(orgId, async (c) => {
    await setPolicy(c, orgId, { authorityMode: "observe_only" });
  });
  let observePlan;
  await runAsOrg(orgId, async (c) => {
    observePlan = await createActionPlan(c, orgId, { steps: [{ kind: "create_alert", payload: { trigger: "test", message: "Should not run" } }] });
    await transitionPlan(c, orgId, observePlan.id, "approved");
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => { await executePlan(c, orgId, { planId: observePlan.id }); }),
    (err) => err.code === "ai_observe_only",
  );
});

test("ai manager: a financial snapshot is computed from real records, never generated", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "ai-snapshot");
  // One paid order (same seed as the P5 tests, abbreviated).
  await runAsOrg(orgId, async (c) => {
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "ai-snap-brand", "AI Snap Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "ai-snap-store", "AI Snap Store"],
    );
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "ai-snap-widget", "AI Snap Widget"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, "AI-SNAP-1"],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id",
      [variant.id],
    );
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, createHash("sha256").update("ai-snap-cart").digest("hex")],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 2, 1999, 'USD')", [cart.id, variant.id]);
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
      [cart.id],
    );
    await c.query(
      "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, 'USD')",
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
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, 'USD')",
      [order.id, variant.id, quote.id],
    );
    const session = await createPaymentSession(c, orgId, provider, { orderId: order.id, buyer: { email: "buyer@example.test" } });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
  });
  const from = new Date(Date.now() - 3600e3).toISOString();
  const to = new Date(Date.now() + 3600e3).toISOString();
  let snapshot;
  await runAsOrg(orgId, async (c) => {
    snapshot = await takeFinancialSnapshot(c, orgId, { periodStart: from, periodEnd: to, currency: "USD" });
  });
  assert.equal(snapshot.revenue_minor, 4947);
  assert.equal(snapshot.orders_paid, 1);
  assert.equal(Number(snapshot.refund_rate), 0);
});

test("ai manager: the command center counts agents, opportunities, approvals, alerts and the latest snapshot", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "ai-center");
  await runAsOrg(orgId, async (c) => {
    await createAgent(c, orgId, { department: "ai_ceo" });
    await createAgent(c, orgId, { department: "finance_manager" });
    await createOpportunity(c, orgId, { source: "radar", title: "Opportunity one" });
    await requestApproval(c, orgId, { action: "set_price", summary: "Raise the tee price" });
    await createAlert(c, orgId, { trigger: "refund_spike", severity: "critical", message: "Refunds spiked" });
  });
  let center;
  await runAsOrg(orgId, async (c) => {
    center = await getCommandCenter(c, orgId);
  });
  assert.equal(center.agents.active, 2);
  assert.equal(center.opportunities.open, 1);
  assert.equal(center.pendingApprovals, 1);
  assert.equal(center.alerts.open, 1);
  assert.equal(center.alerts.critical, 1);
  assert.equal(center.latestSnapshot, null);
});

test("ai manager: alerts walk open -> acknowledged -> resolved", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "ai-alerts");
  let alert;
  await runAsOrg(orgId, async (c) => {
    alert = await createAlert(c, orgId, { trigger: "roas_drop", severity: "high", message: "ROAS dropped" });
    await transitionAlert(c, orgId, alert.id, "acknowledged");
    await transitionAlert(c, orgId, alert.id, "resolved");
  });
  let status;
  await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM ai_alerts WHERE id = $1", [alert.id]);
    status = row.status;
  });
  assert.equal(status, "resolved");
});
