// @botsteam-commerce/commerce-core — AI Commerce Strategy Engine tests.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { priceCheckout } from "./pricing.mjs";
import { importSettlementBatch } from "./settlements.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import { computeOrderMargin } from "./analytics.mjs";
import {
  createCompany, approveCompany, createPriceList, activatePriceList, setPriceListItem,
} from "./b2b.mjs";
import {
  createVendor, approveVendor, createVendorOffer, activateVendorOffer,
  createReseller, approveReseller, setResellerPrice,
  createAffiliate, approveAffiliate,
} from "./mv.mjs";
import { createSubscription } from "./d2c.mjs";
import {
  evaluateProductMarket, getStrategyEvaluation, gradeStrategyEvaluation,
  setStrategyModelFlag, getStrategyModelFlags, STRATEGY_MODELS,
} from "./strategy.mjs";

const provider = createTestProvider({ webhookSecret: "strategy-test-secret" });
const BUYER = { email: "buyer@example.test", name: "Test Buyer" };
const tokenHash = (value) => createHash("sha256").update(value).digest("hex");

let setupCtx;
test.before(async () => { setupCtx = await setupTestDb(); });
test.after(async () => { await teardownTestDb(setupCtx); });

// Seed: store + products A (1999, cost 1000) + B (999, cost 400),
// inventory 100 each, shipping US 499, tax US 1000 bps, a campaign
// with 5000 spend, and one paid 10-unit order of A (so CAC is
// 5000 / 10 = 500 per unit and the PSP fee is known at 0).
async function seedStore(orgId, slug) {
  return asOrg(setupCtx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const variants = {};
    for (const [key, price, cost] of [["a", 1999, 1000], ["b", 999, 400]]) {
      const { rows: [product] } = await c.query(
        "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
        [store.id, brand.id, `${slug}-${key}`, `${slug} ${key.toUpperCase()}`],
      );
      const { rows: [variant] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
        [product.id, `${slug}-${key.toUpperCase()}`, price],
      );
      const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `${slug} Supplier ${key}`]);
      const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, `${slug}-SUP-${key}`, `${slug} Supply ${key}`]);
      await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, $3, 'USD', true)", [variant.id, sp.id, cost]);
      await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 100, 0)", [orgId, variant.id, supplier.id]);
      variants[key] = { product, variant };
    }
    await c.query("INSERT INTO ad_campaigns (org_id, store_id, platform, name, status, daily_budget_minor, currency) VALUES ($1, $2, 'meta', 'Strategy Campaign', 'active', 5000, 'USD') RETURNING id", [orgId, store.id]);
    const { rows: [campaign] } = await c.query("SELECT id FROM ad_campaigns WHERE org_id = $1", [orgId]);
    await c.query("INSERT INTO ad_metrics (org_id, store_id, campaign_id, metric_date, spend_minor, impressions, clicks, conversions, revenue_minor) VALUES ($1, $2, $3, CURRENT_DATE, 5000, 100, 10, 10, 19990)", [orgId, store.id, campaign.id]);
    return { store, brand, variants };
  });
}

async function seedPlacedOrder(orgId, store, variantId, quantity, price) {
  return asOrg(setupCtx.app, orgId, async (c) => {
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, tokenHash(`strategy-${randomUUID()}`)],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, 'USD', now() + interval '1 hour') RETURNING id",
      [variantId, price],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 'USD')", [cart.id, variantId, quantity, price]);
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
    await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [checkout.id, variantId, quote.id, quantity, price]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, store.id]);
    const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id) VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7) RETURNING id",
      [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id],
    );
    await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [order.id, variantId, quote.id, quantity, price]);
    return { orderId: order.id };
  });
}

async function payOrder(orgId, orderId) {
  return asOrg(setupCtx.app, orgId, async (c) => {
    const session = await createPaymentSession(c, orgId, provider, { orderId, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
  });
}

async function settle(orgId, slug) {
  const from = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const to = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  await asOrg(setupCtx.app, orgId, async (c) => {
    const batch = await provider.simulateSettlementBatch(c, { from, to, currency: "USD", batchId: `strategy_${slug}` });
    await importSettlementBatch(c, orgId, batch);
  });
}

// The full selling-model setup for product A: an active B2B company
// with list price 1800 (MOQ 10), an active vendor offer (1999, cost
// 1000, 10%), an active reseller price (1400), an active affiliate
// (5%), and an active 10%-off subscription.
async function seedModels(orgId, store, variantAId) {
  return asOrg(setupCtx.app, orgId, async (c) => {
    const company = await createCompany(c, orgId, store.id, { name: "Strategy Co", creditLimitMinor: 1000000, paymentTerms: "net-30" });
    await approveCompany(c, orgId, company.id);
    const list = await createPriceList(c, orgId, store.id, { companyId: company.id, name: "Strategy List" });
    await activatePriceList(c, orgId, list.id);
    await setPriceListItem(c, orgId, list.id, { variantId: variantAId, priceMinor: 1800, moq: 10 });
    const vendor = await createVendor(c, orgId, { storeId: store.id, name: "Strategy Vendor", email: "strategy-vendor@example.test", commissionBps: 1000 });
    await approveVendor(c, orgId, vendor.id);
    const offer = await createVendorOffer(c, orgId, { vendorId: vendor.id, variantId: variantAId, costMinor: 1000, priceMinor: 1999, currency: "USD" });
    await activateVendorOffer(c, orgId, offer.id);
    const reseller = await createReseller(c, orgId, { storeId: store.id, name: "Strategy Reseller", email: "strategy-reseller@example.test" });
    await approveReseller(c, orgId, reseller.id);
    await setResellerPrice(c, orgId, { resellerId: reseller.id, variantId: variantAId, priceMinor: 1400, moq: 1 });
    const affiliate = await createAffiliate(c, orgId, { storeId: store.id, name: "Strategy Affiliate", email: "strategy-aff@example.test", code: "strategy-aff", commissionBps: 500 });
    await approveAffiliate(c, orgId, affiliate.id);
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, 'Strategy Subscriber', 'active') RETURNING id",
      [orgId, "strategy-subscriber@example.test"],
    );
    await createSubscription(c, orgId, store.id, customer.id, variantAId, { interval: "monthly", discountBps: 1000 });
    return { companyId: company.id, listId: list.id };
  });
}

test("strategy drift: 2 tables, RLS forced, 3 machine rows, state total 841", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { rows } = await c.query(
      `SELECT table_name, column_name, data_type FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name IN ('strategy_evaluations', 'strategy_model_scores')
        ORDER BY table_name, ordinal_position`,
    );
    const byTable = {};
    for (const r of rows) (byTable[r.table_name] ??= []).push(`${r.column_name}:${r.data_type}`);
    assert.deepEqual(byTable.strategy_evaluations, [
      "id:uuid", "org_id:uuid", "store_id:uuid", "product_id:uuid", "variant_id:uuid",
      "country:character", "currency:character", "inputs:jsonb", "unknowns:jsonb",
      "recommended_model:text", "recommendation_reason:text", "prediction_id:uuid",
      "graded_at:timestamp with time zone", "status:text",
      "created_at:timestamp with time zone", "updated_at:timestamp with time zone",
    ]);
    assert.deepEqual(byTable.strategy_model_scores, [
      "id:uuid", "org_id:uuid", "evaluation_id:uuid", "model:text", "applicable:boolean",
      "expected_contribution_minor:integer", "expected_order_total_minor:integer",
      "typical_quantity:integer", "binding_constraint:text", "detail:jsonb", "rank:integer",
      "created_at:timestamp with time zone", "updated_at:timestamp with time zone",
    ]);
    for (const table of ["strategy_evaluations", "strategy_model_scores"]) {
      const { rows: [rls] } = await c.query(
        "SELECT relforcerowsecurity FROM pg_class WHERE relname = $1", [table],
      );
      assert.equal(rls.relforcerowsecurity, true, `${table} must be RLS FORCED`);
    }
    const { rows: [machine] } = await c.query(
      "SELECT count(*)::int AS n FROM state_transitions WHERE entity LIKE 'strategy_%'",
    );
    assert.equal(machine.n, 3, "strategy_evaluations: NULL->draft, draft->computed, computed->graded");
    const { rows: [total] } = await c.query("SELECT count(*)::int AS n FROM state_transitions");
    assert.equal(total.n, 841, "390 + 30 (0056 p1 growth) + 28 (0057 p2 growth) + 22 (0058 agentic commerce) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  });
});

test("strategy: product A ranks all eight models from real inputs, affiliate recommended", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "strategy-rank");
  const { orderId } = await seedPlacedOrder(orgId, store, variants.a.variant.id, 10, 1999);
  await payOrder(orgId, orderId);
  await settle(orgId, "rank");
  await asOrg(setupCtx.app, orgId, async (c) => { await computeOrderMargin(c, orgId, orderId); });
  await seedModels(orgId, store, variants.a.variant.id);
  const { evaluation, inputs, scores, recommended } = await asOrg(setupCtx.app, orgId, async (c) =>
    evaluateProductMarket(c, orgId, { storeId: store.id, productId: variants.a.product.id, country: "US" }));
  // Landed: cost 1000 + freight 499 + tax round((1999+499) x 10%) = 250 + PSP fee 0 = 1749. CAC 5000/10 = 500.
  assert.equal(inputs.landedCostMinor, 1749);
  assert.equal(inputs.cacMinor, 500);
  assert.equal(inputs.stock, 100);
  assert.deepEqual(inputs.unknowns, []);
  assert.equal(evaluation.status, "computed");
  assert.equal(recommended, "affiliate");
  assert.equal(evaluation.recommended_model, "affiliate");
  const byModel = Object.fromEntries(scores.map((s) => [s.model, s]));
  assert.equal(byModel.affiliate.expectedContributionMinor, 237, "margin 250 x 95%");
  assert.equal(byModel.affiliate.rank, 1);
  assert.equal(byModel.multi_vendor.expectedContributionMinor, 225, "margin 250 x 90%");
  assert.equal(byModel.multi_vendor.rank, 2);
  assert.equal(byModel.b2b_wholesale.expectedContributionMinor, 51, "1800 - 1749");
  assert.equal(byModel.b2b_wholesale.expectedOrderTotalMinor, 510, "51 x MOQ 10");
  assert.equal(byModel.b2b_wholesale.typicalQuantity, 10);
  assert.equal(byModel.b2b_wholesale.rank, 3);
  assert.equal(byModel.gifting.expectedContributionMinor, 51);
  assert.equal(byModel.gifting.rank, 4, "tie with B2B breaks alphabetically");
  assert.equal(byModel.subscription.expectedContributionMinor, 50, "1799 - 1749");
  assert.equal(byModel.subscription.rank, 5);
  assert.equal(byModel.d2c.expectedContributionMinor, -250, "1999 - 1749 - CAC 500");
  assert.equal(byModel.d2c.rank, 6);
  assert.equal(byModel.reseller.expectedContributionMinor, -349, "1400 - 1749");
  assert.equal(byModel.reseller.rank, 7);
  assert.equal(byModel.agent.applicable, false);
  assert.match(byModel.agent.bindingConstraint, /not live yet/);
  assert.ok(evaluation.prediction_id, "the recommendation records a Self-Evaluation forecast");
  const prediction = await asOrg(setupCtx.app, orgId, async (c) => {
    const { rows: [p] } = await c.query("SELECT * FROM ai_predictions WHERE id = $1", [evaluation.prediction_id]);
    return p;
  });
  assert.equal(prediction.subject_type, "forecast");
  assert.equal(prediction.rule, "strategy_recommendation");
  assert.equal(prediction.department, "ai_ceo");
  assert.equal(prediction.predicted_value.value, 237);
  assert.equal(prediction.status, "open");
});

test("strategy: MOQ above stock blocks B2B with the constraint named", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "strategy-moq");
  const { orderId } = await seedPlacedOrder(orgId, store, variants.a.variant.id, 10, 1999);
  await payOrder(orgId, orderId);
  await settle(orgId, "moq");
  const { listId } = await seedModels(orgId, store, variants.a.variant.id);
  await asOrg(setupCtx.app, orgId, async (c) => {
    await setPriceListItem(c, orgId, listId, { variantId: variants.a.variant.id, priceMinor: 1800, moq: 150 });
  });
  const { scores, recommended } = await asOrg(setupCtx.app, orgId, async (c) =>
    evaluateProductMarket(c, orgId, { storeId: store.id, productId: variants.a.product.id, country: "US" }));
  const b2b = scores.find((s) => s.model === "b2b_wholesale");
  assert.equal(b2b.applicable, false);
  assert.match(b2b.bindingConstraint, /MOQ 150 exceeds available stock 100/);
  assert.equal(b2b.rank, null);
  assert.equal(recommended, "affiliate", "the block changes nothing else in the ranking");
});

test("strategy: a flagged-off model never ranks", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "strategy-flag");
  const { orderId } = await seedPlacedOrder(orgId, store, variants.a.variant.id, 10, 1999);
  await payOrder(orgId, orderId);
  await settle(orgId, "flag");
  await seedModels(orgId, store, variants.a.variant.id);
  await asOrg(setupCtx.app, orgId, async (c) => {
    await setStrategyModelFlag(c, orgId, { storeId: store.id, model: "affiliate", enabled: false });
    const flags = await getStrategyModelFlags(c, orgId, store.id);
    assert.equal(flags.affiliate, false);
    assert.equal(flags.d2c, true, "a missing flag row means enabled");
  });
  const { scores, recommended } = await asOrg(setupCtx.app, orgId, async (c) =>
    evaluateProductMarket(c, orgId, { storeId: store.id, productId: variants.a.product.id, country: "US" }));
  const affiliate = scores.find((s) => s.model === "affiliate");
  assert.equal(affiliate.applicable, false);
  assert.match(affiliate.bindingConstraint, /flagged off/);
  assert.equal(recommended, "multi_vendor", "with the affiliate off, the vendor's 225 wins");
});

test("strategy: an unprofitable product still ranks, least-bad first", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "strategy-loss");
  const { orderId } = await seedPlacedOrder(orgId, store, variants.a.variant.id, 10, 1999);
  await payOrder(orgId, orderId);
  await settle(orgId, "loss");
  await seedModels(orgId, store, variants.a.variant.id);
  const { scores, recommended } = await asOrg(setupCtx.app, orgId, async (c) =>
    evaluateProductMarket(c, orgId, { storeId: store.id, productId: variants.b.product.id, country: "US" }));
  // B: price 999, landed 400 + 499 + round((999+499) x 10%) = 150 = 1049.
  const byModel = Object.fromEntries(scores.map((s) => [s.model, s]));
  assert.equal(byModel.affiliate.expectedContributionMinor, -48, "margin -50 x 95%, floored");
  assert.equal(byModel.affiliate.rank, 1);
  assert.equal(byModel.b2b_wholesale.expectedContributionMinor, -50, "store price 999 - 1049");
  assert.equal(byModel.b2b_wholesale.rank, 2);
  assert.equal(byModel.d2c.expectedContributionMinor, -550, "999 - 1049 - CAC 500");
  assert.equal(recommended, "affiliate", "the engine recommends the least-bad model, never nothing");
});

test("strategy: grading the affiliate recommendation hits exactly", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "strategy-grade");
  const { orderId } = await seedPlacedOrder(orgId, store, variants.a.variant.id, 10, 1999);
  await payOrder(orgId, orderId);
  await settle(orgId, "grade");
  await asOrg(setupCtx.app, orgId, async (c) => { await computeOrderMargin(c, orgId, orderId); });
  await seedModels(orgId, store, variants.a.variant.id);
  const { evaluation } = await asOrg(setupCtx.app, orgId, async (c) =>
    evaluateProductMarket(c, orgId, { storeId: store.id, productId: variants.a.product.id, country: "US" }));
  assert.equal(evaluation.recommended_model, "affiliate");
  // A 1-unit order AFTER the evaluation, paid + settled: realised
  // per unit is (1999 - 1000 - 499 - 250 - 0) = 250, affiliate keeps
  // 95% = 237 — exactly the prediction.
  const { orderId: gradeOrderId } = await seedPlacedOrder(orgId, store, variants.a.variant.id, 1, 1999);
  await payOrder(orgId, gradeOrderId);
  await settle(orgId, "grade2");
  const result = await asOrg(setupCtx.app, orgId, async (c) =>
    gradeStrategyEvaluation(c, orgId, { evaluationId: evaluation.id }));
  assert.equal(result.graded, true);
  assert.equal(result.realisedMinor, 237);
  assert.equal(result.predictedMinor, 237);
  assert.equal(result.accuracy.hit, true);
  assert.equal(result.accuracy.relError, 0);
  assert.equal(result.orders, 1);
  const { evaluation: graded } = await asOrg(setupCtx.app, orgId, async (c) =>
    getStrategyEvaluation(c, orgId, evaluation.id));
  assert.equal(graded.status, "graded");
  assert.ok(graded.graded_at);
});

test("strategy: grading with no orders since the evaluation grades nothing", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "strategy-nograde");
  const { orderId } = await seedPlacedOrder(orgId, store, variants.a.variant.id, 10, 1999);
  await payOrder(orgId, orderId);
  await settle(orgId, "nograde");
  await seedModels(orgId, store, variants.a.variant.id);
  const { evaluation } = await asOrg(setupCtx.app, orgId, async (c) =>
    evaluateProductMarket(c, orgId, { storeId: store.id, productId: variants.b.product.id, country: "US" }));
  const result = await asOrg(setupCtx.app, orgId, async (c) =>
    gradeStrategyEvaluation(c, orgId, { evaluationId: evaluation.id }));
  assert.equal(result.graded, false);
  assert.match(result.reason, /no paid single-variant order/);
});

test("strategy: grading D2C subtracts the acquisition cost at grade time", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "strategy-d2cgrade");
  const { orderId } = await seedPlacedOrder(orgId, store, variants.a.variant.id, 10, 1999);
  await payOrder(orgId, orderId);
  await settle(orgId, "d2cgrade");
  await asOrg(setupCtx.app, orgId, async (c) => { await computeOrderMargin(c, orgId, orderId); });
  await seedModels(orgId, store, variants.a.variant.id);
  // Everything but D2C off: the recommendation is D2C at CAC 500.
  await asOrg(setupCtx.app, orgId, async (c) => {
    for (const model of ["affiliate", "multi_vendor", "b2b_wholesale", "gifting", "subscription", "reseller"]) {
      await setStrategyModelFlag(c, orgId, { storeId: store.id, model, enabled: false });
    }
  });
  const { evaluation } = await asOrg(setupCtx.app, orgId, async (c) =>
    evaluateProductMarket(c, orgId, { storeId: store.id, productId: variants.a.product.id, country: "US" }));
  assert.equal(evaluation.recommended_model, "d2c");
  const { orderId: gradeOrderId } = await seedPlacedOrder(orgId, store, variants.a.variant.id, 1, 1999);
  await payOrder(orgId, gradeOrderId);
  await settle(orgId, "d2cgrade2");
  const result = await asOrg(setupCtx.app, orgId, async (c) =>
    gradeStrategyEvaluation(c, orgId, { evaluationId: evaluation.id }));
  // Predicted -250 (CAC 5000/10 = 500 at evaluation time). At grade
  // time 11 paid units share the same 5000 spend, so CAC is
  // floor(5000/11) = 454 and the realised D2C contribution is
  // 250 - 454 = -204 — the grade proves the arithmetic, and the
  // moving CAC is exactly why the accuracy misses.
  assert.equal(result.graded, true);
  assert.equal(result.predictedMinor, -250);
  assert.equal(result.realisedMinor, -204);
  assert.equal(result.accuracy.hit, false);
  assert.ok(Math.abs(result.accuracy.relError - 0.184) < 0.001);
});
