import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { issueRefund, recordChargeback, resolveChargeback } from "./refunds.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";

// Real-Postgres tests for P3-07 (full/partial refund and chargeback
// model). The PSP side runs on the P3-01 test adapter — no live PSP,
// no real money, no keys. The definition of done is "ledger
// reversals, PSP test-mode proof": every refund and every chargeback
// posts a balanced ledger journal, and the order only walks when
// money is gone for good. Test files run serially
// (--test-concurrency=1) because every file resets the same
// disposable database.

let ctx;
const provider = createTestProvider({ webhookSecret: "p3-07-test-secret" });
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

async function seedPlacedOrder(client, orgId, slug, currency = "USD") {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, 'US') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`, currency],
  );
  const variantIds = [];
  const quoteIds = [];
  for (const [name, qty] of [["a", 2], ["b", 1]]) {
    const { rows: [product] } = await client.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, `${slug}-${name}`, `${slug} ${name}`],
    );
    const { rows: [variant] } = await client.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, $3, 'active') RETURNING id",
      [product.id, `${slug}-${name}-SKU`, currency],
    );
    const { rows: [quote] } = await client.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, $2, now(), now() + interval '1 hour') RETURNING id",
      [variant.id, currency],
    );
    variantIds.push({ variantId: variant.id, qty });
    quoteIds.push(quote.id);
  }
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, now() + interval '1 day') RETURNING id",
    [store.id, tokenHash(`${slug}-cart`), currency],
  );
  for (const { variantId, qty } of variantIds) {
    await client.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1999, $4)", [cart.id, variantId, qty, currency]);
  }
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, $2, now() + interval '1 hour') RETURNING id",
    [cart.id, currency],
  );
  for (let i = 0; i < variantIds.length; i += 1) {
    await client.query(
      "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 1999, $5)",
      [checkout.id, variantIds[i].variantId, quoteIds[i], variantIds[i].qty, currency],
    );
  }
  await client.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, $3)", [orgId, store.id, currency]);
  await client.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
  const quote = await priceCheckout(client, { checkoutId: checkout.id, country: "US" });
  const { rows: [customer] } = await client.query(
    "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
    [orgId, "buyer@example.test", "Test Buyer"],
  );
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
     VALUES ($1, $2, $3, 'placed', $4, $5, $6, $7, $8, $9) RETURNING id`,
    [store.id, checkout.id, orderNumber, currency, customer.id, quote.freightMinor, quote.taxMinor, quote.discountMinor, quote.id],
  );
  for (let i = 0; i < variantIds.length; i += 1) {
    await client.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 1999, $5)",
      [order.id, variantIds[i].variantId, quoteIds[i], variantIds[i].qty, currency],
    );
  }
  return { orderId: order.id, orderNumber, totalMinor: quote.totalMinor, quoteId: quote.id };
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

async function orderStatus(orgId, orderId) {
  let status;
  await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [orderId]);
    status = row.status;
  });
  return status;
}

async function ledgerSums(orgId) {
  let rows;
  await runAsOrg(orgId, async (c) => {
    const { rows: r } = await c.query(
      `SELECT la.code, le.entry_type, SUM(le.amount_minor)::int AS total
         FROM ledger_entries le JOIN ledger_accounts la ON la.id = le.account_id
        WHERE le.org_id = $1 GROUP BY la.code, le.entry_type ORDER BY la.code, le.entry_type`,
      [orgId],
    );
    rows = r;
  });
  return rows;
}

async function outboxCount(orgId, eventType) {
  let n;
  await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM outbox_messages WHERE org_id = $1 AND event_type = $2", [orgId, eventType]);
    n = row.n;
  });
  return n;
}

test("p3-07: migration 0034 creates chargebacks with RLS forced + 6 new machine rows (state total 160)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'chargebacks' ORDER BY ordinal_position",
  );
  assert.deepEqual(rows.map((r) => r.column_name), ["id", "org_id", "order_id", "payment_intent_id", "amount_minor", "fee_minor", "currency", "reason", "status", "provider_chargeback_id", "created_at", "updated_at"]);
  const { rows: rls } = await ctx.app.query(
    "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = 'chargebacks'",
  );
  assert.equal(rls[0].relrowsecurity, true);
  assert.equal(rls[0].relforcerowsecurity, true);
  const { rows: [total] } = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.n, 841, "157 + 3 (0035 settlement_batches) + 11 (0036 supplier_capabilities) + 32 (0038 ai manager: 4 agents + 9 opportunities + 7 plans + 6 executions + 3 approvals + 4 alerts) + 5 (0040 ai_experiments) + 6 (0041 ai_workflows) + 7 (0042 ai_launch_flows) + 5 (0043 ai_simulations) + 16 (0044 excel import: 12 import_jobs + 4 import_job_rows) + 10 (0045 self-evaluation: 3 ai_predictions + 7 ai_rule_weights) + 18 (0046 qa: 13 ai_incidents + 5 ai_recoveries) + 5 (0047 truth: 5 ai_reconciliation_runs) = 353 + 8 (0049 multi-store part 2: 4 store_psp_configs + 4 store_policies) + 4 (0050 multi-store part 3: 4 store_marketing_budgets) + 29 (0051 B2B core: 5 companies + 4 price lists + 7 RFQs + 6 quotations + 7 POs) + 18 (0052 D2C extensions: 4 recommendations + 6 bundles + 5 subscriptions + 3 price rules) + 29 (0053 multi-vendor: 5 vendors + 5 vendor offers + 2 vendor commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders) + 3 (0054 strategy engine: 3 strategy_evaluations) + 5 (0055 ux delight: 5 ux_product_videos) + 30 (0056 p1 growth: 30 machine rows across 7 p1 entities) + 28 (0057 p2 growth: 6 brand_checks + 6 supplier_quality + 5 profit_allocations + 4 lab_scenarios + 7 tenants) + 22 (0058 agentic commerce: 7 agent_sessions + 6 checkout_sessions + 4 delegated_tokens + 5 order_webhooks) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const { rows: edges } = await ctx.app.query(
    "SELECT from_status, to_status FROM state_transitions WHERE entity = 'chargebacks' ORDER BY from_status NULLS FIRST, to_status",
  );
  assert.deepEqual(edges, [
    { from_status: null, to_status: "opened" },
    { from_status: "opened", to_status: "accepted" },
    { from_status: "opened", to_status: "lost" },
    { from_status: "opened", to_status: "won" },
  ]);
});

test("p3-07: a full refund walks the order to refunded, posts a balanced ledger reversal, and signals the supplier", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "refund-full");
  let result;
  await runAsOrg(orgId, async (c) => {
    result = await issueRefund(c, orgId, provider, { providerIntentId: paid.providerIntentId, amountMinor: paid.totalMinor, reason: "buyer asked" });
  });
  assert.equal(result.refund.status, "succeeded");
  assert.equal(result.order.status, "refunded");
  assert.equal(await orderStatus(orgId, paid.orderId), "refunded");
  assert.deepEqual(await ledgerSums(orgId), [
    { code: "cash", entry_type: "credit", total: paid.totalMinor },
    { code: "refunds", entry_type: "debit", total: paid.totalMinor },
  ]);
  assert.equal(await outboxCount(orgId, "order.refunded"), 1);
});

test("p3-07: a partial refund on a paid order walks to partially_refunded, a second one completes it", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "refund-partial");
  await runAsOrg(orgId, async (c) => {
    await issueRefund(c, orgId, provider, { providerIntentId: paid.providerIntentId, amountMinor: 2000, reason: "one item damaged" });
  });
  assert.equal(await orderStatus(orgId, paid.orderId), "partially_refunded");
  await runAsOrg(orgId, async (c) => {
    await issueRefund(c, orgId, provider, { providerIntentId: paid.providerIntentId, amountMinor: paid.totalMinor - 2000, reason: "rest of the order" });
  });
  assert.equal(await orderStatus(orgId, paid.orderId), "refunded");
  const sums = await ledgerSums(orgId);
  assert.equal(sums.find((r) => r.code === "refunds" && r.entry_type === "debit").total, paid.totalMinor);
  assert.equal(sums.find((r) => r.code === "cash" && r.entry_type === "credit").total, paid.totalMinor);
});

test("p3-07: the refund ceiling refuses an over-refund, and a placed order cannot be refunded", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "refund-ceiling");
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      await issueRefund(c, orgId, provider, { providerIntentId: paid.providerIntentId, amountMinor: paid.totalMinor + 1, reason: "too much" });
    }),
    (err) => err.code === "refund_exceeds_total",
  );
  assert.equal(await orderStatus(orgId, paid.orderId), "paid");

  const orgPlaced = randomUUID();
  let placed;
  await runAsOrg(orgPlaced, async (c) => { placed = await seedPlacedOrder(c, orgPlaced, "refund-placed"); });
  let session;
  await runAsOrg(orgPlaced, async (c) => {
    session = await createPaymentSession(c, orgPlaced, provider, { orderId: placed.orderId, buyer: BUYER });
  });
  await assert.rejects(
    runAsOrg(orgPlaced, async (c) => {
      await issueRefund(c, orgPlaced, provider, { providerIntentId: session.providerIntentId, amountMinor: 100, reason: "not paid yet" });
    }),
    (err) => err.code === "order_not_refundable",
  );
});

test("p3-07: an opened chargeback takes the money (ledger) but never moves the order; won returns it", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "cb-open-won");
  let opened;
  await runAsOrg(orgId, async (c) => {
    opened = await recordChargeback(c, orgId, {
      providerIntentId: paid.providerIntentId, amountMinor: 2000, feeMinor: 1500,
      reason: "fraud claim", providerChargebackId: "cb_test_open_won",
    });
  });
  assert.equal(opened.chargeback.status, "opened");
  assert.equal(await orderStatus(orgId, paid.orderId), "paid", "an opened dispute never moves the order");
  let sums = await ledgerSums(orgId);
  assert.equal(sums.find((r) => r.code === "refunds" && r.entry_type === "debit").total, 2000);
  assert.equal(sums.find((r) => r.code === "chargeback-fees" && r.entry_type === "debit").total, 1500);
  assert.equal(sums.find((r) => r.code === "cash" && r.entry_type === "credit").total, 3500);
  await runAsOrg(orgId, async (c) => {
    await resolveChargeback(c, orgId, { chargebackId: opened.chargeback.id, outcome: "won" });
  });
  assert.equal(await orderStatus(orgId, paid.orderId), "paid");
  sums = await ledgerSums(orgId);
  assert.equal(sums.find((r) => r.code === "cash" && r.entry_type === "debit").total, 3500, "the won chargeback returns the money");
  assert.equal(sums.find((r) => r.code === "chargeback-fees" && r.entry_type === "credit").total, 1500);
});

test("p3-07: a lost chargeback walks the order like a refund; a duplicate provider id is refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "cb-lost");
  let opened;
  await runAsOrg(orgId, async (c) => {
    opened = await recordChargeback(c, orgId, {
      providerIntentId: paid.providerIntentId, amountMinor: 2000, feeMinor: 0,
      reason: "fraud claim", providerChargebackId: "cb_test_lost",
    });
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      await recordChargeback(c, orgId, {
        providerIntentId: paid.providerIntentId, amountMinor: 100, feeMinor: 0,
        reason: "same dispute twice", providerChargebackId: "cb_test_lost",
      });
    }),
    (err) => err.code === "chargeback_duplicate",
  );
  let result;
  await runAsOrg(orgId, async (c) => {
    result = await resolveChargeback(c, orgId, { chargebackId: opened.chargeback.id, outcome: "lost" });
  });
  assert.equal(result.order.status, "partially_refunded");
  assert.equal(await orderStatus(orgId, paid.orderId), "partially_refunded");
  let second;
  await runAsOrg(orgId, async (c) => {
    second = await recordChargeback(c, orgId, {
      providerIntentId: paid.providerIntentId, amountMinor: paid.totalMinor - 2000, feeMinor: 0,
      reason: "second dispute", providerChargebackId: "cb_test_lost_2",
    });
    result = await resolveChargeback(c, orgId, { chargebackId: second.chargeback.id, outcome: "lost" });
  });
  assert.equal(result.order.status, "refunded");
  assert.equal(await orderStatus(orgId, paid.orderId), "refunded");
  assert.equal(await outboxCount(orgId, "order.refunded"), 2);
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      await resolveChargeback(c, orgId, { chargebackId: opened.chargeback.id, outcome: "won" });
    }),
    (err) => err.code === "chargeback_not_open",
  );
});

test("p3-07: a chargeback above what is left is refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "cb-ceiling");
  await runAsOrg(orgId, async (c) => {
    await issueRefund(c, orgId, provider, { providerIntentId: paid.providerIntentId, amountMinor: paid.totalMinor - 1000, reason: "most of it" });
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      await recordChargeback(c, orgId, {
        providerIntentId: paid.providerIntentId, amountMinor: 1001, feeMinor: 0,
        reason: "more than is left", providerChargebackId: "cb_test_ceiling",
      });
    }),
    (err) => err.code === "chargeback_exceeds_total",
  );
});
