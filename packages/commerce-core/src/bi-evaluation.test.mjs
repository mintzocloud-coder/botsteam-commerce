// @botsteam-commerce/commerce-core — Wave 0065, BI Wave 2:
// AI Evaluation gaps — every production forecast now records a
// prediction, and every prediction has a real actual source to be
// graded against. No new engine: this file only proves the wiring
// in p1.mjs (demand / creative / CLV / churn), ai-twin.mjs
// (auto-record) and ai-radar.mjs (opportunity R1–R4).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_b65b node --test bi-evaluation.test.mjs
//
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { registerSupplier } from "./supplier-capabilities.mjs";
import { walkMachine } from "./ai-manager.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import {
  generateForecast, gradeDemandForecast,
  createCreative, addCreativeVariant, recordCreativeResult,
  pickCreativeWinner, gradeCreativeWinner,
  computeCohorts, gradeClvCohort, detectChurnSignals, gradeChurnSignal,
} from "./p1.mjs";
import { runSimulation } from "./ai-twin.mjs";
import { scanOpportunities } from "./ai-radar.mjs";
import {
  recordActual, listPredictions, getAccuracy, evaluateRuleWeights,
  listRuleWeights, recordTwinPrediction,
} from "./ai-evaluation.mjs";

const tokenHash = (value) => createHash("sha256").update(value).digest("hex");
const provider = createTestProvider({ webhookSecret: "bi65-test-secret" });
const BUYER = { email: "buyer@example.test", name: "Test Buyer" };

let ctx;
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

function windowAroundNow() {
  return { from: new Date(Date.now() - 3600e3).toISOString(), to: new Date(Date.now() + 3600e3).toISOString() };
}

const dayStr = (offsetDays) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
};

async function predictionsFor(orgId, rule) {
  return runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT * FROM ai_predictions WHERE rule = $1 ORDER BY created_at", [rule]);
    return rows;
  });
}

async function openPredictionsFor(orgId, rule) {
  return runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT * FROM ai_predictions WHERE rule = $1 AND status = 'open' ORDER BY created_at", [rule]);
    return rows;
  });
}

// --- Seed copied from p1.test.mjs (same stores / variants / orders) ---
// Store A: V1 tees 1999 (cost 1000, lead 5d, stock 10), V2 mugs 999
// (cost 400, lead 3d, untracked), V3 caps 2999 (no primary offer),
// V4 socks 1499 (cost 500, untracked). Store B: W1 jackets 2999
// (cost 1000) for the CLV / churn data.
async function seed(orgId, slug) {
  return asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const stores = {};
    for (const key of ["a", "b"]) {
      const { rows: [store] } = await c.query(
        "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
        [orgId, brand.id, `${slug}-store-${key}`, `${slug} Store ${key.toUpperCase()}`],
      );
      stores[key] = store;
    }
    const { rows: [owner] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, `owner-${randomUUID()}`]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id", [orgId, `member-${randomUUID()}`]);
    const supplier = await registerSupplier(c, orgId, { name: `${slug} Supplier`, adapter: "test" });
    const variants = {};
    for (const [key, storeKey, price, cost, lead] of [
      ["v1", "a", 1999, 1000, 5], ["v2", "a", 999, 400, 3], ["v3", "a", 2999, null, null], ["v4", "a", 1499, 500, null],
      ["w1", "b", 2999, 1000, 5],
    ]) {
      const { rows: [product] } = await c.query(
        "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
        [stores[storeKey].id, brand.id, `${slug}-${key}`, `${slug} ${key.toUpperCase()}`],
      );
      const { rows: [variant] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
        [product.id, `${slug}-${key.toUpperCase()}`, price],
      );
      variants[key] = { product, variant, price };
      if (cost !== null) {
        const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, `${slug}-${key.toUpperCase()}`, `${slug} ${key}`]);
        await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, $3, 'USD', $4, true)", [variant.id, sp.id, cost, lead]);
      }
    }
    for (const [key, available] of [["v1", 10], ["v3", 5]]) {
      await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, $4, 0)", [orgId, variants[key].variant.id, supplier.id, available]);
    }
    for (const key of ["a", "b"]) {
      await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, stores[key].id]);
      await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, stores[key].id]);
    }
    return { stores, brand, variants, supplier, owner, member };
  });
}

async function seedCustomer(c, orgId, email) {
  const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id", [orgId, email, "P1 Buyer"]);
  return customer;
}

async function seedPaidOrder(c, orgId, store, variant, { customerId = null, quantity = 1, price = null, at = new Date() }) {
  const unitPrice = price ?? 1999;
  const { rows: [cart] } = await c.query("INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id", [store.id, tokenHash(`p1-${randomUUID()}`)]);
  const { rows: [quote] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, 'USD', now() + interval '1 hour') RETURNING id", [variant.id, unitPrice]);
  await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 'USD')", [cart.id, variant.id, quantity, unitPrice]);
  const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
  await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [checkout.id, variant.id, quote.id, quantity, unitPrice]);
  const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
  const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
  const { rows: [order] } = await c.query(
    "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, customer_id, total_minor, created_at) VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8, $9, $10) RETURNING id",
    [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id, customerId, unitPrice * quantity, at.toISOString()],
  );
  await walkMachine(c, "merchant_orders", "merchant_orders", order.id, "paid");
  await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [order.id, variant.id, quote.id, quantity, unitPrice]);
  return order.id;
}

const noonDaysAgo = (n) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  d.setUTCHours(12, 0, 0, 0);
  return d;
};

// --- Radar seed copied from ai-v2.test.mjs (payment-provider path) ---
async function seedPlacedOrderRadar(client, orgId, slug) {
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
  const { rows: [cart] } = await client.query("INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id", [store.id, tokenHash(`${slug}-cart`)]);
  await client.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 2, 1999, 'USD')", [cart.id, variant.id]);
  const { rows: [checkout] } = await client.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
  await client.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, 'USD')", [checkout.id, variant.id, quote.id]);
  await client.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
  await client.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
  const quotePriced = await priceCheckout(client, { checkoutId: checkout.id, country: "US" });
  const { rows: [customer] } = await client.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgId, "buyer@example.test", "Test Buyer"]);
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
     VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8) RETURNING id`,
    [store.id, checkout.id, orderNumber, customer.id, quotePriced.freightMinor, quotePriced.taxMinor, quotePriced.discountMinor, quotePriced.id],
  );
  await client.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, 'USD')", [order.id, variant.id, quote.id]);
  return { orderId: order.id, orderNumber, variantId: variant.id, storeId: store.id, customerId: customer.id, totalMinor: quotePriced.totalMinor };
}

async function seedPaidOrderRadar(orgId, slug, { withOffer = false } = {}) {
  let seeded;
  await runAsOrg(orgId, async (c) => { seeded = await seedPlacedOrderRadar(c, orgId, slug); });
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
  return { ...seeded, providerIntentId: session.providerIntentId };
}

async function seedTwinStore(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { store };
  });
}

test("bi65 drift: migration 0065 applied, state total 841", { skip: !hasDb && skipReason }, async () => {
  const { rows: [total] } = await ctx.owner.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.n, 841, "588 + 40 (0065 BI Wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const { rows } = await ctx.app.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('ai_predictions', 'ai_rule_weights') ORDER BY table_name");
  assert.deepEqual(rows.map((r) => r.table_name), ["ai_predictions", "ai_rule_weights"]);
});

test("bi65 demand: generateForecast records one demand_forecast prediction per forecast row; gradeDemandForecast resolves it against later sales", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "bi65-demand");
  const forecast = await runAsOrg(orgId, async (c) => {
    const customer = await seedCustomer(c, orgId, `bi65-demand-${randomUUID()}@example.test`);
    for (let i = 1; i <= 28; i++) {
      await seedPaidOrder(c, orgId, stores.a, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: noonDaysAgo(i) });
    }
    return generateForecast(c, orgId, stores.a.id, variants.v1.variant.id, { horizonDays: 30 });
  });
  assert.equal(Number(forecast.forecast_units), 30, "1/day x 30 days");
  let preds = await predictionsFor(orgId, "demand_forecast");
  assert.equal(preds.length, 1, "one prediction for the one forecast row");
  assert.equal(preds[0].subject_type, "forecast");
  assert.equal(preds[0].subject_id, forecast.id, "the subject is the forecast row itself");
  assert.equal(preds[0].department, "inventory_manager");
  assert.equal(preds[0].status, "open");
  assert.deepEqual(preds[0].predicted_value, { value: 30, unit: "count", confidence: 100 });
  assert.ok(new Date(preds[0].horizon_at) > new Date(preds[0].created_at), "the horizon ends after the forecast");
  // Two units sell after the forecast, inside the horizon window.
  const created = new Date(forecast.created_at);
  await runAsOrg(orgId, async (c) => {
    const customer = await seedCustomer(c, orgId, `bi65-demand-late-${randomUUID()}@example.test`);
    await seedPaidOrder(c, orgId, stores.a, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: new Date(created.getTime() + 1 * 86400e3) });
    await seedPaidOrder(c, orgId, stores.a, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: new Date(created.getTime() + 2 * 86400e3) });
  });
  const graded = await runAsOrg(orgId, async (c) => gradeDemandForecast(c, orgId, forecast.id, { now: new Date(created.getTime() + 3 * 86400e3) }));
  assert.equal(graded.graded, true, "the forecast grades against the 2 units sold after it");
  assert.equal(graded.realisedUnits, 2, "only the post-forecast orders count — the 28 history orders do not");
  assert.equal(graded.prediction.status, "resolved");
  assert.deepEqual(graded.prediction.actual_value, { value: 2, unit: "count" });
  assert.equal(graded.prediction.accuracy.hit, false, "30 forecast vs 2 realised is a miss");
  assert.equal(graded.prediction.accuracy.relError, 28 / 30);
  const again = await runAsOrg(orgId, async (c) => gradeDemandForecast(c, orgId, forecast.id, { now: new Date(created.getTime() + 3 * 86400e3) }));
  assert.equal(again.graded, false, "a resolved prediction grades nothing twice");
  // A repeat forecast is a new row with its own prediction — and
  // still exactly one prediction per forecast row, never a duplicate.
  const forecast2 = await runAsOrg(orgId, async (c) => generateForecast(c, orgId, stores.a.id, variants.v1.variant.id, { horizonDays: 30 }));
  assert.notEqual(forecast2.id, forecast.id);
  preds = await predictionsFor(orgId, "demand_forecast");
  assert.equal(preds.length, 2, "two forecast rows, two predictions");
  const bySubject = {};
  for (const p of preds) bySubject[p.subject_id] = (bySubject[p.subject_id] ?? 0) + 1;
  assert.deepEqual(Object.values(bySubject), [1, 1], "one prediction per forecast row");
  // A zero forecast still records a (zero) prediction, never a skip.
  const empty = await runAsOrg(orgId, async (c) => generateForecast(c, orgId, stores.a.id, variants.v2.variant.id, { horizonDays: 30 }));
  assert.equal(Number(empty.forecast_units), 0);
  preds = await predictionsFor(orgId, "demand_forecast");
  assert.equal(preds.length, 3);
  assert.equal(preds.find((p) => p.subject_id === empty.id).predicted_value.value, 0);
});

test("bi65 creative: pickCreativeWinner records a creative_winner prediction; gradeCreativeWinner grades it on a later period only", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores } = await seed(orgId, "bi65-creative");
  const { creative, a, b } = await runAsOrg(orgId, async (c) => {
    const created = await createCreative(c, orgId, stores.a.id, { kind: "ad", name: "Summer sale" });
    const va = await addCreativeVariant(c, orgId, created.id, { name: "A — photo", content: { headline: "Summer sale" } });
    const vb = await addCreativeVariant(c, orgId, created.id, { name: "B — video", content: { headline: "Watch: summer sale" } });
    await recordCreativeResult(c, orgId, va.id, { impressions: 120, clicks: 12, conversions: 6, spendMinor: 1200, periodStart: "2026-11-01", periodEnd: "2026-11-07" });
    await recordCreativeResult(c, orgId, vb.id, { impressions: 150, clicks: 18, conversions: 12, spendMinor: 1500, periodStart: "2026-11-01", periodEnd: "2026-11-07" });
    return { creative: created, a: va, b: vb };
  });
  const picked = await runAsOrg(orgId, async (c) => pickCreativeWinner(c, orgId, creative.id));
  assert.equal(picked.winner.id, b.id, "B wins: 12/150 (8%) beats A 6/120 (5%)");
  let preds = await predictionsFor(orgId, "creative_winner");
  assert.equal(preds.length, 1, "one prediction for the pick");
  assert.equal(preds[0].subject_type, "experiment");
  assert.equal(preds[0].subject_id, creative.id);
  assert.equal(preds[0].department, "creative_studio");
  assert.deepEqual(preds[0].predicted_value, { value: 8, unit: "percent" });
  assert.match(preds[0].note, new RegExp(`winner_variant_id=${b.id}`), "the note names the winning variant for grading");
  await runAsOrg(orgId, async (c) => pickCreativeWinner(c, orgId, creative.id));
  preds = await openPredictionsFor(orgId, "creative_winner");
  assert.equal(preds.length, 1, "a re-pick records nothing twice — the open prediction is returned");
  // The guard rails: no period, and a period that ends before the
  // prediction, both refuse to grade.
  const noPeriod = await runAsOrg(orgId, async (c) => gradeCreativeWinner(c, orgId, creative.id, {}));
  assert.equal(noPeriod.graded, false);
  assert.match(noPeriod.reason, /measurement period/);
  const oldPeriod = await runAsOrg(orgId, async (c) => gradeCreativeWinner(c, orgId, creative.id, { periodStart: "2026-11-01", periodEnd: "2026-11-07" }));
  assert.equal(oldPeriod.graded, false);
  assert.match(oldPeriod.reason, /must end after the prediction was recorded/);
  // Later period: B converts 10/200 (5%) — a miss against the 8% pick.
  const start = dayStr(1);
  const end = dayStr(8);
  await runAsOrg(orgId, async (c) => {
    await recordCreativeResult(c, orgId, b.id, { impressions: 200, clicks: 20, conversions: 10, spendMinor: 2000, periodStart: start, periodEnd: end });
    await recordCreativeResult(c, orgId, a.id, { impressions: 200, clicks: 20, conversions: 6, spendMinor: 2000, periodStart: start, periodEnd: end });
  });
  const graded = await runAsOrg(orgId, async (c) => gradeCreativeWinner(c, orgId, creative.id, { periodStart: start, periodEnd: end }));
  assert.equal(graded.graded, true);
  assert.equal(graded.actualRatePercent, 5, "the later period only — the 12/150 that picked B does not leak in");
  assert.equal(graded.prediction.accuracy.hit, false, "8% forecast vs 5% realised is a miss");
  assert.equal(graded.prediction.accuracy.relError, 0.375);
  const again = await runAsOrg(orgId, async (c) => gradeCreativeWinner(c, orgId, creative.id, { periodStart: start, periodEnd: end }));
  assert.equal(again.graded, false, "a resolved prediction grades nothing twice");
  // A second creative proves the hit path, and the empty-period guard.
  const { creative: creative2, c: vc, d: vd } = await runAsOrg(orgId, async (c) => {
    const created = await createCreative(c, orgId, stores.a.id, { kind: "ad", name: "Winter sale" });
    const v1 = await addCreativeVariant(c, orgId, created.id, { name: "C — photo", content: {} });
    const v2 = await addCreativeVariant(c, orgId, created.id, { name: "D — video", content: {} });
    await recordCreativeResult(c, orgId, v1.id, { impressions: 100, clicks: 10, conversions: 10, spendMinor: 1000, periodStart: "2026-11-01", periodEnd: "2026-11-07" });
    await recordCreativeResult(c, orgId, v2.id, { impressions: 100, clicks: 10, conversions: 5, spendMinor: 1000, periodStart: "2026-11-01", periodEnd: "2026-11-07" });
    return { creative: created, c: v1, d: v2 };
  });
  const picked2 = await runAsOrg(orgId, async (c) => pickCreativeWinner(c, orgId, creative2.id));
  assert.equal(picked2.winner.id, vc.id, "C wins at 10%");
  const emptyPeriod = await runAsOrg(orgId, async (c) => gradeCreativeWinner(c, orgId, creative2.id, { periodStart: start, periodEnd: end }));
  assert.equal(emptyPeriod.graded, false, "no impressions for the winner in the period yet");
  assert.match(emptyPeriod.reason, /no impressions/);
  await runAsOrg(orgId, async (c) => {
    await recordCreativeResult(c, orgId, vc.id, { impressions: 200, clicks: 20, conversions: 19, spendMinor: 2000, periodStart: start, periodEnd: end });
    await recordCreativeResult(c, orgId, vd.id, { impressions: 200, clicks: 20, conversions: 10, spendMinor: 2000, periodStart: start, periodEnd: end });
  });
  const hit = await runAsOrg(orgId, async (c) => gradeCreativeWinner(c, orgId, creative2.id, { periodStart: start, periodEnd: end }));
  assert.equal(hit.graded, true);
  assert.equal(hit.actualRatePercent, 9.5);
  assert.equal(hit.prediction.accuracy.hit, true, "10% forecast vs 9.5% realised is within the 10% tolerance");
});

test("bi65 clv/churn: computeCohorts records a clv_forecast per cohort and detectChurnSignals records a churn_signal per signal; both grade against real later orders", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "bi65-clv");
  const { c1, c2, c3, c4 } = await runAsOrg(orgId, async (c) => {
    const customers = {};
    for (const [key, email] of [["c1", "c1"], ["c2", "c2"], ["c3", "c3"], ["c4", "c4"]]) {
      customers[key] = await seedCustomer(c, orgId, `bi65-${email}-${randomUUID()}@example.test`);
    }
    await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: customers.c1.id, quantity: 1, price: 2999, at: new Date("2026-06-15T12:00:00Z") });
    await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: customers.c1.id, quantity: 1, price: 2999, at: new Date("2026-06-20T12:00:00Z") });
    await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: customers.c3.id, quantity: 1, price: 2999, at: new Date("2026-07-01T12:00:00Z") });
    await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: customers.c4.id, quantity: 3, price: 2999, at: new Date("2026-09-15T12:00:00Z") });
    await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: customers.c4.id, quantity: 1, price: 2999, at: new Date("2026-10-20T12:00:00Z") });
    await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: customers.c2.id, quantity: 1, price: 2999, at: new Date("2026-11-03T12:00:00Z") });
    return customers;
  });
  const cohorts = await runAsOrg(orgId, async (c) => computeCohorts(c, orgId, stores.b.id));
  assert.equal(cohorts.length, 4, "four first-order months");
  let clvPreds = await predictionsFor(orgId, "clv_forecast");
  assert.equal(clvPreds.length, 4, "one prediction per cohort row");
  for (const cohort of cohorts) {
    const pred = clvPreds.find((p) => p.subject_id === cohort.id);
    assert.ok(pred, `cohort ${cohort.cohort_key} has a prediction`);
    assert.equal(pred.department, "finance_manager");
    assert.deepEqual(pred.predicted_value, { value: Number(cohort.avg_clv_minor), unit: "minor" });
  }
  await runAsOrg(orgId, async (c) => computeCohorts(c, orgId, stores.b.id));
  clvPreds = await predictionsFor(orgId, "clv_forecast");
  assert.equal(clvPreds.length, 4, "a recompute records nothing twice — the open predictions are returned");
  const signals = await runAsOrg(orgId, async (c) => detectChurnSignals(c, orgId, stores.b.id));
  assert.equal(signals.length, 3, "C1 + C3 inactive, C4 declining");
  const byCustomer = Object.fromEntries(signals.map((s) => [s.customer_id, s]));
  assert.equal(byCustomer[c1.id].signal, "inactive_90d");
  assert.equal(byCustomer[c3.id].signal, "inactive_90d");
  assert.equal(byCustomer[c4.id].signal, "declining");
  let churnPreds = await predictionsFor(orgId, "churn_signal");
  assert.equal(churnPreds.length, 3, "one prediction per signal row");
  for (const signal of signals) {
    const pred = churnPreds.find((p) => p.subject_id === signal.id);
    assert.ok(pred, `signal ${signal.signal} has a prediction`);
    assert.equal(pred.department, "retention_manager");
    assert.deepEqual(pred.predicted_value, { outcome: "no_order_next_30d" });
  }
  const again = await runAsOrg(orgId, async (c) => detectChurnSignals(c, orgId, stores.b.id));
  assert.equal(again.length, 0, "re-detection opens nothing twice");
  churnPreds = await predictionsFor(orgId, "churn_signal");
  assert.equal(churnPreds.length, 3, "and records no duplicate predictions either");
  // Grade the November cohort: C2 orders once more, so the
  // recomputed average moves and the old forecast misses. (C2 has
  // no churn signal, so this order cannot contaminate the churn
  // grades below — a new order for C1/C3/C4 would read as a return
  // order inside their signal windows, which is exactly what the
  // churn grader is supposed to detect.)
  const nov = cohorts.find((r) => r.cohort_key === "2026-11");
  await runAsOrg(orgId, async (c) => {
    await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: c2.id, quantity: 1, price: 2999, at: new Date() });
  });
  const gradedClv = await runAsOrg(orgId, async (c) => gradeClvCohort(c, orgId, nov.id));
  assert.equal(gradedClv.graded, true);
  assert.equal(gradedClv.realisedAvgClvMinor, Number((await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT avg_clv_minor FROM p1_clv_cohorts WHERE id = $1", [nov.id]);
    return row;
  })).avg_clv_minor), "the actual is the recomputed average, read back from the row");
  assert.equal(gradedClv.prediction.accuracy.hit, false, "the average moved by more than 10% on the new order");
  const gradedClvAgain = await runAsOrg(orgId, async (c) => gradeClvCohort(c, orgId, nov.id));
  assert.equal(gradedClvAgain.graded, false, "a resolved cohort prediction grades nothing twice");
  clvPreds = await predictionsFor(orgId, "clv_forecast");
  assert.equal(clvPreds.length, 4, "grading recomputes cohorts but records no new predictions");
  // Grade C1's signal after the horizon: no return order, a hit.
  const c1Signal = byCustomer[c1.id];
  const c1Created = new Date(c1Signal.created_at);
  const g1 = await runAsOrg(orgId, async (c) => gradeChurnSignal(c, orgId, c1Signal.id, { now: new Date(c1Created.getTime() + 31 * 86400e3) }));
  assert.equal(g1.graded, true);
  assert.equal(g1.returned, false);
  assert.equal(g1.prediction.accuracy.hit, true, "no order in 30 days — the signal was right");
  assert.deepEqual(g1.prediction.actual_value, { outcome: "no_order_next_30d" });
  // Grade C4's signal: C4 orders again inside the window, a miss.
  const c4Signal = byCustomer[c4.id];
  const c4Created = new Date(c4Signal.created_at);
  await runAsOrg(orgId, async (c) => {
    await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: c4.id, quantity: 1, price: 2999, at: new Date(c4Created.getTime() + 5 * 86400e3) });
  });
  const g4 = await runAsOrg(orgId, async (c) => gradeChurnSignal(c, orgId, c4Signal.id, { now: new Date(c4Created.getTime() + 31 * 86400e3) }));
  assert.equal(g4.graded, true);
  assert.equal(g4.returned, true);
  assert.equal(g4.prediction.accuracy.hit, false, "the customer came back — the signal was wrong");
  assert.deepEqual(g4.prediction.actual_value, { outcome: "ordered" });
  // Grade C3's signal early: no order yet, but the horizon is
  // still open — it refuses to grade.
  const c3Signal = byCustomer[c3.id];
  const c3Created = new Date(c3Signal.created_at);
  const early = await runAsOrg(orgId, async (c) => gradeChurnSignal(c, orgId, c3Signal.id, { now: new Date(c3Created.getTime() + 5 * 86400e3) }));
  assert.equal(early.graded, false);
  assert.match(early.reason, /horizon has not ended/);
  const g1Again = await runAsOrg(orgId, async (c) => gradeChurnSignal(c, orgId, c1Signal.id, { now: new Date(c1Created.getTime() + 31 * 86400e3) }));
  assert.equal(g1Again.graded, false, "a resolved signal grades nothing twice");
});

test("bi65 radar: a scan records R1, R3 and R4 opportunity predictions in production code; R2 records none (no honest forecast)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let storeId;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedPaidOrderRadar(orgId, "bi65-radar", { withOffer: true });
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
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, 'bi65-radar-SKU2', 2999, 'USD', 'active') RETURNING id",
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
  const r3 = first.created.find((r) => r.rule === "R3");
  const r4 = first.created.find((r) => r.rule === "R4");
  assert.ok(r1.predictionId, "R1 records a prediction in the scan itself");
  assert.ok(r3.predictionId, "R3 records a prediction in the scan itself");
  assert.ok(r4.predictionId, "R4 records a prediction in the scan itself");
  assert.equal(first.created.find((r) => r.rule === "R2").predictionId, null, "R2 records no prediction");
  const r1Preds = await predictionsFor(orgId, "R1");
  assert.equal(r1Preds.length, 1);
  assert.equal(r1Preds[0].id, r1.predictionId);
  assert.equal(r1Preds[0].subject_type, "opportunity");
  assert.equal(r1Preds[0].subject_id, r1.opportunityId);
  assert.equal(r1Preds[0].department, "marketing_manager");
  assert.deepEqual(r1Preds[0].predicted_value, { value: 1998, unit: "minor" }, "2 units x 1999 revenue minus 2 x 1000 cost");
  const r3Preds = await predictionsFor(orgId, "R3");
  assert.equal(r3Preds.length, 1);
  assert.deepEqual(r3Preds[0].predicted_value, { value: 4000, unit: "minor" }, "5000 spent minus 1000 returned is the avoidable loss");
  assert.equal(r3Preds[0].department, "marketing_manager");
  const r4Preds = await predictionsFor(orgId, "R4");
  assert.equal(r4Preds.length, 1);
  assert.deepEqual(r4Preds[0].predicted_value, { value: 0, unit: "minor" }, "zero orders in the window forecasts zero contribution");
  assert.equal(r4Preds[0].department, "inventory_manager");
  assert.deepEqual(await predictionsFor(orgId, "R2"), [], "R2 has no honest forecast in minor units, so it records nothing");
  // The dashboard forecast matches the recorded prediction.
  const opp = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT scores FROM ai_opportunities WHERE id = $1", [r1.opportunityId]);
    return row;
  });
  assert.equal(opp.scores.expected_value_minor, 1998, "the opportunity's expected value is the recorded forecast");
  // Resolving R1 grades it through the shared accuracy path.
  await runAsOrg(orgId, async (c) => recordActual(c, orgId, r1.predictionId, { actual: { value: 2050, unit: "minor" } }));
  const { rules } = await runAsOrg(orgId, async (c) => getAccuracy(c, orgId, { rule: "R1" }));
  assert.equal(rules.length, 1);
  assert.equal(rules[0].n, 1);
  assert.equal(rules[0].hitRate, 1, "1998 forecast vs 2050 realised is within 10%");
  const second = await runAsOrg(orgId, async (c) => scanOpportunities(c, orgId, { ...windowAroundNow(), currency: "USD" }));
  assert.equal(second.created.length, 0, "the second scan must not duplicate open opportunities");
  assert.equal(second.skipped.length, 4);
  assert.equal((await predictionsFor(orgId, "R1")).length, 1, "and records no duplicate R1 prediction");
  assert.equal((await predictionsFor(orgId, "R3")).length, 1);
  assert.equal((await predictionsFor(orgId, "R4")).length, 1);
});

test("bi65 twin: runSimulation auto-records its prediction; the admin route's explicit call records nothing twice; unknown simulations record nothing", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedTwinStore(orgId, "bi65-twin");
  const inputs = { priceMinor: 1999, landedCostMinor: 1000, pspFeeMinor: 49, expectedUnits: 100, adSpendMinor: 5000 };
  const sim = await runAsOrg(orgId, async (c) => runSimulation(c, orgId, { kind: "launch", name: "Twin forecast", storeId: store.id, inputs }));
  assert.equal(sim.outputs.expectedContributionMinor, 90000);
  let preds = await predictionsFor(orgId, "twin_launch");
  assert.equal(preds.length, 1, "runSimulation recorded the prediction by itself — no explicit call needed");
  assert.equal(preds[0].subject_type, "simulation");
  assert.equal(preds[0].subject_id, sim.id);
  assert.equal(preds[0].department, "product_launch");
  assert.deepEqual(preds[0].predicted_value, { value: 90000, unit: "minor" });
  // The admin simulation route still calls recordTwinPrediction
  // after runSimulation — it must return the same row, never a second.
  const again = await runAsOrg(orgId, async (c) => recordTwinPrediction(c, orgId, sim));
  assert.equal(again.id, preds[0].id, "the explicit admin-path call returns the auto-recorded row");
  preds = await openPredictionsFor(orgId, "twin_launch");
  assert.equal(preds.length, 1, "still exactly one open twin_launch prediction");
  // A second simulation run is a second subject with its own prediction.
  const sim2 = await runAsOrg(orgId, async (c) => runSimulation(c, orgId, { kind: "launch", name: "Twin forecast 2", storeId: store.id, inputs }));
  assert.notEqual(sim2.id, sim.id);
  preds = await predictionsFor(orgId, "twin_launch");
  assert.equal(preds.length, 2, "one prediction per simulation, never a shared one");
  // An unknown simulation records nothing.
  const unknown = await runAsOrg(orgId, async (c) => runSimulation(c, orgId, {
    kind: "launch", name: "Twin unknown", storeId: store.id,
    inputs: { priceMinor: 1999, landedCostMinor: 1000, pspFeeMinor: null, expectedUnits: null, adSpendMinor: null },
  }));
  assert.equal(unknown.outputs.expectedContributionMinor, null);
  preds = await predictionsFor(orgId, "twin_launch");
  assert.equal(preds.length, 2, "an unknown forecast is not a prediction");
  // Five resolved Twin predictions grade the rule trusted.
  const first = preds.find((p) => p.subject_id === sim.id);
  await runAsOrg(orgId, async (c) => recordActual(c, orgId, first.id, { actual: { value: 94500, unit: "minor" } }));
  const second = preds.find((p) => p.subject_id === sim2.id);
  await runAsOrg(orgId, async (c) => recordActual(c, orgId, second.id, { actual: { value: 94500, unit: "minor" } }));
  for (let i = 0; i < 3; i++) {
    const extra = await runAsOrg(orgId, async (c) => runSimulation(c, orgId, { kind: "launch", name: `Twin extra ${i}`, storeId: store.id, inputs }));
    const pred = (await predictionsFor(orgId, "twin_launch")).find((p) => p.subject_id === extra.id);
    await runAsOrg(orgId, async (c) => recordActual(c, orgId, pred.id, { actual: { value: 94500, unit: "minor" } }));
  }
  const { rules } = await runAsOrg(orgId, async (c) => getAccuracy(c, orgId, { rule: "twin_launch" }));
  assert.equal(rules[0].n, 5);
  assert.equal(rules[0].hitRate, 1, "90000 forecast vs 94500 realised is within 10%");
  const weights = await runAsOrg(orgId, async (c) => evaluateRuleWeights(c, orgId, { windowDays: 30 }));
  const twin = weights.evaluated.find((r) => r.rule === "twin_launch");
  assert.ok(twin, "twin_launch has enough evidence to be weighted");
  assert.equal(twin.status, "trusted");
  assert.equal(twin.weight, 1);
});

test("bi65 weights: the new demand_forecast and churn_signal rules grade through evaluateRuleWeights like the existing rules", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "bi65-weights");
  // Demand: 28 days of 1 sale/day, then five forecasts of 30 units.
  await runAsOrg(orgId, async (c) => {
    const customer = await seedCustomer(c, orgId, `bi65-weights-${randomUUID()}@example.test`);
    for (let i = 1; i <= 28; i++) {
      await seedPaidOrder(c, orgId, stores.a, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: noonDaysAgo(i) });
    }
  });
  for (let i = 0; i < 5; i++) {
    const forecast = await runAsOrg(orgId, async (c) => generateForecast(c, orgId, stores.a.id, variants.v1.variant.id, { horizonDays: 30 }));
    assert.equal(Number(forecast.forecast_units), 30);
  }
  const demandPreds = await predictionsFor(orgId, "demand_forecast");
  assert.equal(demandPreds.length, 5, "five forecast rows, five predictions");
  for (const pred of demandPreds) {
    await runAsOrg(orgId, async (c) => recordActual(c, orgId, pred.id, { actual: { value: 30, unit: "count" } }));
  }
  // Churn: five customers whose last order was in June — all inactive.
  await runAsOrg(orgId, async (c) => {
    for (let i = 0; i < 5; i++) {
      const customer = await seedCustomer(c, orgId, `bi65-weights-churn-${i}-${randomUUID()}@example.test`);
      await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: customer.id, quantity: 1, price: 2999, at: new Date("2026-06-15T12:00:00Z") });
    }
  });
  const signals = await runAsOrg(orgId, async (c) => detectChurnSignals(c, orgId, stores.b.id));
  assert.equal(signals.length, 5, "five inactive customers, five signals");
  const churnPreds = await predictionsFor(orgId, "churn_signal");
  assert.equal(churnPreds.length, 5);
  for (const pred of churnPreds) {
    await runAsOrg(orgId, async (c) => recordActual(c, orgId, pred.id, { actual: { outcome: "no_order_next_30d" } }));
  }
  const result = await runAsOrg(orgId, async (c) => evaluateRuleWeights(c, orgId, { windowDays: 30 }));
  assert.equal(result.evaluated.length, 2, "exactly the two new rules have enough evidence");
  const byRule = Object.fromEntries(result.evaluated.map((r) => [r.rule, r]));
  assert.equal(byRule.demand_forecast.status, "trusted");
  assert.equal(byRule.demand_forecast.weight, 1);
  assert.equal(byRule.demand_forecast.n, 5);
  assert.equal(byRule.churn_signal.status, "trusted");
  assert.equal(byRule.churn_signal.weight, 1);
  assert.equal(byRule.churn_signal.n, 5);
  const weights = await runAsOrg(orgId, async (c) => listRuleWeights(c, orgId));
  assert.equal(weights.length, 2, "no seed row was needed — evaluateRuleWeights creates the weight row on demand, exactly as for the existing rules");
  assert.deepEqual(weights.map((w) => w.rule).sort(), ["churn_signal", "demand_forecast"]);
  const allPredictions = await runAsOrg(orgId, async (c) => listPredictions(c, orgId, { limit: 50 }));
  assert.equal(allPredictions.length, 10);
});
