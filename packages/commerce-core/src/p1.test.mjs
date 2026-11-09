// @botsteam-commerce/commerce-core — Enterprise P1 growth engine tests.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";

const tokenHash = (value) => createHash("sha256").update(value).digest("hex");
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { walkCapability, registerSupplier } from "./supplier-capabilities.mjs";
import { walkMachine } from "./ai-manager.mjs";
import {
  P1_PRICE_MOVE_THRESHOLD_BPS,
  createCompetitor, archiveCompetitor, listCompetitors,
  recordCompetitorPrice, listPriceEvents, acknowledgePriceEvent, dismissPriceEvent,
  gradeRadarPrediction, generateForecast, listForecasts, cashRequirementForForecast,
  checkStockouts, listStockoutWarnings, acknowledgeStockoutWarning, resolveStockoutWarning,
  createNegotiation, listNegotiations, listNegotiationSteps, proposeTerms, counterTerms,
  acceptNegotiation, rejectNegotiation, expireNegotiation,
  createCreative, addCreativeVariant, recordCreativeResult, listCreatives,
  listCreativeVariants, pickCreativeWinner, approveCreative, activateCreative,
  pauseCreative, archiveCreative, computeCohorts, listCohorts, detectChurnSignals,
  listChurnSignals, actionChurnSignal, dismissChurnSignal,
  scoreStores, listStoreScores, proposeAllocation, listAllocations,
  approveAllocation, rejectAllocation, executeAllocation,
} from "./p1.mjs";

let setupCtx;
test.before(async () => { setupCtx = await setupTestDb(); });
test.after(async () => { await teardownTestDb(setupCtx); });

// Seed: one org, one brand, two stores (A = demand/stockout/radar,
// B = CLV + the better cross-store target), real suppliers, real
// primary offers, real inventory, real paid orders.
//   Store A: V1 tees 1999 (cost 1000, lead 5d, stock 10, 1 sale/day
//     for 28 days), V2 mugs 999 (cost 400, lead 3d, untracked, no
//     sales), V3 caps 2999 (no primary offer, stock 5, no sales),
//     V4 socks 1499 (cost 500, untracked, 1 sale/day for 28 days).
//   Store B: W1 jackets 2999 (cost 1000), customers C1 (Jun, 2
//     orders), C3 (Jul, 1 order), C4 (Sep 3 units + Oct 1 unit),
//     C2 (Nov 3, 1 order) — the cohort/churn numbers below come
//     from these rows.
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
    // registerSupplier creates the capability matrix rows too —
    // walkCapability needs them (an unregistered capability cannot
    // move to verified).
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

// A paid order on a given day (noon UTC, so the day bucket is stable
// in any timezone). Follows the ux.test.mjs seedOrder chain —
// priceCheckout creates the checkout_price_quotes row itself (a
// direct insert trips its RLS policy) — then the order is marked
// paid with the requested date and customer.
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
  // Orders are born 'placed' — the machine walks them to 'paid'.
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

test("p1 drift: 14 tables, RLS forced, 30 machine rows, state total 841", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { rows } = await c.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'p1_%' ORDER BY table_name",
    );
    assert.deepEqual(rows.map((r) => r.table_name), [
      "p1_allocations", "p1_churn_signals", "p1_clv_cohorts", "p1_competitor_prices",
      "p1_competitors", "p1_creative_results", "p1_creative_variants", "p1_creatives",
      "p1_demand_forecasts", "p1_negotiation_steps", "p1_negotiations", "p1_price_events",
      "p1_stockout_warnings", "p1_store_scores",
    ]);
    const { rows: [forced] } = await c.query("SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE 'p1_%' AND relforcerowsecurity = true");
    assert.equal(forced.n, 14, "every p1 table is RLS FORCED");
    const { rows: machine } = await c.query("SELECT entity, count(*)::int AS n FROM state_transitions WHERE entity LIKE 'p1_%' GROUP BY entity ORDER BY entity");
    assert.deepEqual(Object.fromEntries(machine.map((r) => [r.entity, r.n])), {
      p1_allocations: 5, p1_churn_signals: 3, p1_creatives: 7, p1_demand_forecasts: 2,
      p1_negotiations: 6, p1_price_events: 3, p1_stockout_warnings: 4,
    });
    const { rows: [state] } = await c.query("SELECT count(*)::int AS n FROM state_transitions");
    assert.equal(state.n, 841, "390 + 30 (0056 p1 growth) + 28 (0057 p2 growth) + 22 (0058 agentic commerce) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  });
});

test("p1 radar: baseline is not a move, a 6% move opens an event + a prediction, a 3% move does not, live is refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "p1-radar");
  await asOrg(setupCtx.app, orgId, async (c) => {
    await assert.rejects(createCompetitor(c, orgId, stores.a.id, { name: "Rival", source: "live" }), (err) => err.code === "p1_live_scraping_needs_approval");
    const rival = await createCompetitor(c, orgId, stores.a.id, { name: "Rival", source: "manual", url: "https://rival.example.test" });
    assert.equal((await listCompetitors(c, orgId, stores.a.id)).length, 1, "one competitor listed");
    const first = await recordCompetitorPrice(c, orgId, stores.a.id, rival.id, { productId: variants.v1.product.id, priceMinor: 1999, currency: "USD" });
    assert.equal(first.event, null, "the first observation is a baseline, never a move");
    const small = await recordCompetitorPrice(c, orgId, stores.a.id, rival.id, { productId: variants.v1.product.id, priceMinor: 2059, currency: "USD" });
    assert.equal(small.event, null, "a 3% move (60/1999) is below the 500 bps threshold");
    const big = await recordCompetitorPrice(c, orgId, stores.a.id, rival.id, { productId: variants.v1.product.id, priceMinor: 2119, currency: "USD" });
    assert.notEqual(big.event, null, "a 6% move opens an event");
    assert.equal(big.event.delta_bps, 600, "2119 vs 1999 is +600 bps");
    assert.notEqual(big.event.prediction_id, null, "the move is recorded as a forecast prediction for module 2 to grade");
    const events = await listPriceEvents(c, orgId, stores.a.id, { status: "open" });
    assert.equal(events.length, 1, "one open event");
    const acked = await acknowledgePriceEvent(c, orgId, big.event.id);
    assert.equal(acked.status, "acknowledged", "acknowledged via the machine");
    await assert.rejects(dismissPriceEvent(c, orgId, big.event.id), (err) => err.code === "invalid_transition", "an acknowledged event cannot be dismissed");
    // A newer observation grades the prediction: 2119 was predicted,
    // 2199 is what the rival actually did next.
    await recordCompetitorPrice(c, orgId, stores.a.id, rival.id, { productId: variants.v1.product.id, priceMinor: 2199, currency: "USD" });
    const graded = await gradeRadarPrediction(c, orgId, big.event.id);
    assert.equal(graded.graded, true, "graded against the next observation");
    assert.equal(graded.prediction.accuracy.hit, true, "2199 vs a 2119 prediction is within the 10% tolerance");
    const archived = await archiveCompetitor(c, orgId, rival.id);
    assert.equal(archived.status, "archived", "archived");
    await assert.rejects(recordCompetitorPrice(c, orgId, stores.a.id, rival.id, { productId: variants.v1.product.id, priceMinor: 2199, currency: "USD" }), (err) => err.code === "p1_competitor_archived");
  });
});

test("p1 demand: 1 sale/day for 28 days forecasts 30 units at full confidence; a variant with no sales forecasts zero; cash needs a primary offer", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "p1-demand");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const customer = await seedCustomer(c, orgId, `p1-demand-${randomUUID()}@example.test`);
    for (let i = 1; i <= 28; i++) {
      await seedPaidOrder(c, orgId, stores.a, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: noonDaysAgo(i) });
    }
    const forecast = await generateForecast(c, orgId, stores.a.id, variants.v1.variant.id, { horizonDays: 30 });
    assert.equal(Number(forecast.daily_rate), 1, "28 units over 28 days is 1/day");
    assert.equal(Number(forecast.forecast_units), 30, "1/day x 30 days");
    assert.equal(forecast.confidence_bps, 10000, "every day in the window had an order");
    assert.equal(forecast.method, "moving_average", "a flat daily rate has no seasonality to speak of");
    const cash = await cashRequirementForForecast(c, orgId, forecast.id);
    assert.equal(cash.cashMinor, 30 * 1000, "30 units x the 1000 primary offer cost");
    const empty = await generateForecast(c, orgId, stores.a.id, variants.v2.variant.id, { horizonDays: 30 });
    assert.equal(Number(empty.forecast_units), 0, "no sales in the window forecasts zero, not a guess");
    assert.equal(empty.confidence_bps, 0, "no days with orders means no confidence");
    assert.equal(empty.inputs.note, "no paid orders in the window — the forecast is zero, not a guess");
    const noOffer = await generateForecast(c, orgId, stores.a.id, variants.v3.variant.id, { horizonDays: 30 });
    const noCash = await cashRequirementForForecast(c, orgId, noOffer.id);
    assert.equal(noCash.cashMinor, null, "no primary offer means the landed cost is unknown");
    assert.match(noCash.unknown, /no primary supplier offer/);
    const again = await generateForecast(c, orgId, stores.a.id, variants.v1.variant.id, { horizonDays: 30 });
    const listed = await listForecasts(c, orgId, stores.a.id, { variantId: variants.v1.variant.id });
    assert.equal(listed.filter((f) => f.status === "active").length, 1, "the new forecast supersedes the old one");
    assert.equal(listed.find((f) => f.id === forecast.id).status, "superseded", "the old forecast is superseded");
    void again;
  });
});

test("p1 demand: the 28-day window counts the oldest day at any time of day (regression: noon-seeded sales failed after 12:00 UTC)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "p1-demand-window");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const customer = await seedCustomer(c, orgId, `p1-demand-window-${randomUUID()}@example.test`);
    // Fixed `now` AFTER noon UTC with sales at noon UTC on the 28
    // days ending yesterday: the old timestamp window
    // (`now - 28d`) started at 18:00 UTC 28 days ago and dropped
    // the oldest noon sale (27/28, rate 0.964…, weekday 0.75).
    // The calendar-day window counts all 28.
    const now = new Date("2026-11-08T18:00:00Z");
    for (let i = 1; i <= 28; i++) {
      const at = new Date(Date.UTC(2026, 10, 8 - i, 12, 0, 0, 0));
      await seedPaidOrder(c, orgId, stores.a, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at });
    }
    const forecast = await generateForecast(c, orgId, stores.a.id, variants.v1.variant.id, { horizonDays: 30, now });
    assert.equal(Number(forecast.daily_rate), 1, "28 noon sales over the 28 calendar days is 1/day");
    assert.equal(Number(forecast.forecast_units), 30, "1/day x 30 days");
    assert.equal(forecast.method, "moving_average", "a flat daily rate has no seasonality to speak of");
  });
});

test("p1 stockouts: low cover + lead time warns by name, untracked is skipped, no demand is silent, a second run dedupes", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "p1-stock");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const customer = await seedCustomer(c, orgId, `p1-stock-${randomUUID()}@example.test`);
    for (let i = 1; i <= 28; i++) {
      await seedPaidOrder(c, orgId, stores.a, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: noonDaysAgo(i) });
      await seedPaidOrder(c, orgId, stores.a, variants.v4.variant, { customerId: customer.id, quantity: 1, price: 1499, at: noonDaysAgo(i) });
    }
    const first = await checkStockouts(c, orgId, stores.a.id);
    assert.equal(first.warnings.length, 1, "only V1 warns — V2/V3 have no demand, V4 is untracked");
    assert.equal(Number(first.warnings[0].days_of_cover), 10, "10 units at 1/day is 10 days of cover");
    assert.equal(first.warnings[0].lead_time_days, 5, "the warning names the primary offer lead time");
    assert.equal(first.skipped.length, 1, "V4 is skipped");
    assert.match(first.skipped[0].reason, /untracked/);
    const second = await checkStockouts(c, orgId, stores.a.id);
    assert.equal(second.warnings.length, 1, "the second run returns the existing open warning, it does not open another");
    assert.equal(second.warnings[0].id, first.warnings[0].id, "same warning row");
    const acked = await acknowledgeStockoutWarning(c, orgId, first.warnings[0].id);
    assert.equal(acked.status, "acknowledged", "acknowledged via the machine");
    const resolved = await resolveStockoutWarning(c, orgId, first.warnings[0].id);
    assert.equal(resolved.status, "resolved", "resolved via the machine");
    assert.equal((await listStockoutWarnings(c, orgId, stores.a.id, { status: "open" })).length, 0, "no open warnings left");
  });
});

test("p1 negotiation: adapter channel needs a verified capability, counters are steps not statuses, acceptance needs an owner and the floor", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants, supplier, owner, member } = await seed(orgId, "p1-neg");
  await asOrg(setupCtx.app, orgId, async (c) => {
    await assert.rejects(createNegotiation(c, orgId, supplier.id, { variantId: variants.v1.variant.id, channel: "adapter" }), (err) => err.code === "capability_not_verified", "the adapter channel is gated on the verified create_order capability");
    const negotiation = await createNegotiation(c, orgId, supplier.id, { variantId: variants.v1.variant.id, channel: "manual" });
    assert.equal(negotiation.status, "draft", "born draft");
    await assert.rejects(counterTerms(c, orgId, negotiation.id, { actor: "supplier", message: "Too low.", terms: { target_price_minor: 900 } }), (err) => err.code === "p1_negotiation_wrong_status", "a draft cannot be countered");
    const proposed = await proposeTerms(c, orgId, negotiation.id, { actor: "owner", message: "We will take 100 units at 1100.", terms: { target_price_minor: 1100, volume: 100 } });
    assert.equal(proposed.status, "proposed", "proposed via the machine");
    const countered = await counterTerms(c, orgId, negotiation.id, { actor: "supplier", message: "Lowest is 900.", terms: { target_price_minor: 900, volume: 100 } });
    assert.equal(countered.status, "proposed", "a counter-offer is a step, not a status — it stays proposed");
    assert.equal(countered.terms.target_price_minor, 900, "the terms moved to the counter-offer");
    assert.equal((await listNegotiationSteps(c, orgId, negotiation.id)).length, 2, "every step is recorded");
    await assert.rejects(acceptNegotiation(c, orgId, negotiation.id, { approvedByMemberId: member.id }), (err) => err.code === "p1_owner_approval_required", "a non-owner cannot accept");
    await assert.rejects(acceptNegotiation(c, orgId, negotiation.id, { approvedByMemberId: owner.id }), (err) => err.code === "p1_negotiation_below_floor", "900 is below the 1000 floor (primary offer cost)");
    await counterTerms(c, orgId, negotiation.id, { actor: "owner", message: "Meet us at 1200.", terms: { target_price_minor: 1200, volume: 100 } });
    const accepted = await acceptNegotiation(c, orgId, negotiation.id, { approvedByMemberId: owner.id });
    assert.equal(accepted.status, "accepted", "accepted by the owner above the floor");
    assert.equal(accepted.approved_by, owner.id, "the approval is recorded");
    const second = await createNegotiation(c, orgId, supplier.id, { variantId: variants.v1.variant.id, channel: "email" });
    await proposeTerms(c, orgId, second.id, { actor: "owner", message: "Opening at 1100.", terms: { target_price_minor: 1100 } });
    const rejected = await rejectNegotiation(c, orgId, second.id, { message: "Supplier walked away." });
    assert.equal(rejected.status, "rejected", "rejected via the machine");
    const third = await createNegotiation(c, orgId, supplier.id, { channel: "manual" });
    const expired = await expireNegotiation(c, orgId, third.id);
    assert.equal(expired.status, "expired", "a draft can expire");
    // With the capability verified, the adapter channel opens.
    await walkCapability(c, orgId, { supplierId: supplier.id, capability: "create_order", to: "verified_sandbox", proof: "test adapter sandbox check" });
    const viaAdapter = await createNegotiation(c, orgId, supplier.id, { variantId: variants.v1.variant.id, channel: "adapter" });
    assert.equal(viaAdapter.channel, "adapter", "adapter channel opens once the capability is verified");
    assert.equal((await listNegotiations(c, orgId, { status: "accepted" })).length, 1, "one accepted negotiation");
    void stores;
  });
});

test("p1 creatives: a winner needs 100 impressions per variant, activation needs owner approval and an ads budget", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores } = await seed(orgId, "p1-creative");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const creative = await createCreative(c, orgId, stores.a.id, { kind: "ad", name: "Summer sale" });
    const a = await addCreativeVariant(c, orgId, creative.id, { name: "A — photo", content: { headline: "Summer sale" } });
    const b = await addCreativeVariant(c, orgId, creative.id, { name: "B — video", content: { headline: "Watch: summer sale" } });
    await recordCreativeResult(c, orgId, a.id, { impressions: 50, clicks: 5, conversions: 2, spendMinor: 500, periodStart: "2026-11-01", periodEnd: "2026-11-07" });
    await recordCreativeResult(c, orgId, b.id, { impressions: 50, clicks: 6, conversions: 3, spendMinor: 500, periodStart: "2026-11-01", periodEnd: "2026-11-07" });
    const tooFew = await pickCreativeWinner(c, orgId, creative.id);
    assert.equal(tooFew.winner, null, "50 impressions each is too few — no winner");
    assert.match(tooFew.reason, /too few samples/);
    await assert.rejects(recordCreativeResult(c, orgId, a.id, { impressions: 10, clicks: 5, conversions: 6, spendMinor: 0, periodStart: "2026-11-01", periodEnd: "2026-11-07" }), (err) => err.code === "p1_creative_bad_result", "conversions cannot exceed clicks");
    await recordCreativeResult(c, orgId, a.id, { impressions: 120, clicks: 12, conversions: 6, spendMinor: 1200, periodStart: "2026-11-01", periodEnd: "2026-11-07" });
    await recordCreativeResult(c, orgId, b.id, { impressions: 150, clicks: 18, conversions: 12, spendMinor: 1500, periodStart: "2026-11-01", periodEnd: "2026-11-07" });
    const picked = await pickCreativeWinner(c, orgId, creative.id);
    assert.equal(picked.winner.id, b.id, "B wins: 12/150 (8%) beats A 6/120 (5%)");
    assert.match(picked.reason, /highest conversion rate/);
    await assert.rejects(activateCreative(c, orgId, creative.id), (err) => err.code === "p1_creative_needs_owner_approval", "a creative spends only after the owner approves it");
    await approveCreative(c, orgId, creative.id);
    await assert.rejects(activateCreative(c, orgId, creative.id), (err) => err.code === "p1_creative_no_ad_budget", "no active ads budget exists yet");
    await c.query("INSERT INTO store_marketing_budgets (org_id, store_id, channel, cap_minor, period, status) VALUES ($1, $2, 'ads', 100000, 'monthly', 'active')", [orgId, stores.a.id]);
    const active = await activateCreative(c, orgId, creative.id);
    assert.equal(active.status, "active", "activated with approval + budget");
    const paused = await pauseCreative(c, orgId, creative.id);
    assert.equal(paused.status, "paused", "paused via the machine");
    const archived = await archiveCreative(c, orgId, creative.id);
    assert.equal(archived.status, "archived", "archived via the machine");
    assert.equal((await listCreatives(c, orgId, stores.a.id, { kind: "ad" })).length, 1, "one ad creative listed");
    const variants = await listCreativeVariants(c, orgId, creative.id);
    assert.equal(variants.length, 2, "two variants with summed results");
    assert.equal(variants.find((v) => v.id === b.id).impressions, 150, "results are summed across periods");
  });
});

test("p1 clv: cohorts by first-order month with real revenue and churn, signals for inactive and declining customers, reports carry no PII", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants } = await seed(orgId, "p1-clv");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const c1 = await seedCustomer(c, orgId, `p1-c1-${randomUUID()}@example.test`);
    const c2 = await seedCustomer(c, orgId, `p1-c2-${randomUUID()}@example.test`);
    const c3 = await seedCustomer(c, orgId, `p1-c3-${randomUUID()}@example.test`);
    const c4 = await seedCustomer(c, orgId, `p1-c4-${randomUUID()}@example.test`);
    await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: c1.id, quantity: 1, price: 2999, at: new Date("2026-06-15T12:00:00Z") });
    await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: c1.id, quantity: 1, price: 2999, at: new Date("2026-06-20T12:00:00Z") });
    await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: c3.id, quantity: 1, price: 2999, at: new Date("2026-07-01T12:00:00Z") });
    await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: c4.id, quantity: 3, price: 2999, at: new Date("2026-09-15T12:00:00Z") });
    await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: c4.id, quantity: 1, price: 2999, at: new Date("2026-10-20T12:00:00Z") });
    await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: c2.id, quantity: 1, price: 2999, at: new Date("2026-11-03T12:00:00Z") });
    const cohorts = await computeCohorts(c, orgId, stores.b.id);
    assert.equal(cohorts.length, 4, "four first-order months");
    const byKey = Object.fromEntries(cohorts.map((r) => [r.cohort_key, r]));
    assert.equal(byKey["2026-06"].customers_count, 1, "C1 is the June cohort");
    assert.equal(byKey["2026-06"].total_revenue_minor, 7696, "C1 spent 2 orders of 3848 (2999 lines + 499 freight + 350 tax)");
    assert.equal(byKey["2026-06"].avg_clv_minor, 7696, "one customer, so the average is the total");
    assert.equal(byKey["2026-06"].churn_rate_bps, 10000, "C1 last ordered in June — churned");
    assert.equal(byKey["2026-07"].total_revenue_minor, 3848, "C3 spent once: 3848 with freight + tax");
    assert.equal(byKey["2026-07"].churn_rate_bps, 10000, "C3 last ordered in July — churned");
    assert.equal(byKey["2026-09"].customers_count, 1, "C4 is the September cohort");
    assert.equal(byKey["2026-09"].total_revenue_minor, 14294, "C4 spent 10446 (3 units) + 3848 (1 unit)");
    assert.equal(byKey["2026-09"].churn_rate_bps, 0, "C4 ordered in October — not churned");
    assert.equal(byKey["2026-11"].churn_rate_bps, 0, "C2 ordered this month");
    assert.equal("email" in byKey["2026-06"], false, "a cohort row carries no buyer PII");
    const signals = await detectChurnSignals(c, orgId, stores.b.id);
    assert.equal(signals.length, 3, "C1 + C3 inactive, C4 declining");
    const byCustomer = Object.fromEntries(signals.map((s) => [s.customer_id, s.signal]));
    assert.equal(byCustomer[c1.id], "inactive_90d", "C1 has not ordered in 90 days");
    assert.equal(byCustomer[c3.id], "inactive_90d", "C3 has not ordered in 90 days");
    assert.equal(byCustomer[c4.id], "declining", "C4's last-30d revenue is under half of the previous 30 days");
    assert.equal(byCustomer[c2.id], undefined, "C2 is recent and steady — no signal");
    const again = await detectChurnSignals(c, orgId, stores.b.id);
    assert.equal(again.length, 0, "re-detection opens nothing twice");
    const actioned = await actionChurnSignal(c, orgId, signals.find((s) => s.customer_id === c1.id).id);
    assert.equal(actioned.status, "actioned", "actioned via the machine");
    const dismissed = await dismissChurnSignal(c, orgId, signals.find((s) => s.customer_id === c3.id).id);
    assert.equal(dismissed.status, "dismissed", "dismissed via the machine");
    assert.equal((await listChurnSignals(c, orgId, stores.b.id, { status: "open" })).length, 1, "one open signal left (C4)");
    assert.equal((await listCohorts(c, orgId, stores.b.id)).length, 4, "four cohorts listed");
  });
});

test("p1 cross-store: scores from real contribution per unit, reallocation only to a better store, owner approves before money moves", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { stores, variants, owner, member } = await seed(orgId, "p1-xstore");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const customer = await seedCustomer(c, orgId, `p1-x-${randomUUID()}@example.test`);
    for (let i = 1; i <= 28; i++) {
      await seedPaidOrder(c, orgId, stores.a, variants.v1.variant, { customerId: customer.id, quantity: 1, price: 1999, at: noonDaysAgo(i) });
    }
    await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: customer.id, quantity: 1, price: 2999, at: new Date("2026-11-03T12:00:00Z") });
    await seedPaidOrder(c, orgId, stores.b, variants.w1.variant, { customerId: customer.id, quantity: 1, price: 2999, at: new Date("2026-10-20T12:00:00Z") });
    const scored = await scoreStores(c, orgId, { windowDays: 30 });
    const byStore = Object.fromEntries(scored.filter((s) => s.store_id).map((s) => [s.store_id, s]));
    assert.equal(byStore[stores.a.id].contribution_per_unit_minor, 999, "store A earns 1999 - 1000 per unit");
    assert.equal(byStore[stores.b.id].contribution_per_unit_minor, 1999, "store B earns 2999 - 1000 per unit");
    assert.equal(byStore[stores.a.id].orders_count, 28, "28 orders in the window for A");
    assert.equal((await listStoreScores(c, orgId, stores.a.id)).length, 1, "one score row listed for A");
    await assert.rejects(proposeAllocation(c, orgId, variants.v1.product.id, { fromStoreId: stores.a.id, toStoreId: stores.a.id, units: 5 }), (err) => err.code === "p1_allocation_same_store");
    await assert.rejects(proposeAllocation(c, orgId, variants.v1.product.id, { fromStoreId: stores.b.id, toStoreId: stores.a.id, units: 5 }), (err) => err.code === "p1_allocation_not_better", "B earns more than A — moving stock the other way loses money");
    const allocation = await proposeAllocation(c, orgId, variants.v1.product.id, { fromStoreId: stores.a.id, toStoreId: stores.b.id, units: 5 });
    assert.equal(allocation.status, "proposed", "a reallocation is a plan, born proposed");
    assert.equal(allocation.expected_contribution_minor, 5000, "(1999 - 999) x 5 units");
    assert.match(allocation.plan.note, /a plan, not an action/);
    await assert.rejects(approveAllocation(c, orgId, allocation.id, { approvedByMemberId: member.id }), (err) => err.code === "p1_owner_approval_required", "a non-owner cannot approve a money move");
    await assert.rejects(executeAllocation(c, orgId, allocation.id), (err) => err.code === "p1_allocation_wrong_status", "a proposed allocation cannot be executed");
    const approved = await approveAllocation(c, orgId, allocation.id, { approvedByMemberId: owner.id });
    assert.equal(approved.status, "approved", "approved by the owner");
    const executed = await executeAllocation(c, orgId, allocation.id);
    assert.equal(executed.status, "executed", "executed via the machine");
    const second = await proposeAllocation(c, orgId, variants.v1.product.id, { fromStoreId: stores.a.id, toStoreId: stores.b.id, units: 2 });
    const rejected = await rejectAllocation(c, orgId, second.id);
    assert.equal(rejected.status, "rejected", "rejected via the machine");
    assert.equal((await listAllocations(c, orgId, { status: "executed" })).length, 1, "one executed allocation");
  });
});
