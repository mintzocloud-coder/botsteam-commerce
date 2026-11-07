import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { issueRefund } from "./refunds.mjs";
import { importSettlementBatch } from "./settlements.mjs";
import { getProductReport, getFinanceReport, getCohorts, getCampaignReport, getDataQuality, fireQualityAlerts } from "./reports.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";

// Real-Postgres tests for the P5 reports (P5-07 product/variant/
// supplier/fulfillment, P5-08 PSP/finance/profit/settlement, P5-09
// funnel cohorts + campaigns/SEO, P5-12 data-quality monitors).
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

test("p5-07: the product report — units, revenue, contribution from the primary offer, fulfillment counts", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "rep-product", { withOffer: true });
  // One shipped fulfillment for the order.
  await runAsOrg(orgId, async (c) => {
    const { rows: [purchase] } = await c.query(
      "INSERT INTO supplier_purchases (order_id, supplier_id, cost_minor, currency, status) VALUES ($1, $2, 2000, 'USD', 'draft') RETURNING id",
      [paid.orderId, paid.supplierId],
    );
    const { rows: [fulfilment] } = await c.query("INSERT INTO fulfillments (order_id, supplier_purchase_id, status) VALUES ($1, $2, 'pending') RETURNING id", [paid.orderId, purchase.id]);
    await c.query("UPDATE fulfillments SET status = 'packed' WHERE id = $1", [fulfilment.id]);
    await c.query("UPDATE fulfillments SET status = 'shipped', shipped_at = now() WHERE id = $1", [fulfilment.id]);
  });
  const report = await runAsOrg(orgId, async (c) => getProductReport(c, orgId, { ...windowAroundNow(), currency: "USD" }));
  assert.equal(report.variants.length, 1);
  const v = report.variants[0];
  assert.equal(v.units, 2);
  assert.equal(v.revenueMinor, 3998);
  assert.equal(v.supplierName, "Test Supplier");
  assert.equal(v.contributionMinor, 1998, "3998 revenue less 2 x 1000 primary-offer cost");
  assert.equal(v.contributionUnknownReason, null);
  assert.deepEqual(report.fulfillment.byStatus, [{ status: "shipped", n: 1 }]);
  assert.equal(report.fulfillment.ordersWithoutFulfillment, 0);
});

test("p5-07: a variant with no primary offer has an unknown contribution, never zero", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedPaidOrder(orgId, "rep-nooffer");
  const report = await runAsOrg(orgId, async (c) => getProductReport(c, orgId, { ...windowAroundNow(), currency: "USD" }));
  assert.equal(report.variants[0].contributionMinor, null);
  assert.match(report.variants[0].contributionUnknownReason, /no primary supplier offer/);
});

test("p5-08: the finance report — captured, refunded, settlements, realized margin from complete rows only", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "rep-finance", { withOffer: true, withSettlement: true });
  let report = await runAsOrg(orgId, async (c) => getFinanceReport(c, orgId, { ...windowAroundNow(), currency: "USD" }));
  assert.equal(report.providers.length, 1);
  assert.equal(report.providers[0].provider, "test");
  assert.equal(report.providers[0].capturedMinor, 4947, "the paid order total: 3998 + 499 freight + 450 tax");
  assert.equal(report.refundedMinor, 0);
  assert.equal(report.settlements.length, 1);
  assert.equal(report.settlements[0].status, "matched");
  assert.equal(report.settlements[0].payoutDeltaMinor, 0);
  assert.equal(report.realizedMarginMinor, 1998);
  assert.equal(report.completeMargins, 1);
  assert.equal(report.partialMargins, 0);
  // A $20 refund moves the margin to -2 (the P5-04 verified number).
  await runAsOrg(orgId, async (c) => {
    await issueRefund(c, orgId, provider, { providerIntentId: paid.providerIntentId, amountMinor: 2000, reason: "test refund" });
  });
  report = await runAsOrg(orgId, async (c) => getFinanceReport(c, orgId, { ...windowAroundNow(), currency: "USD" }));
  assert.equal(report.refundedMinor, 2000);
  assert.equal(report.realizedMarginMinor, -2);
});

test("p5-09: cohorts group customers by first-order month; campaigns compute CTR/ROAS and SEO says no source", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "rep-cohort", { withOffer: true });
  // A second paid order for the same customer (same email, same
  // customer row) makes them a repeat customer in the cohort.
  await runAsOrg(orgId, async (c) => {
    const { rows: [store] } = await c.query("SELECT id FROM stores WHERE org_id = $1 LIMIT 1", [orgId]);
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor)
       VALUES ($1, (SELECT id FROM checkout_sessions LIMIT 1), $2, 'placed', 'USD', $3, 499, 450, 0) RETURNING id`,
      [store.id, `ORD-${String(seq.n).padStart(6, "0")}`, paid.customerId],
    );
    await c.query("UPDATE merchant_orders SET status = 'paid' WHERE id = $1", [order.id]);
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, (SELECT id FROM price_quotes LIMIT 1), 1, 1999, 'USD')",
      [order.id, paid.variantId],
    );
  });
  const cohorts = await runAsOrg(orgId, async (c) => getCohorts(c, orgId, { currency: "USD" }));
  assert.equal(cohorts.length, 1);
  assert.equal(cohorts[0].customers, 1);
  assert.equal(cohorts[0].repeatCustomers, 1);
  assert.equal(cohorts[0].repeatRate, 1);
  assert.equal(cohorts[0].orders, 2);
  await runAsOrg(orgId, async (c) => {
    const { rows: [store] } = await c.query("SELECT id FROM stores WHERE org_id = $1 LIMIT 1", [orgId]);
    const { rows: [campaign] } = await c.query(
      "INSERT INTO ad_campaigns (org_id, store_id, platform, name, status, daily_budget_minor, currency) VALUES ($1, $2, 'meta', 'Launch', 'active', 10000, 'USD') RETURNING id",
      [orgId, store.id],
    );
    await c.query(
      "INSERT INTO ad_metrics (org_id, store_id, campaign_id, metric_date, spend_minor, impressions, clicks, conversions, revenue_minor, source) VALUES ($1, $2, $3, CURRENT_DATE, 5000, 10000, 200, 5, 30000, 'manual')",
      [orgId, store.id, campaign.id],
    );
  });
  // The metric is dated today (a DATE), so the window must span
  // days, not hours, for the row to fall inside it.
  const campaigns = await runAsOrg(orgId, async (c) => getCampaignReport(c, orgId, {
    from: new Date(Date.now() - 2 * 86400e3).toISOString(),
    to: new Date(Date.now() + 2 * 86400e3).toISOString(),
  }));
  assert.equal(campaigns.campaigns.length, 1);
  assert.equal(campaigns.campaigns[0].ctr, 0.02);
  assert.equal(campaigns.campaigns[0].roas, 6);
  assert.equal(campaigns.seo.status, "no_source");
  assert.match(campaigns.seo.note, /not shown/);
});

test("p5-12: data quality — clean when everything reconciles, breach + one alert on an open variance", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedPaidOrder(orgId, "rep-quality", { withOffer: true, withSettlement: true });
  let quality = await runAsOrg(orgId, async (c) => getDataQuality(c, orgId));
  assert.equal(quality.breaches, 0);
  assert.deepEqual(quality.checks.map((c) => c.status), ["ok", "ok", "ok", "ok", "ok"]);
  let fired = await runAsOrg(orgId, async (c) => fireQualityAlerts(c, orgId));
  assert.deepEqual(fired.opened, [], "no breach, no alert");
  // Tamper a second batch's totals (PSP arithmetic still holds) —
  // the variance breach must fire exactly one alert, deduped.
  const { from, to } = windowAroundNow();
  await runAsOrg(orgId, async (c) => {
    const simulated = await provider.simulateSettlementBatch(c, { from, to, currency: "USD", batchId: "test_reports_variance" });
    const tampered = { ...simulated, lines: [], capturedMinor: simulated.capturedMinor + 1, payoutMinor: simulated.payoutMinor + 1 };
    await importSettlementBatch(c, orgId, tampered);
  });
  quality = await runAsOrg(orgId, async (c) => getDataQuality(c, orgId));
  assert.equal(quality.breaches, 1);
  assert.equal(quality.checks.find((c) => c.check === "open_settlement_variances").status, "breach");
  fired = await runAsOrg(orgId, async (c) => fireQualityAlerts(c, orgId));
  assert.equal(fired.opened.length, 1);
  assert.equal(fired.opened[0].trigger, "data_quality:open_settlement_variances");
  assert.equal(fired.opened[0].severity, "high");
  fired = await runAsOrg(orgId, async (c) => fireQualityAlerts(c, orgId));
  assert.deepEqual(fired.opened, [], "the open alert dedups the second firing");
});
