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
import { createTestProvider } from "../../psp/src/test-provider.mjs";

// Real-Postgres tests for Phase 4 v2: Business Memory, the
// Experimentation Lab, the Opportunity Radar and Risk & Fraud.
// Every score carries its inputs; a value with no record is
// unknown, never zero — and a winner is never declared on too
// few samples.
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


test("v2 memory: a memory needs a source, recalls by kind, and an expired memory is never returned", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "v2-mem", "v2-mem Org"]);
    await assert.rejects(
      recordMemory(c, orgId, { kind: "fact", title: "No source", facts: {}, source: "  " }),
      /needs a source/,
    );
    const fact = await recordMemory(c, orgId, { kind: "fact", title: "Widget sells", facts: { units: 2 }, source: "order ORD-000001", confidence: 80 });
    const lesson = await recordMemory(c, orgId, { kind: "lesson", title: "Cheap freight wins", facts: {}, source: "settlement test_p5_admin", confidence: 60 });
    const stale = await recordMemory(c, orgId, { kind: "fact", title: "Old price", facts: { price: 1999 }, source: "price_quotes", confidence: 90, expiresAt: new Date(Date.now() - 1000).toISOString() });
    const all = await recallMemories(c, orgId, {});
    assert.equal(all.length, 2, "the expired memory is not recalled");
    assert.equal(all[0].title, "Widget sells", "highest confidence first");
    const facts = await recallMemories(c, orgId, { kind: "fact" });
    assert.equal(facts.length, 1);
    await forgetMemory(c, orgId, lesson.id);
    assert.equal((await recallMemories(c, orgId, {})).length, 1);
    void fact; void stale;
  });
});

test("v2 experiments: draft -> running -> outcomes -> a winner only on enough samples", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "v2-exp", "v2-exp Org"]);
    const experiment = await createExperiment(c, orgId, { name: "Headline test", hypothesis: "A shorter headline converts better", variantA: { headline: "Buy now" }, variantB: { headline: "Buy the widget now" }, metric: "conversion" });
    assert.equal(experiment.status, "draft");
    await assert.rejects(
      recordOutcome(c, orgId, experiment.id, { variant: "a", visitors: 10, conversions: 1 }),
      (err) => err.code === "experiment_not_running",
    );
    await transitionExperiment(c, orgId, experiment.id, "running");
    await recordOutcome(c, orgId, experiment.id, { variant: "a", visitors: 120, conversions: 12 });
    await recordOutcome(c, orgId, experiment.id, { variant: "b", visitors: 120, conversions: 24 });
    const concluded = await concludeExperiment(c, orgId, experiment.id);
    assert.equal(concluded.status, "concluded");
    assert.equal(concluded.result.winner, "b");
    assert.equal(concluded.result.variantA.rate, 0.1);
    assert.equal(concluded.result.variantB.rate, 0.2);
    assert.equal(concluded.result.enoughSamples, true);
    await assert.rejects(
      recordOutcome(c, orgId, experiment.id, { variant: "a", visitors: 1, conversions: 0 }),
      (err) => err.code === "experiment_not_running",
    );
    // Too few samples: the rates are shown, no winner is named.
    const small = await createExperiment(c, orgId, { name: "Tiny test", hypothesis: "Anything", variantA: {}, variantB: {} });
    await transitionExperiment(c, orgId, small.id, "running");
    await recordOutcome(c, orgId, small.id, { variant: "a", visitors: 10, conversions: 5 });
    await recordOutcome(c, orgId, small.id, { variant: "b", visitors: 10, conversions: 1 });
    const smallResult = await concludeExperiment(c, orgId, small.id);
    assert.equal(smallResult.result.winner, null);
    assert.equal(smallResult.result.enoughSamples, false);
    assert.match(smallResult.result.note, /Too few samples/);
    assert.equal(smallResult.result.variantA.rate, 0.5);
  });
});

test("v2 radar: all four rules fire on real rows, and a second scan creates nothing", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let storeId;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedPaidOrder(orgId, "v2-radar", { withOffer: true });
    storeId = seeded.storeId;
    // R3: a campaign that spent 5000 and returned 1000 (ROAS 0.2).
    const { rows: [campaign] } = await c.query(
      "INSERT INTO ad_campaigns (org_id, store_id, platform, name, status, currency) VALUES ($1, $2, 'meta', 'Winter Sale', 'active', 'USD') RETURNING id",
      [orgId, storeId],
    );
    await c.query(
      "INSERT INTO ad_metrics (org_id, store_id, campaign_id, metric_date, spend_minor, impressions, clicks, conversions, revenue_minor, source) VALUES ($1, $2, $3, CURRENT_DATE, 5000, 1000, 10, 1, 1000, 'manual')",
      [orgId, storeId, campaign.id],
    );
    // R2: a competitor 20% below our 1999 price (1599).
    const { rows: [competitor] } = await c.query(
      "INSERT INTO competitors (org_id, store_id, name) VALUES ($1, $2, 'Cheap Co') RETURNING id",
      [orgId, storeId],
    );
    const { rows: [product] } = await c.query("SELECT id FROM products WHERE store_id = $1 LIMIT 1", [storeId]);
    await c.query(
      "INSERT INTO competitor_prices (org_id, store_id, competitor_id, product_id, price_minor, currency, source) VALUES ($1, $2, $3, $4, 1599, 'USD', 'manual')",
      [orgId, storeId, competitor.id, product.id],
    );
    // R4: a second variant with a primary offer and zero orders.
    const { rows: [variant2] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, 'v2-radar-SKU2', 2999, 'USD', 'active') RETURNING id",
      [product.id],
    );
    const { rows: [supplier] } = await c.query("SELECT id FROM suppliers WHERE org_id = $1 LIMIT 1", [orgId]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'SUP-TEE-2', 'Test T-Shirt 2') RETURNING id", [supplier.id]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1500, 'USD', true)", [variant2.id, sp.id]);
  });
  const first = await runAsOrg(orgId, async (c) => scanOpportunities(c, orgId, { ...windowAroundNow(), currency: "USD" }));
  assert.equal(first.created.length, 4, `expected one opportunity per rule, got ${JSON.stringify(first.created.map((r) => r.rule))}`);
  assert.deepEqual(first.created.map((r) => r.rule).sort(), ["R1", "R2", "R3", "R4"]);
  const r1 = first.created.find((r) => r.rule === "R1");
  assert.match(r1.source, /radar:r1:/);
  const second = await runAsOrg(orgId, async (c) => scanOpportunities(c, orgId, { ...windowAroundNow(), currency: "USD" }));
  assert.equal(second.created.length, 0, "the second scan must not duplicate open opportunities");
  assert.equal(second.skipped.length, 4);
});

test("v2 risk: a 100% refund rate is high, opens one alert, and the second firing is deduped", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let paid;
  await runAsOrg(orgId, async (c) => { paid = await seedPaidOrder(orgId, "v2-risk", { withOffer: true }); });
  await runAsOrg(orgId, async (c) => {
    await issueRefund(c, orgId, provider, { providerIntentId: paid.providerIntentId, amountMinor: 2000, reason: "test refund" });
  });
  const assessment = await runAsOrg(orgId, async (c) => assessRisk(c, orgId, { ...windowAroundNow(), currency: "USD" }));
  assert.equal(assessment.level, "high");
  assert.equal(assessment.overall, 90);
  const refunds = assessment.areas.find((a) => a.area === "refunds");
  assert.equal(refunds.score, 90);
  assert.match(refunds.detail, /1 refunded of 1 captured/);
  const first = await runAsOrg(orgId, async (c) => fireRiskAlerts(c, orgId, assessment));
  assert.equal(first.opened.length, 1);
  assert.equal(first.opened[0].trigger, "risk:refunds");
  const second = await runAsOrg(orgId, async (c) => fireRiskAlerts(c, orgId, assessment));
  assert.equal(second.opened.length, 0, "an open risk alert is not duplicated");
});
