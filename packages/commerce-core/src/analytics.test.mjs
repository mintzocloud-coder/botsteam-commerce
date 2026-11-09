import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { issueRefund } from "./refunds.mjs";
import { importSettlementBatch } from "./settlements.mjs";
import {
  ANALYTICS_EVENT_TYPES,
  METRIC_DEFINITIONS,
  recordAnalyticsEvent,
  listMetrics,
  computeOrderMargin,
  getExecutiveDashboard,
} from "./analytics.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";

// Real-Postgres tests for the P5 analytics foundation (P5-01
// taxonomy, P5-02 fact ingestion, P5-04 finance projections, P5-05
// metric registry, P5-06 executive dashboard). Every number in the
// projections comes from a real record; a missing input makes the
// margin NULL and the row 'partial' — never zero. Test files run
// serially (--test-concurrency=1) because every file resets the same
// disposable database.

let ctx;
const provider = createTestProvider({ webhookSecret: "p5-test-secret" });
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
  return { orderId: order.id, orderNumber, variantId: variant.id, totalMinor: quotePriced.totalMinor };
}

async function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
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
    });
  }
  if (withSettlement) {
    const from = new Date(Date.now() - 3600e3).toISOString();
    const to = new Date(Date.now() + 3600e3).toISOString();
    await runAsOrg(orgId, async (c) => {
      const batch = await provider.simulateSettlementBatch(c, { from, to, currency: "USD", batchId: `test_p5_${slug}` });
      await importSettlementBatch(c, orgId, batch);
    });
  }
  return { ...seeded, providerIntentId: session.providerIntentId };
}

test("p5: migration 0037 creates analytics tables with RLS forced + no new machine rows (0037 itself adds none; total 841 after 0075)", { skip: !hasDb && skipReason }, async () => {
  for (const [table, cols] of [
    ["analytics_facts", ["id", "org_id", "event_type", "source", "source_event_id", "occurred_at", "received_at", "payload", "quality", "created_at"]],
    ["order_margins", ["id", "org_id", "order_id", "currency", "revenue_minor", "refunded_minor", "chargeback_minor", "supplier_cost_minor", "freight_minor", "tax_minor", "psp_fees_minor", "realized_margin_minor", "margin_status", "lineage", "computed_at"]],
    ["metric_definitions", ["id", "org_id", "name", "description", "unit", "zero_denominator", "created_at"]],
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
  assert.equal(total.n, 841, "no machine rows in 0037 — facts are append-only, projections are recomputed, definitions are config (0038 adds 32, 0040 adds 5, 0041 adds 6, 0042 adds 7, 0043 adds 5, 0044 adds 16, 0045 adds 10, 0046 adds 18, 0047 adds 5, 0048 adds 18, 0049 adds 8, 0050 adds 4, 0051 adds 29, 0052 adds 18, 0053 adds 29, 0054 adds 3, 0055 adds 5, 0056 adds 30, 0057 adds 28, 0058 adds 22, 0059 adds 22, 0060 adds 10, 0061 adds 4, 0062 adds 18, 0063 adds 17, 0064 adds 47, 0065 adds 40) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("p5: the taxonomy refuses unknown and consent-gated events; ingestion dedups and flags late arrival", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "p5-tax", "P5 Tax Org"]);
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      await recordAnalyticsEvent(c, orgId, { type: "not_a_type", sourceEventId: "x1", occurredAt: new Date().toISOString() });
    }),
    (err) => err.code === "analytics_event_unknown_type",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      await recordAnalyticsEvent(c, orgId, { type: "page_view", sourceEventId: "x2", occurredAt: new Date().toISOString() });
    }),
    (err) => err.code === "analytics_event_not_implemented",
  );
  assert.equal(ANALYTICS_EVENT_TYPES.page_view.consentRequired, true);
  let first;
  let second;
  let late;
  await runAsOrg(orgId, async (c) => {
    first = await recordAnalyticsEvent(c, orgId, { type: "order_paid", sourceEventId: "evt-1", occurredAt: new Date().toISOString(), payload: { order: "ORD-1" } });
    second = await recordAnalyticsEvent(c, orgId, { type: "order_paid", sourceEventId: "evt-1", occurredAt: new Date().toISOString(), payload: { order: "ORD-1" } });
    late = await recordAnalyticsEvent(c, orgId, { type: "order_paid", sourceEventId: "evt-2", occurredAt: new Date(Date.now() - 48 * 3600e3).toISOString() });
  });
  assert.equal(first.duplicate, false);
  assert.equal(first.quality, "on_time");
  assert.equal(second.duplicate, true);
  assert.equal(second.quality, "duplicate");
  assert.equal(late.quality, "late");
  let n;
  await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM analytics_facts WHERE org_id = $1", [orgId]);
    n = row.n;
  });
  assert.equal(n, 2, "the duplicate was not stored twice");
});

test("p5: a complete margin is computed from real records — revenue less refunds, chargebacks, cost, freight, tax and PSP fees", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "p5-complete", { withOffer: true, withSettlement: true });
  let margin;
  await runAsOrg(orgId, async (c) => {
    margin = await computeOrderMargin(c, orgId, paid.orderId);
  });
  // Revenue 4947 - refunded 0 - chargeback 0 - supplier cost 2x1000 - freight 499 - tax 450 - PSP fees 0 = 1998.
  assert.equal(margin.marginStatus, "complete");
  assert.equal(margin.revenueMinor, 4947);
  assert.equal(margin.supplierCostMinor, 2000);
  assert.equal(margin.pspFeesMinor, 0);
  assert.equal(margin.realizedMarginMinor, 1998);
  assert.deepEqual(margin.missing, []);
});

test("p5: a missing supplier offer makes the margin partial (unknown, never zero)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "p5-partial", { withOffer: false, withSettlement: true });
  let margin;
  await runAsOrg(orgId, async (c) => {
    margin = await computeOrderMargin(c, orgId, paid.orderId);
  });
  assert.equal(margin.marginStatus, "partial");
  assert.equal(margin.realizedMarginMinor, null);
  assert.equal(margin.supplierCostMinor, null);
  assert.ok(margin.missing.some((m) => m.includes("supplier cost")));
});

test("p5: a late refund is reflected in the margin, and the dashboard aggregates it", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "p5-refund", { withOffer: true, withSettlement: true });
  await runAsOrg(orgId, async (c) => {
    await issueRefund(c, orgId, provider, { providerIntentId: paid.providerIntentId, amountMinor: 2000, reason: "return" });
  });
  let margin;
  await runAsOrg(orgId, async (c) => {
    margin = await computeOrderMargin(c, orgId, paid.orderId);
  });
  // 4947 - 2000 refund - 2000 cost - 499 freight - 450 tax - 0 fees = -2.
  assert.equal(margin.marginStatus, "complete");
  assert.equal(margin.refundedMinor, 2000);
  assert.equal(margin.realizedMarginMinor, -2);
  const from = new Date(Date.now() - 3600e3).toISOString();
  const to = new Date(Date.now() + 3600e3).toISOString();
  let dashboard;
  await runAsOrg(orgId, async (c) => {
    dashboard = await getExecutiveDashboard(c, orgId, { from, to, currency: "USD" });
  });
  assert.equal(dashboard.ordersPaid, 1);
  assert.equal(dashboard.revenueMinor, 2947, "4947 captured less 2000 refunded");
  assert.equal(dashboard.averageOrderValueMinor, 2947);
  assert.equal(dashboard.realizedMarginMinor, -2);
  assert.equal(dashboard.completeMargins, 1);
  assert.equal(dashboard.partialMargins, 0);
});

test("p5: an empty window has zero rates, not a division error", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "p5-empty", "P5 Empty Org"]);
  });
  const from = new Date("2030-01-01T00:00:00Z").toISOString();
  const to = new Date("2030-02-01T00:00:00Z").toISOString();
  let dashboard;
  await runAsOrg(orgId, async (c) => {
    dashboard = await getExecutiveDashboard(c, orgId, { from, to, currency: "USD" });
  });
  assert.equal(dashboard.ordersPaid, 0);
  assert.equal(dashboard.revenueMinor, 0);
  assert.equal(dashboard.averageOrderValueMinor, 0);
  assert.equal(dashboard.refundRate, 0);
  assert.equal(dashboard.chargebackRate, 0);
  assert.equal(dashboard.marginRate, 0);
  assert.equal(dashboard.margins.length, 0);
});

test("p5: the metric registry lists the nine canonical definitions", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "p5-metrics", "P5 Metrics Org"]);
  });
  let metrics;
  await runAsOrg(orgId, async (c) => {
    metrics = await listMetrics(c, orgId);
  });
  assert.equal(metrics.length, 9);
  assert.equal(metrics.length, METRIC_DEFINITIONS.length);
  assert.ok(metrics.every((m) => m.source === "canonical"));
  assert.equal(metrics.find((m) => m.name === "realized_margin").unit, "minor");
});
