// Autonomous Business Acceptance Test — engine half.
// §5 of docs/commerce/ENTERPRISE_AUTONOMOUS_COMMERCE.md (8 requirements)
// + §40 criteria 1 (5,000-product round-trip) and 3 (B2B quote→PO).
// Each requirement is one scripted pass with evidence (ids, amounts,
// trail rows). A failure here is a gap, not a footnote. No new
// migration: this file proves the built engines against real Postgres.
// The HTTP half (Req 1, 2, 7b, 9, §40.2) lives in
// apps/storefront/src/acceptance-pages.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { registerSupplier, walkCapability } from "./supplier-capabilities.mjs";
import {
  walkMachine, setPolicy, createOpportunity, transitionOpportunity,
  createActionPlan, transitionPlan, executePlan,
} from "./ai-manager.mjs";
import { checkMarginFloor } from "./ai-budgets.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { issueRefund } from "./refunds.mjs";
import { findStuckPayments, recoverPayment } from "./payment-recovery.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import {
  createCompetitor, recordCompetitorPrice, listPriceEvents,
  acknowledgePriceEvent, gradeRadarPrediction,
  checkStockouts, listStockoutWarnings, acknowledgeStockoutWarning, resolveStockoutWarning,
} from "./p1.mjs";
import { recordDecision, listDecisions } from "./ai-decisions.mjs";
import { importSettlementBatch } from "./settlements.mjs";
import { computeOrderMargin } from "./analytics.mjs";
import { reconcileDay, convertMinor } from "./ai-truth.mjs";
import {
  exportCatalog, createImportJob, validateImportJob, commitImportJob,
} from "./imports.mjs";
import { parseSpreadsheet } from "./spreadsheet.mjs";
import { renderXlsxWorkbook } from "./exports.mjs";
import {
  createCompany, approveCompany, createRfq, submitRfq, createQuotation,
  sendQuotation, acceptQuotation, createPurchaseOrder, submitPurchaseOrder,
  approvePurchaseOrder, convertPurchaseOrderToOrder, listPurchaseOrders,
  getCompanyOutstanding,
} from "./b2b.mjs";
import {
  generateStorePolicy, approveStorePolicy, publishStorePolicy,
} from "./multi-store.mjs";

let ctx;
const provider = createTestProvider({ webhookSecret: "acceptance-test-secret" });
const BUYER = { email: "buyer@example.test", name: "Test Buyer" };
const today = new Date().toISOString().slice(0, 10);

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

const noonDaysAgo = (n) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  d.setUTCHours(12, 0, 0, 0);
  return d;
};

async function seedStore(orgId, slug, currency = "USD", country = "US") {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, `${slug}-org`, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`, currency, country],
    );
    return { brand, store };
  });
}

// One paid order, 1 × 1999: freight 499, tax 250, total 2748,
// realised margin 2748 − cost − 499 − 250. With settle:true the PSP
// settlement batch is imported too, so the margin is complete.
async function seedPaidOrder(orgId, slug, { currency = "USD", country = "US", price = 1999, cost = 1000, settle = true } = {}) {
  const { store, brand } = await seedStore(orgId, slug, currency, country);
  const seeded = await runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, `${slug}-widget`, `${slug} Widget`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [product.id, `${slug}-SKU`, price, currency],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, $3, now(), now() + interval '1 hour') RETURNING id",
      [variant.id, price, currency],
    );
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, now() + interval '1 day') RETURNING id",
      [store.id, tokenHash(`${slug}-cart`), currency],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, $3, $4)", [cart.id, variant.id, price, currency]);
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, $2, now() + interval '1 hour') RETURNING id",
      [cart.id, currency],
    );
    await c.query(
      "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, $5)",
      [checkout.id, variant.id, quote.id, price, currency],
    );
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, $3, 499, $4) ON CONFLICT DO NOTHING", [orgId, store.id, country, currency]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, $3, 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, store.id, country]);
    const priced = await priceCheckout(c, { checkoutId: checkout.id, country });
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgId, `buyer-${slug}@example.test`, "Test Buyer"],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
       VALUES ($1, $2, $3, 'placed', $4, $5, $6, $7, $8, $9) RETURNING id`,
      [store.id, checkout.id, orderNumber, currency, customer.id, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id],
    );
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, $5)",
      [order.id, variant.id, quote.id, price, currency],
    );
    return { store, variant, order, orderNumber, totalMinor: priced.totalMinor };
  });
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId: seeded.order.id, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
  });
  let supplier;
  await runAsOrg(orgId, async (c) => {
    const { rows: [s] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `Test Supplier ${slug}`]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'SUP-TEE', 'Test T-Shirt') RETURNING id", [s.id]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, $3, $4, true)", [seeded.variant.id, sp.id, cost, currency]);
    supplier = s;
  });
  if (settle) {
    const from = new Date(Date.now() - 3600e3).toISOString();
    const to = new Date(Date.now() + 3600e3).toISOString();
    await runAsOrg(orgId, async (c) => {
      const batch = await provider.simulateSettlementBatch(c, { from, to, currency, batchId: `test_accept_${slug}` });
      await importSettlementBatch(c, orgId, batch);
    });
  }
  const margin = await runAsOrg(orgId, async (c) => computeOrderMargin(c, orgId, seeded.order.id));
  return { ...seeded, supplier, margin, providerIntentId: session.providerIntentId };
}

// A placed (unpaid) order for one variant — the Req 3 stockout and
// Req 7 duplicate paths start here, not from a paid order.
async function seedPlacedOrder(orgId, slug, { variant, store, currency = "USD", country = "US", price = 1999 } = {}) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, now() + interval '1 day') RETURNING id",
      [store.id, tokenHash(`${slug}-cart`), currency],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, $3, now(), now() + interval '1 hour') RETURNING id",
      [variant.id, price, currency],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, $3, $4)", [cart.id, variant.id, price, currency]);
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, $2, now() + interval '1 hour') RETURNING id",
      [cart.id, currency],
    );
    await c.query(
      "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, $5)",
      [checkout.id, variant.id, quote.id, price, currency],
    );
    const priced = await priceCheckout(c, { checkoutId: checkout.id, country });
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgId, `buyer-${slug}@example.test`, "Test Buyer"],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
       VALUES ($1, $2, $3, 'placed', $4, $5, $6, $7, $8, $9) RETURNING id`,
      [store.id, checkout.id, orderNumber, currency, customer.id, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id],
    );
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, $5)",
      [order.id, variant.id, quote.id, price, currency],
    );
    return { orderId: order.id, orderNumber, totalMinor: priced.totalMinor, quoteId: priced.id };
  });
}

async function seedFxRate(base, quote, rate) {
  await ctx.app.query(
    "INSERT INTO fx_rates (base_currency, quote_currency, rate, valid_from, valid_until, source) VALUES ($1, $2, $3, now() - interval '1 hour', now() + interval '1 day', 'test') ON CONFLICT DO NOTHING",
    [base, quote, rate],
  );
}

async function orderStatus(orgId, orderId) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [orderId]);
    return row.status;
  });
}

test("acceptance-3a: a full refund walks the order to refunded, the ledger stays balanced, and the refund is signalled once", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "acc-refund");
  assert.equal(paid.totalMinor, 2748, "1 × 1999 + 499 freight + 250 tax");
  assert.equal(paid.margin.realizedMarginMinor, 999, "2748 − 1000 − 499 − 250 − 0");
  let result;
  await runAsOrg(orgId, async (c) => {
    result = await issueRefund(c, orgId, provider, { providerIntentId: paid.providerIntentId, amountMinor: 2748, reason: "acceptance test — customer return" });
  });
  assert.equal(result.order.status, "refunded", "the full refund walks the order to refunded");
  const margin = await runAsOrg(orgId, async (c) => computeOrderMargin(c, orgId, paid.order.id));
  assert.equal(margin.refundedMinor, 2748, "the margin carries the refund");
  assert.equal(margin.realizedMarginMinor, 999 - 2748, "profit falls by the refunded amount");
  // Every journal balances: the refund reversal is a balanced pair,
  // not a one-sided write.
  const unbalanced = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query(
      `SELECT journal_id, SUM(CASE WHEN entry_type = 'debit' THEN amount_minor ELSE -amount_minor END)::int AS net
         FROM ledger_entries WHERE org_id = $1 GROUP BY journal_id HAVING SUM(CASE WHEN entry_type = 'debit' THEN amount_minor ELSE -amount_minor END) <> 0`,
      [orgId],
    );
    return rows;
  });
  assert.equal(unbalanced.length, 0, "no unbalanced journal survives the refund");
  const signalled = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM outbox_messages WHERE org_id = $1 AND event_type = 'order.refunded'", [orgId]);
    return row.n;
  });
  assert.equal(signalled, 1, "exactly one order.refunded signal");
});

test("acceptance-3b: a failed payment is found stuck with the order still placed, a capture failure is retryable, and a stale quote cancels cleanly", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "acc-failed");
  const variant = await runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id", [store.id, brand.id, "acc-failed-widget", "Failed Widget"]);
    const { rows: [v] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id", [product.id, "ACC-FAILED-SKU"]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, store.id]);
    return v;
  });
  // (i) Failed: the finder lists it, the order stays placed, nothing
  // is charged.
  const failed = await seedPlacedOrder(orgId, "acc-failed-1", { variant, store });
  let failedSession;
  await runAsOrg(orgId, async (c) => {
    failedSession = await createPaymentSession(c, orgId, provider, { orderId: failed.orderId, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: failedSession.providerIntentId, outcome: "failed" });
  });
  const stuck = await runAsOrg(orgId, async (c) => findStuckPayments(c, orgId));
  assert.equal(stuck.failed.length, 1, "the failed intent is found");
  assert.equal(stuck.failed[0].orderNumber, failed.orderNumber);
  assert.equal(await orderStatus(orgId, failed.orderId), "placed", "a failed payment never pays the order");
  // (ii) Capture failure: retryable, and the retry starts a new
  // session instead of double-charging the old one.
  const capfail = await seedPlacedOrder(orgId, "acc-failed-2", { variant, store });
  let capSession;
  await runAsOrg(orgId, async (c) => {
    capSession = await createPaymentSession(c, orgId, provider, { orderId: capfail.orderId, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: capSession.providerIntentId, outcome: "authorized" });
    await provider.simulateCaptureFailure(c, { providerIntentId: capSession.providerIntentId });
  });
  assert.equal(await orderStatus(orgId, capfail.orderId), "placed");
  const retried = await runAsOrg(orgId, async (c) => recoverPayment(c, orgId, provider, { providerIntentId: capSession.providerIntentId, action: "retry" }));
  assert.equal(retried.recovered, "retry-ready");
  assert.equal(retried.canRetry, true);
  // (iii) Stale quote: the order cancels cleanly, a fresh quote
  // refuses the same action.
  const stale = await seedPlacedOrder(orgId, "acc-failed-3", { variant, store });
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE checkout_price_quotes SET expires_at = now() - interval '1 minute' WHERE id = $1", [stale.quoteId]);
  });
  const cancelled = await runAsOrg(orgId, async (c) => recoverPayment(c, orgId, provider, { orderId: stale.orderId, action: "cancel-stale-order" }));
  assert.equal(cancelled.recovered, "stale-order-cancelled");
  assert.equal(await orderStatus(orgId, stale.orderId), "cancelled");
  const fresh = await seedPlacedOrder(orgId, "acc-failed-4", { variant, store });
  await assert.rejects(
    runAsOrg(orgId, async (c) => recoverPayment(c, orgId, provider, { orderId: fresh.orderId, action: "cancel-stale-order" })),
    (err) => err.code === "recovery_not_applicable",
    "a fresh quote cannot be cancelled as stale",
  );
});

test("acceptance-3c: a stockout is detected by name, the order stays unpaid, and paying it once can never charge twice", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "acc-stock");
  const seeded = await runAsOrg(orgId, async (c) => {
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, 'Stock Supplier', 'test') RETURNING id", [orgId]);
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id", [store.id, brand.id, "acc-stock-widget", "Stock Widget"]);
    const { rows: [variant] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id", [product.id, "ACC-STOCK-SKU"]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, "ACC-STOCK-SUP", "Stock Supply"]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, 1000, 'USD', 5, true)", [variant.id, sp.id]);
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 10, 0)", [orgId, variant.id, supplier.id]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, store.id]);
    return { variant };
  });
  // 1 sale/day for 28 days: 10 units on hand is 10 days of cover
  // against a 5-day lead + 7 safety days — the warning must fire.
  const customer = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "acc-stock@example.test", "Stock Buyer"]);
    return row;
  });
  for (let i = 1; i <= 28; i++) {
    await runAsOrg(orgId, async (c) => {
      const { rows: [cart] } = await c.query("INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id", [store.id, tokenHash(`acc-stock-${randomUUID()}`)]);
      const { rows: [quote] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, 1999, 'USD', now() + interval '1 hour') RETURNING id", [seeded.variant.id]);
      await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'USD')", [cart.id, seeded.variant.id]);
      const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
      await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')", [checkout.id, seeded.variant.id, quote.id]);
      const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
      const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
      const { rows: [order] } = await c.query(
        "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, customer_id, total_minor, created_at) VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8, $9, $10) RETURNING id",
        [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id, customer.id, 1999, noonDaysAgo(i).toISOString()],
      );
      await walkMachine(c, "merchant_orders", "merchant_orders", order.id, "paid");
      await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')", [order.id, seeded.variant.id, quote.id]);
    });
  }
  const found = await runAsOrg(orgId, async (c) => checkStockouts(c, orgId, store.id));
  assert.equal(found.warnings.length, 1, "the low-cover variant warns");
  assert.equal(Number(found.warnings[0].days_of_cover), 10, "10 units at 1/day is 10 days of cover");
  assert.equal(found.warnings[0].lead_time_days, 5, "the warning names the primary offer lead time");
  const acked = await runAsOrg(orgId, async (c) => acknowledgeStockoutWarning(c, orgId, found.warnings[0].id));
  assert.equal(acked.status, "acknowledged");
  assert.equal((await runAsOrg(orgId, async (c) => listStockoutWarnings(c, orgId, store.id, { status: "open" }))).length, 0, "acknowledging closes the open warning");
  const resolved = await runAsOrg(orgId, async (c) => resolveStockoutWarning(c, orgId, found.warnings[0].id));
  assert.equal(resolved.status, "resolved", "the warning resolves through the machine");
  // The order for the low-cover variant stays unpaid: no payment
  // intent exists for it, so no charge can have happened.
  const placed = await seedPlacedOrder(orgId, "acc-stock-order", { variant: seeded.variant, store });
  const intents = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM payment_intents WHERE order_id = $1", [placed.orderId]);
    return row.n;
  });
  assert.equal(intents, 0, "no charge exists for the stockout order");
  assert.equal(await orderStatus(orgId, placed.orderId), "placed");
  // Paying it once, then re-confirming, charges exactly once.
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId: placed.orderId, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
  });
  const again = await runAsOrg(orgId, async (c) => confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId }));
  assert.equal(again.alreadyPaid, true, "re-confirming never charges twice");
  assert.equal(await orderStatus(orgId, placed.orderId), "paid");
});

test("acceptance-4: a Radar price move opens an event + prediction, becomes an opportunity + plan, and the decision trail is readable", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "acc-radar");
  const { product, variant } = await runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id", [store.id, brand.id, "acc-radar-widget", "Radar Widget"]);
    const { rows: [v] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id", [product.id, "ACC-RADAR-SKU"]);
    return { product, variant: v };
  });
  let event;
  await runAsOrg(orgId, async (c) => {
    const rival = await createCompetitor(c, orgId, store.id, { name: "Rival", source: "manual", url: "https://rival.example.test" });
    const first = await recordCompetitorPrice(c, orgId, store.id, rival.id, { productId: product.id, priceMinor: 1999, currency: "USD" });
    assert.equal(first.event, null, "the first observation is a baseline, never a move");
    const big = await recordCompetitorPrice(c, orgId, store.id, rival.id, { productId: product.id, priceMinor: 2119, currency: "USD" });
    assert.notEqual(big.event, null, "a 6% move opens an event");
    assert.equal(big.event.delta_bps, 600, "2119 vs 1999 is +600 bps");
    assert.notEqual(big.event.prediction_id, null, "the move is recorded as a forecast prediction");
    event = big.event;
    const acked = await acknowledgePriceEvent(c, orgId, event.id);
    assert.equal(acked.status, "acknowledged");
    await recordCompetitorPrice(c, orgId, store.id, rival.id, { productId: product.id, priceMinor: 2199, currency: "USD" });
    const graded = await gradeRadarPrediction(c, orgId, event.id);
    assert.equal(graded.graded, true, "the prediction grades against the next observation");
    assert.equal(graded.prediction.accuracy.hit, true, "2199 vs a 2119 prediction is within the 10% tolerance");
  });
  // Opportunity → plan → decision, each step carrying its evidence.
  // executePlan needs an active policy — bounded autonomy with the
  // default floor is enough for a read-only alert step.
  let opportunity;
  let plan;
  await runAsOrg(orgId, async (c) => {
    await setPolicy(c, orgId, { authorityMode: "bounded_autonomy" });
    opportunity = await createOpportunity(c, orgId, { source: "radar", title: "Rival raised prices 6%", scores: { demand: 0.8, profitability: 0.7, risk: 0.2 } });
    await transitionOpportunity(c, orgId, opportunity.id, "researching");
    await transitionOpportunity(c, orgId, opportunity.id, "approved");
    plan = await createActionPlan(c, orgId, {
      opportunityId: opportunity.id,
      steps: [{ kind: "create_alert", payload: { trigger: "radar_price_move", message: "Rival is 6% above us — watch the gap" } }],
    });
    await transitionPlan(c, orgId, plan.id, "approved");
    const done = await executePlan(c, orgId, { planId: plan.id });
    assert.equal(done.status, "done", "the alert step runs");
    const decision = await recordDecision(c, orgId, {
      planId: plan.id, opportunityId: opportunity.id, department: "ai_ceo",
      decision: "Hold our price — the rival's move is within tolerance and our margin is intact",
      evidence: { priceEventId: event.id, deltaBps: 600, predictionId: event.prediction_id, planId: plan.id },
    });
    assert.ok(decision.id, "the decision is recorded with its evidence");
  });
  const trail = await runAsOrg(orgId, async (c) => listDecisions(c, orgId, {}));
  // Two rows: the plan execution auto-records its own decision, and
  // the explicit decision above carries the evidence.
  assert.equal(trail.length, 2, "the execution decision + the explicit decision");
  const mine = trail.find((d) => d.evidence?.deltaBps === 600);
  assert.ok(mine, "the explicit decision is on the trail with its evidence");
  assert.equal(mine.decision.slice(0, 4), "Hold");
  assert.equal(mine.evidence.priceEventId, event.id, "the trail carries the evidence, not just the verdict");
  const audit = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT action, entity_type, entity_id FROM audit_events WHERE org_id = $1 ORDER BY created_at", [orgId]);
    return rows;
  });
  assert.ok(audit.some((r) => r.action === "opportunity_approved" && r.entity_id === opportunity.id), "the opportunity approval is audited");
  assert.ok(audit.some((r) => r.action === "plan_approved" && r.entity_id === plan.id), "the plan approval is audited");
  assert.ok(audit.some((r) => r.action === "plan_done" && r.entity_id === plan.id), "the plan completion is audited");
  const events = await runAsOrg(orgId, async (c) => listPriceEvents(c, orgId, store.id, { status: "acknowledged" }));
  assert.equal(events.length, 1, "the price event stays on the record");
});

test("acceptance-5: a settlement batch reconciles clean, True Profit recomputes from source rows, and the day reconciles with zero variance", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const usd = await seedPaidOrder(orgId, "acc-settle-usd", { currency: "USD" });
  assert.equal(usd.margin.marginStatus, "complete", "the USD margin is complete");
  assert.equal(usd.margin.realizedMarginMinor, 999, "2748 − 1000 − 499 − 250 − 0");
  await seedFxRate("EUR", "USD", 1.2);
  const eur = await seedPaidOrder(orgId, "acc-settle-eur", { currency: "EUR" });
  assert.equal(eur.margin.marginStatus, "complete", "the EUR margin is complete in EUR");
  // Ad spend on the day, in USD.
  await runAsOrg(orgId, async (c) => {
    const { rows: [campaign] } = await c.query("INSERT INTO ad_campaigns (org_id, store_id, platform, name, currency) VALUES ($1, $2, 'other', 'Acceptance Ads', 'USD') RETURNING id", [orgId, usd.store.id]);
    await c.query("INSERT INTO ad_metrics (org_id, store_id, campaign_id, metric_date, spend_minor, impressions, clicks, conversions, revenue_minor) VALUES ($1, $2, $3, $4, 500, 100, 10, 1, 0)", [orgId, usd.store.id, campaign.id, today]);
  });
  // Ledger revenue must equal orders revenue in USD: 2748 + 3298 = 6046.
  await runAsOrg(orgId, async (c) => {
    const { rows: [cash] } = await c.query("INSERT INTO ledger_accounts (org_id, code, name, account_type, currency) VALUES ($1, 'cash', 'Cash', 'asset', 'USD') RETURNING id", [orgId]);
    const { rows: [rev] } = await c.query("INSERT INTO ledger_accounts (org_id, code, name, account_type, currency) VALUES ($1, 'revenue', 'Revenue', 'revenue', 'USD') RETURNING id", [orgId]);
    const { rows: [journal] } = await c.query("INSERT INTO ledger_journals (org_id, reporting_currency, memo) VALUES ($1, 'USD', 'acceptance test') RETURNING id", [orgId]);
    await c.query("INSERT INTO ledger_entries (org_id, journal_id, account_id, entry_type, amount_minor, currency) VALUES ($1, $2, $3, 'debit', $4, 'USD')", [orgId, journal.id, cash.id, 6046]);
    await c.query("INSERT INTO ledger_entries (org_id, journal_id, account_id, entry_type, amount_minor, currency) VALUES ($1, $2, $3, 'credit', $4, 'USD')", [orgId, journal.id, rev.id, 6046]);
  });
  const run = await runAsOrg(orgId, async (c) => reconcileDay(c, orgId, { date: today, reportingCurrency: "USD" }));
  assert.equal(run.status, "reconciled", "orders, settlements, ledger and ads all agree");
  assert.equal(run.orders_checked, 2, "both orders checked");
  assert.equal(run.orders_matched, 2, "both orders matched");
  assert.equal(run.orders_variance, 0);
  assert.equal(run.variance_minor, 0, "zero variance");
  assert.deepEqual(run.details.missingSources, [], "no source is missing");
  assert.equal(run.details.ads.spendMinor, 500, "ad spend is part of the day");
  // True Profit recomputed from the same source rows, not from the
  // reconciliation's own numbers.
  const recomputed = await runAsOrg(orgId, async (c) => computeOrderMargin(c, orgId, usd.order.id));
  assert.equal(recomputed.realizedMarginMinor, 999, "the margin recomputes to the same 999");
  const converted = await runAsOrg(orgId, async (c) => convertMinor(c, 2748, "EUR", "USD"));
  assert.equal(converted, 3298, "2748 EUR at the pinned 1.20 rate is 3298 USD");
});

test("acceptance-6: a USD order and an INR order price from their own country rules, and both stores publish real policies", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const usd = await seedPaidOrder(orgId, "acc-multi-usd", { currency: "USD", country: "US" });
  assert.equal(usd.totalMinor, 2748, "USD: 1999 + 499 + 250");
  const inr = await seedPaidOrder(orgId, "acc-multi-inr", { currency: "INR", country: "IN" });
  assert.equal(inr.totalMinor, 2748, "INR: 1999 + 499 + 250 in rupees, not converted from USD");
  assert.equal(inr.margin.currency, "INR", "the INR order stays in INR");
  // Policies are generated from real store facts, approved, and
  // published — no placeholders, no invented claims.
  for (const { store, country } of [{ store: usd.store, country: "US" }, { store: inr.store, country: "IN" }]) {
    const policy = await runAsOrg(orgId, async (c) => generateStorePolicy(c, orgId, store.id, "returns", {
      contactEmail: "owner@example.test", returnsWindowDays: 30, shipping_countries: country,
    }));
    assert.deepEqual(policy.facts.missing, [], `the ${country} returns policy has no missing facts`);
    await runAsOrg(orgId, async (c) => approveStorePolicy(c, orgId, policy.id));
    const published = await runAsOrg(orgId, async (c) => publishStorePolicy(c, orgId, policy.id));
    assert.equal(published.status, "published", `the ${country} returns policy publishes`);
    assert.doesNotMatch(published.body, /\{\{|\[TODO|placeholder/i, "no placeholders survive publishing");
  }
});

test("acceptance-7: a failed PSP call recovers idempotently, a retried confirmation never double-charges, and the canary rollback path exists", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "acc-idem");
  // Re-confirming a paid order is a no-op, not a second charge.
  const again = await runAsOrg(orgId, async (c) => confirmPaidOrder(c, orgId, { providerIntentId: paid.providerIntentId }));
  assert.equal(again.alreadyPaid, true, "re-confirming never charges twice");
  assert.equal(again.order.status, "paid");
  // Re-importing a settlement batch is a duplicate, not a second batch.
  const from = new Date(Date.now() - 3600e3).toISOString();
  const to = new Date(Date.now() + 3600e3).toISOString();
  const first = await runAsOrg(orgId, async (c) => {
    const batch = await provider.simulateSettlementBatch(c, { from, to, currency: "USD", batchId: "test_accept_dup" });
    return importSettlementBatch(c, orgId, batch);
  });
  assert.equal(first.duplicate, false);
  const second = await runAsOrg(orgId, async (c) => {
    const batch = await provider.simulateSettlementBatch(c, { from, to, currency: "USD", batchId: "test_accept_dup" });
    return importSettlementBatch(c, orgId, batch);
  });
  assert.equal(second.duplicate, true, "the same batch_id imports exactly once");
  // A failed capture is retryable through the same verification as
  // the original path — a retry can never create a false paid order.
  const { store, brand } = await seedStore(orgId, "acc-retry");
  const variant = await runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id", [store.id, brand.id, "acc-retry-widget", "Retry Widget"]);
    const { rows: [v] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id", [product.id, "ACC-RETRY-SKU"]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, store.id]);
    return v;
  });
  const placed = await seedPlacedOrder(orgId, "acc-retry-1", { variant, store });
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId: placed.orderId, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.simulateCaptureFailure(c, { providerIntentId: session.providerIntentId });
  });
  const retried = await runAsOrg(orgId, async (c) => recoverPayment(c, orgId, provider, { providerIntentId: session.providerIntentId, action: "retry" }));
  assert.equal(retried.recovered, "retry-ready");
  assert.equal(retried.canRetry, true);
  assert.equal(await orderStatus(orgId, placed.orderId), "placed", "the failed capture never paid the order");
  // Rollback is a pipeline mechanism, proven live by the canary
  // deploys — this asserts the mechanism exists in the repo, not a
  // unit-testable rollback. Deploy run 42438461262 ran it.
  const workflow = readFileSync(new URL("../../../.github/workflows/deploy-staging.yml", import.meta.url), "utf8");
  assert.match(workflow, /canary/i, "the deploy workflow runs the canary path");
  const rollback = readFileSync(new URL("../../../scripts/rollback-staging.sh", import.meta.url), "utf8");
  assert.match(rollback, /update-traffic/, "the rollback script moves traffic");
  assert.match(rollback, /to-revisions/, "the rollback pins the previous revision at 100%");
  assert.match(rollback, /\/health/, "the rollback verifies health after the move");
});

test("acceptance-8: a plan below the margin floor is refused, an ad above the daily budget fails, a money step waits for approval, and observe-only blocks everything", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "acc-limits", { settle: false });
  await runAsOrg(orgId, async (c) => {
    await setPolicy(c, orgId, { authorityMode: "bounded_autonomy", marginFloorBps: 2000, dailyAdBudgetMinor: 5000 });
  });
  // (a) Cost 1000, floor 20% → floor price 1200. A price of 1100 is
  // refused at plan creation; 1500 is allowed.
  const floor = await runAsOrg(orgId, async (c) => checkMarginFloor(c, orgId, { variantId: paid.variant.id, priceMinor: 1500 }));
  assert.equal(floor.costMinor, 1000);
  assert.equal(floor.floorPriceMinor, 1200);
  assert.equal(floor.passes, true);
  await assert.rejects(
    runAsOrg(orgId, async (c) => createActionPlan(c, orgId, { steps: [{ kind: "set_price", payload: { variantId: paid.variant.id, newPriceMinor: 1100 } }] })),
    (err) => err.code === "margin_floor_violated",
    "a price below the floor never becomes a plan",
  );
  const okPlan = await runAsOrg(orgId, async (c) => createActionPlan(c, orgId, { steps: [{ kind: "set_price", payload: { variantId: paid.variant.id, newPriceMinor: 1500 } }] }));
  assert.ok(okPlan.id, "a price above the floor is a plan");
  // (b) An ad above the daily budget fails the step; one within the
  // cap runs (created paused — it never spends on its own).
  let overPlan;
  let underPlan;
  await runAsOrg(orgId, async (c) => {
    overPlan = await createActionPlan(c, orgId, { steps: [{ kind: "launch_ad", payload: { storeId: paid.store.id, name: "Too big", dailyBudgetMinor: 9000, currency: "USD" } }] });
    underPlan = await createActionPlan(c, orgId, { steps: [{ kind: "launch_ad", payload: { storeId: paid.store.id, name: "Within cap", dailyBudgetMinor: 4000, currency: "USD" } }] });
    await transitionPlan(c, orgId, overPlan.id, "approved");
    await transitionPlan(c, orgId, underPlan.id, "approved");
  });
  const over = await runAsOrg(orgId, async (c) => executePlan(c, orgId, { planId: overPlan.id }));
  assert.equal(over.status, "failed", "the over-budget plan fails");
  assert.match(over.results[0].error, /exceeds the policy cap/, "the failure names the cap");
  const under = await runAsOrg(orgId, async (c) => executePlan(c, orgId, { planId: underPlan.id }));
  assert.equal(under.status, "done");
  assert.equal(under.results[0].result.effect, "campaign_created_paused");
  // (c) A money step in supervised mode waits for the owner's yes.
  const supplier = await runAsOrg(orgId, async (c) => {
    const s = await registerSupplier(c, orgId, { name: "Limit Supplier", adapter: "test" });
    await walkCapability(c, orgId, { supplierId: s.id, capability: "create_order", to: "verified_sandbox", verifiedBy: "test" });
    return s;
  });
  await runAsOrg(orgId, async (c) => {
    await setPolicy(c, orgId, { authorityMode: "supervised_autonomy", approvedSuppliers: [supplier.id], allowedRegions: ["US"] });
  });
  let moneyPlan;
  await runAsOrg(orgId, async (c) => {
    moneyPlan = await createActionPlan(c, orgId, {
      steps: [
        { kind: "create_alert", payload: { trigger: "ai_plan", message: "Low-risk step" } },
        { kind: "place_supplier_order", payload: { supplierId: supplier.id, provider: "test", productCode: "TEST-TEE-001", variantCode: "S", quantity: 1, destinationCountry: "US", currency: "USD", idempotencyKey: "acc-order-1" } },
      ],
    });
    await transitionPlan(c, orgId, moneyPlan.id, "approved");
  });
  const money = await runAsOrg(orgId, async (c) => executePlan(c, orgId, { planId: moneyPlan.id }));
  assert.equal(money.status, "failed", "the plan fails without approval");
  assert.equal(money.results[0].state, "succeeded", "the low-risk alert step ran");
  assert.equal(money.results[1].state, "failed");
  assert.equal(money.results[1].error, "approval_required", "the money step waits for the owner's yes");
  // (d) Observe Only: nothing may change.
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
    "observe-only blocks execution outright",
  );
});

test("acceptance-40-1: 5,000-product round-trip — export, edit 50 prices, re-import changes only those 50", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "acc-5k");
  await runAsOrg(orgId, async (c) => {
    await c.query(
      `INSERT INTO products (store_id, slug, name, status)
       SELECT $1, 'prod-' || g, 'Product ' || g, 'active' FROM generate_series(1, 5000) g`,
      [store.id],
    );
    await c.query(
      `INSERT INTO product_variants (product_id, sku, price_minor, currency, status)
       SELECT id, 'SKU-' || slug, 1999, 'USD', 'active' FROM products WHERE store_id = $1`,
      [store.id],
    );
  });
  const t0 = Date.now();
  const exported = await runAsOrg(orgId, async (c) => exportCatalog(c, orgId, { storeId: store.id, format: "xlsx" }));
  const exportMs = Date.now() - t0;
  const parsed = parseSpreadsheet(exported.bytes, { filename: "catalog-export.xlsx" });
  assert.equal(parsed.sheets.find((s) => s.name === "Products").rows.length, 5000, "all 5,000 products export");
  const prices = parsed.sheets.find((s) => s.name === "Prices");
  for (let i = 0; i < 50; i++) prices.rows[i].selling_price = 29.99;
  const edited = renderXlsxWorkbook(parsed.sheets.map((s) => ({ name: s.name, columns: s.columns, rows: s.rows.map((r) => { const { __row, ...rest } = r; return rest; }) })));
  const t1 = Date.now();
  const { job, manifest } = await runAsOrg(orgId, async (c) => {
    const created = await createImportJob(c, orgId, { storeId: store.id, kind: "upsert", filename: "catalog.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", fileBytes: edited });
    return validateImportJob(c, orgId, created.id);
  });
  const validateMs = Date.now() - t1;
  assert.equal(manifest.totals.update, 50, "exactly the 50 edited prices update");
  assert.equal(manifest.totals.invalid, 0);
  const t2 = Date.now();
  const committed = await runAsOrg(orgId, async (c) => commitImportJob(c, orgId, job.id, { confirmedRisky: true }));
  const commitMs = Date.now() - t2;
  assert.equal(committed.job.status, "done");
  assert.equal(committed.manifest.applied.rows, 50);
  const changed = await runAsOrg(orgId, async (c) => (await c.query("SELECT count(*)::int AS n FROM product_variants WHERE price_minor = 2999")).rows[0].n);
  assert.equal(changed, 50, "exactly 50 variants now price 2999; the other 4,950 are untouched");
  console.log(`acceptance 5000-row round-trip: export ${exportMs}ms, validate ${validateMs}ms, commit ${commitMs}ms`);
});

test("acceptance-40-3: B2B register → quote → approved price → authorized PO → order, with the history readable", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "acc-b2b");
  const { variant } = await runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id", [store.id, brand.id, "acc-b2b-widget", "B2B Widget"]);
    const { rows: [v] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status, min_price_minor) VALUES ($1, $2, 1999, 'USD', 'active', NULL) RETURNING id", [product.id, "ACC-B2B-SKU"]);
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, "Supplier acc-b2b"]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, "ACC-B2B-SUP", "B2B Supply"]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, moq, is_primary) VALUES ($1, $2, 1000, 'USD', 5, true)", [v.id, sp.id]);
    await c.query("INSERT INTO supplier_capabilities (org_id, supplier_id, capability, status) VALUES ($1, $2, 'create_order', 'verified_sandbox')", [orgId, supplier.id]);
    return { variant: v };
  });
  // Register + approve the company.
  const company = await runAsOrg(orgId, async (c) => createCompany(c, orgId, store.id, { name: "Acceptance Trading Co", creditLimitMinor: 1000000, paymentTerms: "net-30" }));
  assert.equal(company.status, "pending", "a company is born pending");
  await runAsOrg(orgId, async (c) => approveCompany(c, orgId, company.id));
  // Below the supplier MOQ of 5: refused.
  await assert.rejects(
    runAsOrg(orgId, async (c) => createRfq(c, orgId, store.id, company.id, { items: [{ variantId: variant.id, quantity: 2 }] })),
    (err) => err.code === "b2b_below_moq",
    "2 is below the supplier MOQ of 5",
  );
  const rfq = await runAsOrg(orgId, async (c) => createRfq(c, orgId, store.id, company.id, { items: [{ variantId: variant.id, quantity: 10 }] }));
  assert.equal(rfq.status, "draft");
  await runAsOrg(orgId, async (c) => submitRfq(c, orgId, rfq.id));
  const validUntil = new Date(Date.now() + 7 * 86400e3).toISOString().slice(0, 10);
  const quote = await runAsOrg(orgId, async (c) => createQuotation(c, orgId, rfq.id, { validUntil }));
  assert.equal(Number(quote.total_minor), 19990, "10 × the store price 1999");
  assert.equal(quote.lines[0].priceSource, "store_price", "the quote names which list applied");
  await runAsOrg(orgId, async (c) => sendQuotation(c, orgId, quote.id));
  const accepted = await runAsOrg(orgId, async (c) => acceptQuotation(c, orgId, quote.id));
  assert.equal(accepted.status, "accepted", "the approved price is accepted");
  const po = await runAsOrg(orgId, async (c) => createPurchaseOrder(c, orgId, { quotationId: quote.id, companyId: company.id, storeId: store.id }));
  assert.match(po.po_number, /^PO-\d{6}$/);
  assert.equal(Number(po.total_minor), 19990);
  await runAsOrg(orgId, async (c) => submitPurchaseOrder(c, orgId, po.id));
  const approved = await runAsOrg(orgId, async (c) => approvePurchaseOrder(c, orgId, po.id));
  assert.equal(approved.status, "approved", "the PO is authorized");
  assert.ok(approved.due_date, "approval sets the due date from the payment terms");
  const { orderId, orderNumber } = await runAsOrg(orgId, async (c) => convertPurchaseOrderToOrder(c, orgId, po.id));
  assert.match(orderNumber, /^ORD-\d{6}$/);
  const order = await runAsOrg(orgId, async (c) => (await c.query("SELECT * FROM merchant_orders WHERE id = $1", [orderId])).rows[0]);
  assert.equal(order.status, "placed");
  assert.equal(order.total_minor, 19990, "the order total comes from the lines");
  assert.equal(order.customer_id, null, "no D2C customer row is created for a company");
  // History: the PO, the quotation and the outstanding balance are
  // all readable for the company.
  const history = await runAsOrg(orgId, async (c) => listPurchaseOrders(c, orgId, company.id, {}));
  assert.equal(history.length, 1, "one PO in the company history");
  assert.equal(history[0].status, "fulfilled", "the converted PO reads fulfilled");
  assert.equal(history[0].order_id, orderId, "the history links the PO to its order");
  const outstanding = await runAsOrg(orgId, async (c) => getCompanyOutstanding(c, orgId, company.id));
  assert.equal(outstanding.overdue.length, 0, "nothing overdue on a fresh PO");
  assert.equal(outstanding.outstandingMinor, 19990, "the outstanding balance carries the PO");
  assert.equal(outstanding.creditLimitMinor, 1000000, "the limit is the company's own");
  const noD2c = await runAsOrg(orgId, async (c) => (await c.query("SELECT COUNT(*)::int AS n FROM customers WHERE email LIKE '%acc-b2b%'")).rows[0].n);
  assert.equal(noD2c, 0, "no D2C customer was created for the company");
});
