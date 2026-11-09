// @botsteam-commerce/commerce-core — Enterprise P2 growth engine tests.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";

const tokenHash = (value) => createHash("sha256").update(value).digest("hex");
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { walkCapability, requireCapability, registerSupplier } from "./supplier-capabilities.mjs";
import { walkMachine } from "./ai-manager.mjs";
import { createCompetitor, generateForecast } from "./p1.mjs";
import { evaluateProductMarket, getStrategyEvaluation } from "./strategy.mjs";
import { createBrandKit, saveLibraryTheme, applyThemeToStore } from "./multi-store.mjs";
import {
  runBrandChecks, listBrandChecks, acknowledgeBrandCheck, dismissBrandCheck,
  computeSupplierQuality, reviewSupplierQuality, listSupplierQuality,
  createProfitOpportunity, listProfitOpportunities, buildProfitPlan, listProfitAllocations,
  approveProfitAllocation, rejectProfitAllocation, executeProfitAllocation, gradeProfitAllocation,
  createLabScenario, runLabScenario, listLabScenarios, getLabScenario,
  provisionTenant, listProvisionedTenants, checkTenantLimit, recordBillingEvent, listBillingEvents,
  changeTenantPlan, suspendTenant,
} from "./p2.mjs";

let setupCtx;
test.before(async () => { setupCtx = await setupTestDb(); });
test.after(async () => { await teardownTestDb(setupCtx); });

const noonDaysAgo = (n) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  d.setUTCHours(12, 0, 0, 0);
  return d;
};

// Seed: one org, one brand, two stores, real suppliers, real primary
// offers, real inventory. Store A: V1 tees 1999 (cost 1000, lead 5d,
// stock 10), V2 mugs 999 (cost 400, lead 3d, untracked), V3-low caps
// 900 (cost 1000 — below its own floor, for the refusal test).
// Store B: W1 jackets 2999 (cost 1000, lead 5d).
async function seed(orgId, slug) {
  return asOrg(setupCtx.app, orgId, async (c) => {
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
      ["v1", "a", 1999, 1000, 5], ["v2", "a", 999, 400, 3], ["v3low", "a", 900, 1000, 5],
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
      const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, `${slug}-${key.toUpperCase()}`, `${slug} ${key}`]);
      await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, $3, 'USD', $4, true)", [variant.id, sp.id, cost, lead]);
    }
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 10, 0)", [orgId, variants.v1.variant.id, supplier.id]);
    for (const key of ["a", "b"]) {
      await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, stores[key].id]);
      await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, stores[key].id]);
    }
    return { stores, brand, variants, supplier, owner, member };
  });
}

async function seedCustomer(c, orgId, email) {
  const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id", [orgId, email, "P2 Buyer"]);
  return customer;
}

async function seedPaidOrder(c, orgId, store, variant, { customerId = null, quantity = 1, price = null, at = new Date() }) {
  const unitPrice = price ?? 1999;
  const { rows: [cart] } = await c.query("INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id", [store.id, tokenHash(`p2-${randomUUID()}`)]);
  const { rows: [quote] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, 'USD', now() + interval '1 hour') RETURNING id", [variant.id, unitPrice]);
  await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 'USD')", [cart.id, variant.id, quantity, unitPrice]);
  const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
  await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [checkout.id, variant.id, quote.id, quantity, unitPrice]);
  const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
  const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
  const { rows: [order] } = await c.query(
    "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, customer_id, total_minor, created_at) VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8, $9, $10) RETURNING id, total_minor",
    [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id, customerId, unitPrice * quantity, at.toISOString()],
  );
  await walkMachine(c, "merchant_orders", "merchant_orders", order.id, "paid");
  await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [order.id, variant.id, quote.id, quantity, unitPrice]);
  return order;
}

async function seedDeliveredPurchase(c, { orderId, supplierId, costMinor = 1000, purchasedDaysAgo, deliveredDaysAgo }) {
  const { rows: [purchase] } = await c.query(
    "INSERT INTO supplier_purchases (order_id, supplier_id, cost_minor, currency, status, created_at) VALUES ($1, $2, $3, 'USD', 'draft', $4) RETURNING id",
    [orderId, supplierId, costMinor, noonDaysAgo(purchasedDaysAgo).toISOString()],
  );
  for (const to of ["placed", "confirmed", "shipped", "delivered"]) {
    await walkMachine(c, "supplier_purchases", "supplier_purchases", purchase.id, to);
  }
  const { rows: [fulfillment] } = await c.query(
    "INSERT INTO fulfillments (order_id, supplier_purchase_id, status) VALUES ($1, $2, 'pending') RETURNING id",
    [orderId, purchase.id],
  );
  for (const to of ["packed", "shipped", "delivered"]) {
    await walkMachine(c, "fulfillments", "fulfillments", fulfillment.id, to);
  }
  await c.query(
    "UPDATE fulfillments SET shipped_at = $1, delivered_at = $2 WHERE id = $3",
    [noonDaysAgo(purchasedDaysAgo - 1).toISOString(), noonDaysAgo(deliveredDaysAgo).toISOString(), fulfillment.id],
  );
  return purchase;
}

test("p2 drift: 8 tables, RLS forced, 28 machine rows, state total 841", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { rows } = await c.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'p2_%' ORDER BY table_name",
    );
    assert.deepEqual(rows.map((r) => r.table_name), [
      "p2_billing_events", "p2_brand_checks", "p2_lab_scenarios", "p2_profit_allocations",
      "p2_profit_opportunities", "p2_supplier_quality", "p2_tenant_limits", "p2_tenants",
    ]);
    const { rows: [forced] } = await c.query("SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE 'p2_%' AND relforcerowsecurity = true");
    assert.equal(forced.n, 8, "every p2 table is RLS FORCED");
    const { rows: machine } = await c.query("SELECT entity, count(*)::int AS n FROM state_transitions WHERE entity LIKE 'p2_%' GROUP BY entity ORDER BY entity");
    assert.deepEqual(Object.fromEntries(machine.map((r) => [r.entity, r.n])), {
      p2_brand_checks: 6, p2_lab_scenarios: 4, p2_profit_allocations: 5,
      p2_supplier_quality: 6, p2_tenants: 7,
    });
    const { rows: [state] } = await c.query("SELECT count(*)::int AS n FROM state_transitions");
    assert.equal(state.n, 841, "420 + 28 (0057 p2 growth) + 22 (0058 agentic commerce) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  });
});

test("p2 brand: a bare store opens 4 findings; fixes close them, a dismissal stands; a draft kit with no story opens 2", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "p2-brand");
  await asOrg(setupCtx.app, orgId, async (c) => {
    await c.query("INSERT INTO store_locales (org_id, store_id, locale, is_default) VALUES ($1, $2, 'en-US', true), ($1, $2, 'hi-IN', false)", [orgId, stores.a.id]);
    const first = await runBrandChecks(c, orgId, stores.a.id);
    assert.deepEqual(first.open.map((r) => r.kind), [
      "brand_kit_missing", "competitor_positioning_missing", "locale_untranslated", "theme_missing",
    ], "a bare store fails on kit, theme, locale and positioning");
    assert.equal(first.coverage.find((x) => x.locale === "hi-IN").translated, 0, "hi-IN has nothing translated");
    assert.equal(first.coverage.find((x) => x.locale === "hi-IN").keys, 3, "the surface is 3 products + 0 pages in store A");
    const localeRow = first.open.find((r) => r.kind === "locale_untranslated");
    const dismissed = await dismissBrandCheck(c, orgId, localeRow.id);
    assert.equal(dismissed.status, "dismissed", "dismissed explicitly");
    // Fix everything except the dismissed locale: kit + theme + competitor.
    await createBrandKit(c, orgId, stores.a.id, { names: ["P2 Brand"], story: "A brand with a story.", palette: { colors: { primary: "#7c3aed" } }, voice: "warm" });
    const theme = await saveLibraryTheme(c, orgId, { name: "P2 Brand theme", tokens: { colors: { primary: "#7c3aed" } } });
    await applyThemeToStore(c, orgId, stores.a.id, theme.id);
    await createCompetitor(c, orgId, stores.a.id, { name: "Rival", source: "manual" });
    // A translation lands for hi-IN — but the finding was dismissed,
    // so the re-check must not resurrect it.
    await c.query(
      "INSERT INTO translations (org_id, store_id, subject_type, subject_id, field, locale, source_text, translated_text, status) VALUES ($1, $2, 'product', $3, 'name', 'hi-IN', 'Tee', 'टी-शर्ट', 'approved')",
      [orgId, stores.a.id, variants.v1.product.id],
    );
    const second = await runBrandChecks(c, orgId, stores.a.id);
    assert.deepEqual(second.open.map((r) => r.kind), ["brand_kit_draft"], "only the draft kit is still open");
    assert.deepEqual(second.closed.map((r) => r.kind).sort(), [
      "brand_kit_missing", "competitor_positioning_missing", "theme_missing",
    ], "the fixed conditions close");
    assert.equal(second.keptDismissed.length, 1, "the dismissed locale finding stands");
    assert.equal(second.keptDismissed[0].kind, "locale_untranslated", "the dismissal was the locale finding");
    const stillDismissed = await listBrandChecks(c, orgId, stores.a.id, { status: "dismissed" });
    assert.equal(stillDismissed.length, 1, "dismissed stays dismissed after the fix lands");
    // Store B: a draft kit with an empty story, inserted directly
    // (createBrandKit refuses an empty story, as it should).
    await c.query(
      "INSERT INTO store_brand_kits (org_id, store_id, names, story, palette, voice, status) VALUES ($1, $2, '[]'::jsonb, '', '{}'::jsonb, '', 'draft')",
      [orgId, stores.b.id],
    );
    const bChecks = await runBrandChecks(c, orgId, stores.b.id);
    assert.deepEqual(bChecks.open.map((r) => r.kind), [
      "brand_kit_draft", "brand_story_empty", "competitor_positioning_missing", "theme_missing",
    ], "a draft kit with no story opens both kit findings");
    const acked = await acknowledgeBrandCheck(c, orgId, bChecks.open.find((r) => r.kind === "brand_kit_draft").id);
    assert.equal(acked.status, "acknowledged", "acknowledged via the machine");
  });
});

test("p2 quality: 5 on-time deliveries, no returns, no refunds is good and touches no capability", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants, supplier } = await seed(orgId, "p2-quality-good");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const customer = await seedCustomer(c, orgId, `p2-qg-${randomUUID()}@example.test`);
    for (let i = 1; i <= 5; i++) {
      const order = await seedPaidOrder(c, orgId, stores.a, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: noonDaysAgo(i) });
      await seedDeliveredPurchase(c, { orderId: order.id, supplierId: supplier.id, purchasedDaysAgo: i + 5, deliveredDaysAgo: i + 2 });
    }
    const quality = await computeSupplierQuality(c, orgId, { supplierId: supplier.id });
    assert.equal(quality.status, "good", "all on time, no defects, no refunds");
    assert.equal(quality.on_time_bps, 10000, "5 of 5 on time");
    assert.equal(quality.defect_bps, 0, "no returns");
    assert.equal(quality.refund_bps, 0, "no refunds");
    assert.equal(quality.delivered_orders, 5, "five delivered purchases in the window");
    assert.equal(quality.suspendedCapability, false, "a good supplier loses nothing");
    const { rows: [cap] } = await c.query("SELECT status FROM supplier_capabilities WHERE supplier_id = $1 AND capability = 'create_order'", [supplier.id]);
    assert.equal(cap.status, "unverified", "the capability was never walked");
    assert.equal((await listSupplierQuality(c, orgId, { status: "good" })).length, 1, "one good supplier listed");
  });
});

test("p2 quality: late + returns + refunds suspend the supplier and block new orders until an owner reviews it", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants, supplier, owner, member } = await seed(orgId, "p2-quality-bad");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const customer = await seedCustomer(c, orgId, `p2-qb-${randomUUID()}@example.test`);
    const orders = [];
    for (let i = 1; i <= 10; i++) {
      const order = await seedPaidOrder(c, orgId, stores.a, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: noonDaysAgo(i) });
      orders.push(order);
      // 8 on time (bought 7d ago, delivered 3d ago, lead 5d), 2 late
      // (bought 12d ago, delivered 2d ago — 5 days past the lead).
      const late = i > 8;
      await seedDeliveredPurchase(c, {
        orderId: order.id, supplierId: supplier.id,
        purchasedDaysAgo: late ? i + 10 : i + 5, deliveredDaysAgo: late ? 2 : i + 2,
      });
    }
    await c.query("INSERT INTO return_requests (order_id, reason, status) VALUES ($1, 'defective item', 'requested')", [orders[0].id]);
    // The order total is trigger-maintained, so RETURNING shows the
    // inserted value, not the final total: re-read it.
    const { rows: [totalRow] } = await c.query("SELECT total_minor FROM merchant_orders WHERE id = $1", [orders[1].id]);
    const { rows: [intent] } = await c.query(
      "INSERT INTO payment_intents (order_id, provider, provider_intent_id, amount_minor, currency) VALUES ($1, 'test', $2, $3, 'USD') RETURNING id",
      [orders[1].id, `test-${randomUUID()}`, Number(totalRow.total_minor)],
    );
    const { rows: [refund] } = await c.query(
      "INSERT INTO refunds (order_id, payment_intent_id, amount_minor, currency) VALUES ($1, $2, 1000, 'USD') RETURNING id",
      [orders[1].id, intent.id],
    );
    await walkMachine(c, "refunds", "refunds", refund.id, "succeeded");
    const quality = await computeSupplierQuality(c, orgId, { supplierId: supplier.id });
    assert.equal(quality.status, "suspended", "8/10 on time breaches the 90% floor");
    assert.equal(quality.on_time_bps, 8000, "8 of 10 on time");
    assert.equal(quality.defect_bps, 1000, "1 return over 10 delivered orders");
    assert.equal(Number(quality.refunded_minor), 1000, "one 1000 refund");
    assert.equal(Number(quality.paid_minor), 10 * 2748, "ten 2748 orders paid (1999 + 499 freight + 250 tax)");
    assert.equal(quality.refund_bps, 364, "1000 over 27480 is 364 bps");
    assert.match(quality.suspended_reason, /on-time 8000/, "the reason names the on-time breach");
    assert.match(quality.suspended_reason, /defect 1000/, "the reason names the defect breach");
    assert.equal(quality.suspendedCapability, true, "the verified capability is walked to failed");
    const { rows: [cap] } = await c.query("SELECT status FROM supplier_capabilities WHERE supplier_id = $1 AND capability = 'create_order'", [supplier.id]);
    assert.equal(cap.status, "failed", "create_order is failed while suspended");
    await assert.rejects(requireCapability(c, orgId, { supplierId: supplier.id, capability: "create_order" }), (err) => err.code === "capability_not_verified", "new orders are blocked");
    await assert.rejects(reviewSupplierQuality(c, orgId, { qualityId: quality.id, memberId: member.id, decision: "reinstate" }), (err) => err.code === "p2_owner_approval_required", "a non-owner cannot review");
    const reviewed = await reviewSupplierQuality(c, orgId, { qualityId: quality.id, memberId: owner.id, decision: "reinstate" });
    assert.equal(reviewed.status, "good", "the owner reinstates after review");
    const { rows: [cap2] } = await c.query("SELECT status FROM supplier_capabilities WHERE supplier_id = $1 AND capability = 'create_order'", [supplier.id]);
    assert.equal(cap2.status, "verified_sandbox", "the capability is re-verified in the sandbox");
  });
});

test("p2 profit: demand and strategy opportunities derive their numbers; manual needs numbers + a floor assertion; below-floor and no-spend are refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "p2-profit-opp");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const customer = await seedCustomer(c, orgId, `p2-po-${randomUUID()}@example.test`);
    for (let i = 1; i <= 28; i++) {
      await seedPaidOrder(c, orgId, stores.a, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: noonDaysAgo(i) });
    }
    const forecast = await generateForecast(c, orgId, stores.a.id, variants.v1.variant.id, { horizonDays: 30 });
    const demand = await createProfitOpportunity(c, orgId, { storeId: stores.a.id, sourceType: "demand_forecast", sourceId: forecast.id });
    assert.equal(Number(demand.expected_contribution_minor), 30 * (1999 - 1000), "30 units x 999 contribution");
    assert.equal(Number(demand.required_spend_minor), 30000, "30 units x the 1000 cost");
    assert.equal(Number(demand.ev_bps), 9990, "9990 bps per rupee");
    assert.equal(demand.floor_status, "ok", "1999 clears the 1000 floor");
    // Strategy: a campaign with 2800 spend over 28 paid units is a
    // CAC of 100. The opportunity takes the best CAC-bearing model.
    await c.query("INSERT INTO ad_campaigns (org_id, store_id, platform, name, status, daily_budget_minor, currency) VALUES ($1, $2, 'meta', 'P2 Campaign', 'active', 5000, 'USD')", [orgId, stores.a.id]);
    const { rows: [campaign] } = await c.query("SELECT id FROM ad_campaigns WHERE org_id = $1", [orgId]);
    await c.query("INSERT INTO ad_metrics (org_id, store_id, campaign_id, metric_date, spend_minor, impressions, clicks, conversions, revenue_minor) VALUES ($1, $2, $3, CURRENT_DATE, 2800, 100, 10, 10, 19990)", [orgId, stores.a.id, campaign.id]);
    const { evaluation } = await evaluateProductMarket(c, orgId, { storeId: stores.a.id, productId: variants.v1.product.id, country: "US" });
    const { scores } = await getStrategyEvaluation(c, orgId, evaluation.id);
    const d2c = scores.find((s) => s.model === "d2c");
    assert.equal(Number(d2c.detail.cacMinor), 100, "2800 spend over 28 paid units is a CAC of 100");
    const strategy = await createProfitOpportunity(c, orgId, { storeId: stores.a.id, sourceType: "strategy_evaluation", sourceId: evaluation.id });
    assert.equal(strategy.detail.model, "d2c", "the best CAC-bearing model is D2C");
    assert.equal(Number(strategy.expected_contribution_minor), Number(d2c.expected_contribution_minor) * Number(d2c.typical_quantity), "per-unit contribution x typical quantity");
    assert.equal(Number(strategy.required_spend_minor), 100 * Number(d2c.typical_quantity), "CAC x typical quantity");
    const manual = await createProfitOpportunity(c, orgId, { storeId: stores.a.id, sourceType: "manual", name: "Festive push", expectedContributionMinor: 5000, requiredSpendMinor: 10000, floorOk: true });
    assert.equal(Number(manual.ev_bps), 5000, "5000 over 10000 is 5000 bps");
    assert.equal(manual.floor_status, "ok", "the caller asserted the floor");
    await assert.rejects(createProfitOpportunity(c, orgId, { storeId: stores.a.id, sourceType: "manual", name: "No floor", expectedContributionMinor: 100, requiredSpendMinor: 100 }), (err) => err.code === "p2_opportunity_floor_unknown", "a manual opportunity without a floor assertion is refused");
    // Below the floor: the 900 variant costs 1000, so its floor is
    // 1000 and its price is below it.
    const lowForecast = await generateForecast(c, orgId, stores.a.id, variants.v3low.variant.id, { horizonDays: 30 });
    await assert.rejects(createProfitOpportunity(c, orgId, { storeId: stores.a.id, sourceType: "demand_forecast", sourceId: lowForecast.id }), (err) => err.code === "p2_opportunity_below_floor", "a below-floor variant cannot be funded");
  });
  // A strategy evaluation with no campaign spend has no CAC-bearing
  // model, so nothing there competes for budget.
  const orgId2 = randomUUID();
  const { stores: stores2, variants: variants2 } = await seed(orgId2, "p2-profit-nospend");
  await asOrg(setupCtx.app, orgId2, async (c) => {
    const { evaluation } = await evaluateProductMarket(c, orgId2, { storeId: stores2.a.id, productId: variants2.v1.product.id, country: "US" });
    await assert.rejects(createProfitOpportunity(c, orgId2, { storeId: stores2.a.id, sourceType: "strategy_evaluation", sourceId: evaluation.id }), (err) => err.code === "p2_opportunity_no_spend", "no CAC means no budget competition");
  });
});

test("p2 profit plan: EV ranks the funding, the budget caps the plan, approve -> execute records a prediction, grading resolves it", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants, owner, member } = await seed(orgId, "p2-profit-plan");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const customer = await seedCustomer(c, orgId, `p2-pp-${randomUUID()}@example.test`);
    for (let i = 1; i <= 28; i++) {
      await seedPaidOrder(c, orgId, stores.a, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: noonDaysAgo(i) });
    }
    await c.query("INSERT INTO ad_campaigns (org_id, store_id, platform, name, status, daily_budget_minor, currency) VALUES ($1, $2, 'meta', 'P2 Plan Campaign', 'active', 5000, 'USD')", [orgId, stores.a.id]);
    const { rows: [campaign] } = await c.query("SELECT id FROM ad_campaigns WHERE org_id = $1", [orgId]);
    await c.query("INSERT INTO ad_metrics (org_id, store_id, campaign_id, metric_date, spend_minor, impressions, clicks, conversions, revenue_minor) VALUES ($1, $2, $3, CURRENT_DATE, 2800, 100, 10, 10, 19990)", [orgId, stores.a.id, campaign.id]);
    const forecast = await generateForecast(c, orgId, stores.a.id, variants.v1.variant.id, { horizonDays: 30 });
    const demand = await createProfitOpportunity(c, orgId, { storeId: stores.a.id, sourceType: "demand_forecast", sourceId: forecast.id });
    const { evaluation } = await evaluateProductMarket(c, orgId, { storeId: stores.a.id, productId: variants.v1.product.id, country: "US" });
    const strategy = await createProfitOpportunity(c, orgId, { storeId: stores.a.id, sourceType: "strategy_evaluation", sourceId: evaluation.id });
    const manual = await createProfitOpportunity(c, orgId, { storeId: stores.a.id, sourceType: "manual", name: "Festive push", expectedContributionMinor: 5000, requiredSpendMinor: 10000, floorOk: true });
    const plan = await buildProfitPlan(c, orgId, { storeId: stores.a.id, availableBudgetMinor: 20000, dailyBudgetMinor: 20000 });
    assert.equal(plan.budgetMinor, 20000, "the budget is the smaller of available and daily");
    assert.equal(plan.allocatedMinor, 20000, "the whole budget is allocated");
    assert.equal(plan.allocations.length, 2, "strategy in full, demand partially, manual unfunded");
    assert.equal(plan.allocations[0].opportunity_id, strategy.id, "the highest EV per rupee funds first");
    assert.equal(Number(plan.allocations[0].amount_minor), Number(strategy.required_spend_minor), "strategy funds in full");
    const demandAlloc = plan.allocations.find((a) => a.opportunity_id === demand.id);
    assert.equal(Number(demandAlloc.amount_minor), 20000 - Number(strategy.required_spend_minor), "demand takes what is left");
    assert.equal(Number(demandAlloc.expected_contribution_minor), Math.round((29970 * Number(demandAlloc.amount_minor)) / 30000), "a partial funding scales the expectation pro-rata");
    assert.deepEqual(plan.unfunded.map((u) => u.opportunityId), [manual.id], "the manual opportunity is unfunded");
    assert.equal(plan.unfunded[0].reason, "budget exhausted", "the reason is named");
    await assert.rejects(approveProfitAllocation(c, orgId, { allocationId: demandAlloc.id, memberId: member.id }), (err) => err.code === "p2_owner_approval_required", "a non-owner cannot approve");
    const approved = await approveProfitAllocation(c, orgId, { allocationId: demandAlloc.id, memberId: owner.id });
    assert.equal(approved.status, "approved", "approved by the owner");
    const executed = await executeProfitAllocation(c, orgId, { allocationId: demandAlloc.id });
    assert.equal(executed.status, "executed", "executed");
    assert.notEqual(executed.predictionId, null, "execution records a prediction for the learning loop");
    const graded = await gradeProfitAllocation(c, orgId, { allocationId: demandAlloc.id, actualContributionMinor: 19000 });
    assert.equal(graded.status, "resolved", "grading resolves the prediction");
    const rejected = await rejectProfitAllocation(c, orgId, { allocationId: plan.allocations[0].id, memberId: owner.id });
    assert.equal(rejected.status, "rejected", "the strategy allocation is rejected");
    const reopened = (await listProfitOpportunities(c, orgId, stores.a.id, { status: "open" })).find((o) => o.id === strategy.id);
    assert.ok(reopened, "rejecting re-opens the opportunity for a later plan");
  });
});

test("p2 lab: a named scenario runs on the Twin engine and keeps its last run; a bad kind is refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores } = await seed(orgId, "p2-lab");
  await asOrg(setupCtx.app, orgId, async (c) => {
    await assert.rejects(createLabScenario(c, orgId, { storeId: stores.a.id, name: "Bad", kind: "teleport" }), (err) => err.code === "p2_lab_bad_kind", "only the Twin's kinds exist");
    const scenario = await createLabScenario(c, orgId, { storeId: stores.a.id, name: "Price 2199", kind: "price_change", inputs: { priceMinor: 2199, expectedUnits: 100 } });
    assert.equal(scenario.status, "draft", "a scenario is born a draft");
    const run = await runLabScenario(c, orgId, scenario.id);
    assert.equal(run.simulation.status, "done", "the Twin ran it");
    assert.equal(run.simulation.kind, "price_change", "the scenario's kind is the simulation's kind");
    assert.notEqual(run.simulation.outputs, null, "the run produced outputs");
    assert.equal(run.scenario.status, "active", "running activates the scenario");
    const again = await runLabScenario(c, orgId, scenario.id);
    assert.notEqual(again.simulation.id, run.simulation.id, "a re-run is a new simulation, not an overwrite");
    const fetched = await getLabScenario(c, orgId, scenario.id);
    assert.equal(fetched.lastSimulation.id, again.simulation.id, "the last run is the latest one");
    assert.equal((await listLabScenarios(c, orgId, { storeId: stores.a.id })).length, 1, "one scenario listed");
  });
});

test("p2 tenants: provisioning builds a merchant end to end; limits bind; plan, suspend and billing hooks work", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seed(orgId, "p2-tenant-platform");
  const provisioned = await asOrg(setupCtx.app, orgId, async (c) => {
    return provisionTenant(c, {
      slug: "p2-tenant-a", name: "P2 Tenant A", plan: "starter",
      palette: { colors: { primary: "#7c3aed" } }, story: "A test tenant store.",
      provisionedByOrgId: orgId,
    });
  });
  assert.equal(provisioned.tenant.status, "active", "a provisioned tenant is active");
  assert.equal(provisioned.tenant.plan, "starter", "starter plan");
  assert.equal(provisioned.tenant.provisioned_by_org_id, orgId, "the provisioner is recorded");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const mine = await listProvisionedTenants(c, orgId);
    assert.equal(mine.length, 1, "the provisioner sees the tenant it provisioned");
    assert.equal(mine[0].slug, "p2-tenant-a", "the provisioned slug");
  });
  await asOrg(setupCtx.app, provisioned.orgId, async (c) => {
    const { rows: [store] } = await c.query("SELECT * FROM stores WHERE id = $1", [provisioned.storeId]);
    assert.equal(store.slug, "p2-tenant-a", "the store carries the tenant slug");
    const { rows: [theme] } = await c.query("SELECT * FROM store_theme_assignments WHERE store_id = $1", [provisioned.storeId]);
    assert.ok(theme, "the tenant's theme is applied");
    const { rows: [kit] } = await c.query("SELECT * FROM store_brand_kits WHERE store_id = $1", [provisioned.storeId]);
    assert.equal(kit.status, "draft", "the brand kit is born a draft, never auto-applied");
    assert.equal(kit.story, "A test tenant store.", "the tenant's story is recorded");
    const stores = await checkTenantLimit(c, provisioned.orgId, { kind: "stores" });
    assert.deepEqual(stores, { kind: "stores", current: 1, limit: 1, allowed: false, remaining: 0 }, "one store is the starter limit");
    const products = await checkTenantLimit(c, provisioned.orgId, { kind: "products" });
    assert.deepEqual(products, { kind: "products", current: 0, limit: 100, allowed: true, remaining: 100 }, "no products yet");
    const changed = await changeTenantPlan(c, provisioned.orgId, { tenantId: provisioned.tenant.id, plan: "growth" });
    assert.equal(changed.plan, "growth", "growth plan");
    const afterChange = await checkTenantLimit(c, provisioned.orgId, { kind: "stores" });
    assert.deepEqual(afterChange, { kind: "stores", current: 1, limit: 5, allowed: true, remaining: 4 }, "growth allows 5 stores");
    await recordBillingEvent(c, provisioned.orgId, { tenantId: provisioned.tenant.id, event: "limit_hit", payload: { kind: "stores" } });
    const events = await listBillingEvents(c, provisioned.orgId, {});
    // All four events land in one transaction, so created_at ties:
    // assert the set, not the sub-second order.
    assert.deepEqual(events.map((e) => e.event).sort(), ["limit_hit", "plan_changed", "tenant_provisioned"], "the hook, the plan change, the provisioning");
    const suspended = await suspendTenant(c, provisioned.orgId, { tenantId: provisioned.tenant.id });
    assert.equal(suspended.status, "suspended", "suspended");
    const afterSuspend = await listBillingEvents(c, provisioned.orgId, {});
    assert.equal(afterSuspend.length, 4, "four hooks recorded");
    assert.ok(afterSuspend.some((e) => e.event === "tenant_suspended"), "the suspension is a billing hook too");
  });
  await asOrg(setupCtx.app, orgId, async (c) => {
    await assert.rejects(provisionTenant(c, { slug: "p2-tenant-a", name: "Copy", plan: "starter" }), (err) => err.code === "p2_tenant_slug_taken", "a slug is taken once");
    await assert.rejects(provisionTenant(c, { slug: "p2-tenant-b", name: "Bad plan", plan: "mega" }), (err) => err.code === "p2_tenant_bad_plan", "only starter, growth and scale exist");
  });
});
