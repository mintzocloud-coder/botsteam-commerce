import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { issueRefund } from "./refunds.mjs";
import { importSettlementBatch, reconcileSettlementBatch, resolveSettlementVariance } from "./settlements.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";

// Real-Postgres tests for P3-08 (settlement import and
// reconciliation). The PSP side runs on the P3-01 test adapter — no
// live PSP, no real money, no keys. The definition of done is
// "Captures/refunds/fees/payout report": a PSP batch is imported and
// reconciled against our own records in the same window, with
// per-field deltas and per-line statuses. Test files run serially
// (--test-concurrency=1) because every file resets the same
// disposable database.

let ctx;
const provider = createTestProvider({ webhookSecret: "p3-08-test-secret" });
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
  return { orderId: order.id, orderNumber, totalMinor: quotePriced.totalMinor };
}

async function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

async function seedPaidOrder(orgId, slug) {
  let seeded;
  await runAsOrg(orgId, async (c) => { seeded = await seedPlacedOrder(c, orgId, slug); });
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId: seeded.orderId, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
  });
  return { ...seeded, providerIntentId: session.providerIntentId };
}

function windowAroundNow() {
  return {
    from: new Date(Date.now() - 3600e3).toISOString(),
    to: new Date(Date.now() + 3600e3).toISOString(),
  };
}

test("p3-08: migration 0035 creates settlement tables with RLS forced + 3 new machine rows (state total 160)", { skip: !hasDb && skipReason }, async () => {
  for (const [table, cols] of [
    ["settlement_batches", ["id", "org_id", "provider", "batch_id", "range_start", "range_end", "currency", "captured_minor", "refunded_minor", "fees_minor", "payout_minor", "settlement_count", "captured_delta_minor", "refunded_delta_minor", "fees_delta_minor", "payout_delta_minor", "count_delta", "status", "resolution_note", "created_at", "updated_at"]],
    ["settlement_lines", ["id", "batch_id", "org_id", "ref_type", "ref", "amount_minor", "fee_minor", "tax_minor", "status", "created_at"]],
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
  assert.equal(total.n, 841, "157 + 3 (0035 settlement_batches) + 11 (0036 supplier_capabilities) + 32 (0038 ai manager: 4 agents + 9 opportunities + 7 plans + 6 executions + 3 approvals + 4 alerts) + 5 (0040 ai_experiments) + 6 (0041 ai_workflows) + 7 (0042 ai_launch_flows) + 5 (0043 ai_simulations) + 16 (0044 excel import: 12 import_jobs + 4 import_job_rows) + 10 (0045 self-evaluation: 3 ai_predictions + 7 ai_rule_weights) + 18 (0046 qa: 13 ai_incidents + 5 ai_recoveries) + 5 (0047 truth: 5 ai_reconciliation_runs) = 353 + 8 (0049 multi-store part 2: 4 store_psp_configs + 4 store_policies) + 4 (0050 multi-store part 3: 4 store_marketing_budgets) + 29 (0051 B2B core: 5 companies + 4 price lists + 7 RFQs + 6 quotations + 7 POs) + 18 (0052 D2C extensions: 4 recommendations + 6 bundles + 5 subscriptions + 3 price rules) + 29 (0053 multi-vendor: 5 vendors + 5 vendor offers + 2 vendor commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders) + 3 (0054 strategy engine: 3 strategy_evaluations) + 5 (0055 ux delight: 5 ux_product_videos) + 30 (0056 p1 growth: 30 machine rows across 7 p1 entities) + 28 (0057 p2 growth: 6 brand_checks + 6 supplier_quality + 5 profit_allocations + 4 lab_scenarios + 7 tenants) + 22 (0058 agentic commerce: 7 agent_sessions + 6 checkout_sessions + 4 delegated_tokens + 5 order_webhooks) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const { rows: edges } = await ctx.app.query(
    "SELECT from_status, to_status FROM state_transitions WHERE entity = 'settlement_batches' ORDER BY from_status NULLS FIRST, to_status",
  );
  assert.deepEqual(edges, [
    { from_status: null, to_status: "matched" },
    { from_status: null, to_status: "variance" },
    { from_status: "variance", to_status: "resolved" },
  ]);
});

test("p3-08: importing the simulated batch reconciles clean — matched, all deltas zero, lines matched", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "settle-match");
  const { from, to } = windowAroundNow();
  let simulated;
  await runAsOrg(orgId, async (c) => {
    simulated = await provider.simulateSettlementBatch(c, { from, to, currency: "USD", batchId: "test_settle_match" });
  });
  let result;
  await runAsOrg(orgId, async (c) => {
    result = await importSettlementBatch(c, orgId, simulated);
  });
  assert.equal(result.duplicate, false);
  assert.equal(result.status, "matched");
  assert.deepEqual(result.deltas, { capturedDeltaMinor: 0, refundedDeltaMinor: 0, feesDeltaMinor: 0, payoutDeltaMinor: 0, countDelta: 0 });
  assert.equal(result.ours.capturedMinor, paid.totalMinor);
  assert.equal(result.ours.settlementCount, 1);
  let lines;
  await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT ref_type, status FROM settlement_lines WHERE batch_id = $1", [result.batchId]);
    lines = rows;
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].ref_type, "capture");
  assert.equal(lines[0].status, "matched");
});

test("p3-08: a tampered batch is a variance with the right deltas; the payout arithmetic is refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "settle-variance");
  const { from, to } = windowAroundNow();
  let simulated;
  await runAsOrg(orgId, async (c) => {
    simulated = await provider.simulateSettlementBatch(c, { from, to, currency: "USD", batchId: "test_settle_variance" });
  });
  // Tamper the PSP's claim, totals only (no lines): captured +1,
  // payout +1 (the PSP's arithmetic still holds) — variance via the
  // totals, not the lines.
  const tampered = { ...simulated, lines: [], capturedMinor: simulated.capturedMinor + 1, payoutMinor: simulated.payoutMinor + 1 };
  let result;
  await runAsOrg(orgId, async (c) => {
    result = await importSettlementBatch(c, orgId, tampered);
  });
  assert.equal(result.status, "variance");
  assert.equal(result.deltas.capturedDeltaMinor, 1);
  assert.equal(result.deltas.payoutDeltaMinor, 1);
  assert.equal(result.deltas.refundedDeltaMinor, 0);

  // Tamper the capture LINE as well (totals stay consistent with the
  // lines): the line no longer matches our event — variance via an
  // unmatched line.
  const tamperedLine = {
    ...simulated, batchId: "test_settle_line",
    capturedMinor: simulated.capturedMinor + 1, payoutMinor: simulated.payoutMinor + 1,
    lines: [{ ...simulated.lines[0], amountMinor: simulated.lines[0].amountMinor + 1 }],
  };
  let lineResult;
  await runAsOrg(orgId, async (c) => {
    lineResult = await importSettlementBatch(c, orgId, tamperedLine);
  });
  assert.equal(lineResult.status, "variance");
  let lineStatus;
  await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM settlement_lines WHERE batch_id = $1", [lineResult.batchId]);
    lineStatus = row.status;
  });
  assert.equal(lineStatus, "unmatched");

  // The PSP's own arithmetic must hold: payout off by 1 is refused.
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      await importSettlementBatch(c, orgId, { ...simulated, batchId: "test_settle_bad_math", payoutMinor: simulated.payoutMinor + 1 });
    }),
    (err) => err.code === "invalid_settlement_batch",
  );
});

test("p3-08: re-importing the same batch is idempotent — one row, duplicate flag, re-reconciled", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedPaidOrder(orgId, "settle-reimport");
  const { from, to } = windowAroundNow();
  let simulated;
  await runAsOrg(orgId, async (c) => {
    simulated = await provider.simulateSettlementBatch(c, { from, to, currency: "USD", batchId: "test_settle_reimport" });
  });
  let first;
  let second;
  await runAsOrg(orgId, async (c) => {
    first = await importSettlementBatch(c, orgId, simulated);
    second = await importSettlementBatch(c, orgId, simulated);
  });
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.batchId, first.batchId);
  assert.equal(second.status, "matched");
  let n;
  await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM settlement_batches WHERE org_id = $1", [orgId]);
    n = row.n;
  });
  assert.equal(n, 1);
});

test("p3-08: a late refund turns a matched batch into a variance; resolving it needs a note and locks it", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "settle-late-refund");
  const { from, to } = windowAroundNow();
  let simulated;
  await runAsOrg(orgId, async (c) => {
    simulated = await provider.simulateSettlementBatch(c, { from, to, currency: "USD", batchId: "test_settle_late" });
  });
  let imported;
  await runAsOrg(orgId, async (c) => {
    imported = await importSettlementBatch(c, orgId, simulated);
  });
  assert.equal(imported.status, "matched");
  await runAsOrg(orgId, async (c) => {
    await issueRefund(c, orgId, provider, { providerIntentId: paid.providerIntentId, amountMinor: 2000, reason: "late return" });
  });
  let reconciled;
  await runAsOrg(orgId, async (c) => {
    reconciled = await reconcileSettlementBatch(c, orgId, imported.batchId);
  });
  assert.equal(reconciled.status, "variance");
  assert.equal(reconciled.deltas.refundedDeltaMinor, -2000, "the batch says 0 refunded, we now have 2000");
  assert.equal(reconciled.deltas.payoutDeltaMinor, 2000);
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      await resolveSettlementVariance(c, orgId, { batchId: imported.batchId, note: "" });
    }),
    (err) => err.code === "invalid_resolution_note",
  );
  let resolved;
  await runAsOrg(orgId, async (c) => {
    resolved = await resolveSettlementVariance(c, orgId, { batchId: imported.batchId, note: "refund after settlement — timing, expected" });
  });
  assert.equal(resolved.status, "resolved");
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      await reconcileSettlementBatch(c, orgId, imported.batchId);
    }),
    (err) => err.code === "settlement_resolved",
  );
});
