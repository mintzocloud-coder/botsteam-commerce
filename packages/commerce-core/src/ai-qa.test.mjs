import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { createPaymentSession } from "./order-capture.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import { createAiJob, transitionAiJob } from "../../ai/src/jobs.mjs";
import { setPolicy } from "./ai-manager.mjs";
import { registerSupplier, walkCapability } from "./supplier-capabilities.mjs";
import {
  runProbe,
  runAllProbes,
  listIncidents,
  listProbes,
  getIncident,
  transitionIncident,
  attemptRecovery,
  listRecoveries,
} from "./ai-qa.mjs";

// Real-Postgres tests for Enterprise P0 module 3: Autonomous QA &
// Recovery. Probes never throw and never move money; a failing probe
// opens one incident (deduped); a recovery is recorded, executed,
// and judged by re-running the probe — except escalation, whose
// outcome is the alert itself. Capturing or releasing held funds
// needs a bounded-autonomy policy.

let ctx;
const provider = createTestProvider({ webhookSecret: "qa-test-secret" });
const BUYER = { email: "buyer@example.test", name: "Test Buyer" };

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
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', 'active') RETURNING id",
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
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
    return { store, product, variant, supplier, supplierProduct: sp };
  });
}

async function seedPlacedOrder(orgId, slug) {
  const { store, variant } = await seedStore(orgId, slug);
  return runAsOrg(orgId, async (c) => {
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, tokenHash(`${slug}-cart`)],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'USD')", [cart.id, variant.id]);
    const { rows: [quoteRow] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id",
      [variant.id],
    );
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
      [cart.id],
    );
    await c.query(
      "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')",
      [checkout.id, variant.id, quoteRow.id],
    );
    const quote = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgId, "buyer@example.test", "Test Buyer"],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
       VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8) RETURNING id`,
      [store.id, checkout.id, orderNumber, customer.id, quote.freightMinor, quote.taxMinor, quote.discountMinor, quote.id],
    );
    return { store, variant, order, orderNumber, totalMinor: quote.totalMinor };
  });
}

async function seedAuthorizedPayment(orgId, slug) {
  const seeded = await seedPlacedOrder(orgId, slug);
  const session = await runAsOrg(orgId, async (c) => createPaymentSession(c, orgId, provider, { orderId: seeded.order.id, buyer: BUYER }));
  await runAsOrg(orgId, async (c) => provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" }));
  return { ...seeded, session };
}

test("qa: migration 0046 creates ai_incidents + ai_probes + ai_recoveries with RLS forced + 18 new machine rows (state total 841)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [["ai_incidents", "ai_probes", "ai_recoveries"]],
  );
  assert.equal(rows.length, 3, "all three tables must exist");
  const byTable = Object.fromEntries(rows.map((r) => [r.table_name, r.cols]));
  assert.equal(byTable.ai_incidents, "id,org_id,store_id,probe,severity,status,title,diagnosis,created_at,updated_at");
  assert.equal(byTable.ai_probes, "id,org_id,store_id,probe,status,details,incident_id,checked_at,created_at");
  assert.equal(byTable.ai_recoveries, "id,org_id,incident_id,action,status,result,created_at,updated_at");
  for (const table of ["ai_incidents", "ai_probes", "ai_recoveries"]) {
    const { rows: rls } = await ctx.app.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1", [table]);
    assert.equal(rls[0].relrowsecurity, true, `${table} RLS enabled`);
    assert.equal(rls[0].relforcerowsecurity, true, `${table} RLS forced`);
    const { rows: policies } = await ctx.app.query("SELECT policyname FROM pg_policies WHERE tablename = $1", [table]);
    assert.deepEqual(policies.map((r) => r.policyname), ["org_isolation"], `${table} policy`);
  }
  const { rows: incidentMachine } = await ctx.owner.query(
    "SELECT from_status, to_status FROM state_transitions WHERE entity = 'ai_incidents' ORDER BY from_status NULLS FIRST, to_status",
  );
  assert.deepEqual(incidentMachine.map((r) => [r.from_status, r.to_status]), [
    [null, "open"], ["failed", "ignored"], ["failed", "investigating"],
    ["investigating", "ignored"], ["investigating", "recovering"], ["investigating", "resolved"],
    ["open", "ignored"], ["open", "investigating"], ["open", "resolved"],
    ["recovering", "failed"], ["recovering", "ignored"], ["recovering", "investigating"], ["recovering", "resolved"],
  ]);
  const { rows: recoveryMachine } = await ctx.owner.query(
    "SELECT from_status, to_status FROM state_transitions WHERE entity = 'ai_recoveries' ORDER BY from_status NULLS FIRST, to_status",
  );
  assert.deepEqual(recoveryMachine.map((r) => [r.from_status, r.to_status]), [
    [null, "pending"], ["pending", "cancelled"], ["pending", "running"],
    ["running", "failed"], ["running", "succeeded"],
  ]);
  const { rows: total } = await ctx.owner.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total[0].n, 841, "253 + 18 (0046 qa: 13 ai_incidents + 5 ai_recoveries) + 5 (0047 truth: 5 ai_reconciliation_runs) = 353 + 8 (0049 multi-store part 2: 4 store_psp_configs + 4 store_policies) + 4 (0050 multi-store part 3: 4 store_marketing_budgets) + 29 (0051 B2B core: 5 companies + 4 price lists + 7 RFQs + 6 quotations + 7 POs) + 18 (0052 D2C extensions: 4 recommendations + 6 bundles + 5 subscriptions + 3 price rules) + 29 (0053 multi-vendor: 5 vendors + 5 vendor offers + 2 vendor commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders) + 3 (0054 strategy engine: 3 strategy_evaluations) + 5 (0055 ux delight: 5 ux_product_videos) + 30 (0056 p1 growth: 30 machine rows across 7 p1 entities) + 28 (0057 p2 growth: 6 brand_checks + 6 supplier_quality + 5 profit_allocations + 4 lab_scenarios + 7 tenants) + 22 (0058 agentic commerce: 7 agent_sessions + 6 checkout_sessions + 4 delegated_tokens + 5 order_webhooks) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("qa: checkout probe passes with store + variant + shipping rule, fails without the rule", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "qa-checkout");
  const pass = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "checkout_flow", {}));
  assert.equal(pass.status, "pass");
  assert.equal(pass.evidence.priceMinor, 1999);
  assert.equal(pass.incidentId, null, "a passing probe opens no incident");
  await runAsOrg(orgId, async (c) => c.query("DELETE FROM shipping_rules WHERE store_id = $1", [store.id]));
  const fail = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "checkout_flow", {}));
  assert.equal(fail.status, "fail");
  assert.ok(fail.incidentId);
  const incident = await runAsOrg(orgId, async (c) => getIncident(c, orgId, fail.incidentId));
  assert.equal(incident.severity, "critical");
  assert.equal(incident.probe, "checkout_flow");
  // Re-running the same failing probe dedups to the one incident.
  const again = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "checkout_flow", {}));
  assert.equal(again.incidentId, fail.incidentId);
  const incidents = await runAsOrg(orgId, async (c) => listIncidents(c, orgId, { probe: "checkout_flow" }));
  assert.equal(incidents.length, 1);
});

test("qa: psp probe passes with the secret set, fails without it; supplier sync follows freshness", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { variant } = await seedStore(orgId, "qa-psp");
  const saved = process.env.PSP_TEST_WEBHOOK_SECRET;
  process.env.PSP_TEST_WEBHOOK_SECRET = "qa-test-secret";
  try {
    const pass = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "psp_connectivity", {}));
    assert.equal(pass.status, "pass");
    assert.equal(pass.evidence.provider, "test");
  } finally {
    if (saved === undefined) delete process.env.PSP_TEST_WEBHOOK_SECRET;
    else process.env.PSP_TEST_WEBHOOK_SECRET = saved;
  }
  const noSecret = await runAsOrg(orgId, async (c) => {
    const had = process.env.PSP_TEST_WEBHOOK_SECRET;
    delete process.env.PSP_TEST_WEBHOOK_SECRET;
    try {
      return await runProbe(c, orgId, "psp_connectivity", {});
    } finally {
      if (had !== undefined) process.env.PSP_TEST_WEBHOOK_SECRET = had;
    }
  });
  assert.equal(noSecret.status, "fail");
  assert.match(noSecret.evidence.reason, /PSP_TEST_WEBHOOK_SECRET/);
  const none = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "supplier_sync", {}));
  assert.equal(none.status, "fail");
  assert.match(none.evidence.reason, /no inventory records/);
  await runAsOrg(orgId, async (c) => c.query(
    "INSERT INTO inventory_records (org_id, variant_id, available_quantity, last_synced_at) VALUES ($1, $2, 10, now())",
    [orgId, variant.id],
  ));
  const fresh = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "supplier_sync", {}));
  assert.equal(fresh.status, "pass");
  await runAsOrg(orgId, async (c) => c.query(
    "UPDATE inventory_records SET last_synced_at = now() - interval '2 days' WHERE variant_id = $1",
    [variant.id],
  ));
  const stale = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "supplier_sync", {}));
  assert.equal(stale.status, "fail");
  assert.equal(stale.evidence.staleCount, 1);
});

test("qa: webhook inbox, settlements and AI jobs probes read their real tables", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedStore(orgId, "qa-tables");
  const clean = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "webhook_inbox", {}));
  assert.equal(clean.status, "pass");
  const noBatch = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "settlement_import", {}));
  assert.equal(noBatch.status, "fail");
  const noJobs = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "ai_jobs", {}));
  assert.equal(noJobs.status, "pass");
  // A failed job in the last 24h fails the probe.
  const job = await runAsOrg(orgId, async (c) => createAiJob(c, orgId, { kind: "text", provider: "test", input: { prompt: "x" } }));
  await runAsOrg(orgId, async (c) => transitionAiJob(c, job.id, "running"));
  await runAsOrg(orgId, async (c) => transitionAiJob(c, job.id, "failed"));
  const failed = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "ai_jobs", {}));
  assert.equal(failed.status, "fail");
  assert.deepEqual(failed.evidence.jobIds, [job.id]);
  // A recent matched settlement batch passes; a variance batch fails.
  await runAsOrg(orgId, async (c) => c.query(
    `INSERT INTO settlement_batches (org_id, provider, batch_id, range_start, range_end, currency, captured_minor, refunded_minor, fees_minor, payout_minor, settlement_count, status)
     VALUES ($1, 'test', 'batch-1', now() - interval '1 day', now(), 'USD', 1000, 0, 0, 1000, 1, 'matched')`,
    [orgId],
  ));
  const matched = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "settlement_import", {}));
  assert.equal(matched.status, "pass");
  await runAsOrg(orgId, async (c) => c.query(
    `INSERT INTO settlement_batches (org_id, provider, batch_id, range_start, range_end, currency, captured_minor, refunded_minor, fees_minor, payout_minor, settlement_count, status)
     VALUES ($1, 'test', 'batch-2', now() - interval '1 day', now(), 'USD', 1000, 0, 0, 999, 1, 'variance')`,
    [orgId],
  ));
  const variance = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "settlement_import", {}));
  assert.equal(variance.status, "fail");
  assert.deepEqual(variance.evidence.varianceBatchIds, ["batch-2"]);
});

test("qa: stuck-payments probe finds an authorized-only order; recovery refuses without a policy and captures with one", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { order, orderNumber, session } = await seedAuthorizedPayment(orgId, "qa-stuck");
  const probe = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "stuck_payments", {}));
  assert.equal(probe.status, "fail");
  assert.equal(probe.evidence.authorizedOnly, 1);
  assert.deepEqual(probe.evidence.orderNumbers, [orderNumber]);
  const incidentId = probe.incidentId;
  // The capture path constructs its provider from the env secret.
  const savedSecret = process.env.PSP_TEST_WEBHOOK_SECRET;
  process.env.PSP_TEST_WEBHOOK_SECRET = "qa-test-secret";
  try {
    // No policy yet: the money-moving capture is refused, fail-closed.
    const refused = await runAsOrg(orgId, async (c) => attemptRecovery(c, orgId, incidentId, { action: "retry" }));
    assert.equal(refused.status, "failed");
    assert.equal(refused.result.code, "recovery_needs_approval");
    const stillStuck = await runAsOrg(orgId, async (c) => getIncident(c, orgId, incidentId));
    assert.equal(stillStuck.status, "failed", "a refused recovery leaves the incident failed, not resolved");
    // With a bounded-autonomy policy the capture runs and the incident resolves.
    await runAsOrg(orgId, async (c) => setPolicy(c, orgId, { authorityMode: "bounded_autonomy", marginFloorBps: 0, dailyAdBudgetMinor: 0 }));
    const recovered = await runAsOrg(orgId, async (c) => attemptRecovery(c, orgId, incidentId, { action: "retry" }));
    assert.equal(recovered.status, "succeeded");
    assert.equal(recovered.result.handled.captured, 1);
    assert.equal(recovered.result.probePasses, true);
    const resolved = await runAsOrg(orgId, async (c) => getIncident(c, orgId, incidentId));
    assert.equal(resolved.status, "resolved");
    const { rows: [orderRow] } = await runAsOrg(orgId, async (c) => c.query("SELECT status FROM merchant_orders WHERE id = $1", [order.id]));
    assert.equal(orderRow.status, "paid");
  } finally {
    if (savedSecret === undefined) delete process.env.PSP_TEST_WEBHOOK_SECRET;
    else process.env.PSP_TEST_WEBHOOK_SECRET = savedSecret;
  }
  void session;
});

test("qa: ai-jobs retry is refused as unsafe; escalation alerts and moves the incident to investigating", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedStore(orgId, "qa-escalate");
  const job = await runAsOrg(orgId, async (c) => createAiJob(c, orgId, { kind: "text", provider: "test", input: { prompt: "x" } }));
  await runAsOrg(orgId, async (c) => transitionAiJob(c, job.id, "running"));
  await runAsOrg(orgId, async (c) => transitionAiJob(c, job.id, "failed"));
  const probe = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "ai_jobs", {}));
  assert.equal(probe.status, "fail");
  const retry = await runAsOrg(orgId, async (c) => attemptRecovery(c, orgId, probe.incidentId, { action: "retry" }));
  assert.equal(retry.status, "failed");
  assert.match(retry.result.error, /no safe retry/);
  const escalated = await runAsOrg(orgId, async (c) => attemptRecovery(c, orgId, probe.incidentId, { action: "escalate" }));
  assert.equal(escalated.status, "succeeded");
  assert.equal(escalated.result.escalated, true);
  const incident = await runAsOrg(orgId, async (c) => getIncident(c, orgId, probe.incidentId));
  assert.equal(incident.status, "investigating");
  const { rows: alerts } = await runAsOrg(orgId, async (c) => c.query("SELECT trigger, severity FROM ai_alerts WHERE trigger = $1", [`incident:${probe.incidentId}`]));
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].severity, "low");
});

test("qa: checkout retry succeeds once the missing shipping rule exists; supplier failover names its fallback", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variant } = await seedStore(orgId, "qa-retry");
  await runAsOrg(orgId, async (c) => c.query("DELETE FROM shipping_rules WHERE store_id = $1", [store.id]));
  const probe = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "checkout_flow", {}));
  assert.equal(probe.status, "fail");
  await runAsOrg(orgId, async (c) => c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]));
  const recovered = await runAsOrg(orgId, async (c) => attemptRecovery(c, orgId, probe.incidentId, { action: "retry" }));
  assert.equal(recovered.status, "succeeded");
  assert.equal(recovered.result.probePasses, true);
  const resolved = await runAsOrg(orgId, async (c) => getIncident(c, orgId, probe.incidentId));
  assert.equal(resolved.status, "resolved");
  // Supplier sync: stale record + a verified fallback supplier with a
  // non-primary offer for the same variant.
  await runAsOrg(orgId, async (c) => c.query(
    "INSERT INTO inventory_records (org_id, variant_id, available_quantity, last_synced_at) VALUES ($1, $2, 5, now() - interval '3 days')",
    [orgId, variant.id],
  ));
  const stale = await runAsOrg(orgId, async (c) => runProbe(c, orgId, "supplier_sync", {}));
  assert.equal(stale.status, "fail");
  const fallback = await runAsOrg(orgId, async (c) => {
    const supplier = await registerSupplier(c, orgId, { name: "Fallback Supplier", adapter: "test" });
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'FB-TEE', 'Fallback T-Shirt') RETURNING id", [supplier.id]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1100, 'USD', false)", [variant.id, sp.id]);
    await walkCapability(c, orgId, { supplierId: supplier.id, capability: "create_order", to: "verified_sandbox", proof: "qa test" });
    return supplier;
  });
  const failover = await runAsOrg(orgId, async (c) => attemptRecovery(c, orgId, stale.incidentId, { action: "failover" }));
  assert.equal(failover.status, "failed", "failover names the fallback but does not switch it — the owner's yes is needed");
  assert.equal(failover.result.fallbackSupplierId, fallback.id);
  assert.equal(failover.result.fallbackSupplierName, "Fallback Supplier");
});

test("qa: runAllProbes runs all seven; RLS isolation hides another org's incidents", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  await seedStore(orgA, "qa-all-a");
  await seedStore(orgB, "qa-all-b");
  const results = await runAsOrg(orgA, async (c) => runAllProbes(c, orgA, {}));
  assert.equal(results.length, 7);
  assert.deepEqual(results.map((r) => r.probe), ["checkout_flow", "psp_connectivity", "supplier_sync", "webhook_inbox", "settlement_import", "ai_jobs", "stuck_payments"]);
  const byProbe = Object.fromEntries(results.map((r) => [r.probe, r.status]));
  assert.equal(byProbe.checkout_flow, "pass");
  assert.equal(byProbe.supplier_sync, "fail", "no inventory records in this org");
  assert.equal(byProbe.settlement_import, "fail", "no settlement batch in this org");
  const seenByB = await runAsOrg(orgB, async (c) => listIncidents(c, orgB, {}));
  assert.equal(seenByB.length, 0);
  const seenByA = await runAsOrg(orgA, async (c) => listIncidents(c, orgA, {}));
  assert.ok(seenByA.length >= 2);
  const history = await runAsOrg(orgA, async (c) => listProbes(c, orgA, {}));
  assert.equal(history.length, 7);
});
