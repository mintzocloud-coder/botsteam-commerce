import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { setPolicy } from "./ai-manager.mjs";
import { evaluatePromotions, createPromotion, activatePromotion } from "./promotions.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import { recordOutcome, concludeExperiment, transitionExperiment } from "./ai-experiments.mjs";
import {
  computeRecommendations,
  getRecommendations,
  activateRecommendation,
  recordRecommendationEvent,
  getRecommendationStats,
  proposeBundles,
  submitBundleForApproval,
  approveBundle,
  createSubscription,
  pauseSubscription,
  cancelSubscription,
  runSubscriptionCharges,
  createPriceRule,
  freezePriceRule,
  applyPriceRules,
  createD2cExperiment,
} from "./d2c.mjs";

// Real-Postgres tests for the Commerce Models D2C extensions:
// real cross-sell/upsell recommendations (co-occurrence +
// margin, measured), automated bundles (owner approves; the
// bundle_price engine prices them), subscriptions (scheduler +
// PSP billing; never bills after cancellation), inventory-aware
// price rules (logged, freezeable), discount guardrails at
// promotion evaluation (the margin floor, named refusals), and
// D2C experiments through the Experimentation Lab.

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

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

async function seedStore(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, `${slug}-org`, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { brand, store };
  });
}

async function seedProduct(orgId, storeId, brandId, slug, { price = 1999, cost = 1000, minPrice = null } = {}) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [storeId, brandId, `${slug}-widget`, `${slug} Widget`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status, min_price_minor) VALUES ($1, $2, $3, 'USD', 'active', $4) RETURNING id",
      [product.id, `${slug}-SKU`, price, minPrice],
    );
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `Supplier ${slug}`]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, `${slug}-SUP`, `${slug} Supply`]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, $3, 'USD', true)", [variant.id, sp.id, cost]);
    return { product, variant };
  });
}

// A minimal placed order with the given variant ids (one line
// each, quantity 1) — enough for the co-occurrence query.
async function seedOrder(orgId, storeId, slug, variantIds) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [storeId, tokenHash(`${slug}-cart`)],
    );
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
      [cart.id],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor) VALUES ($1, $2, $3, 'placed', 'USD', 0, 0, 0) RETURNING id",
      [storeId, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`],
    );
    for (const variantId of variantIds) {
      const { rows: [variant] } = await c.query("SELECT price_minor FROM product_variants WHERE id = $1", [variantId]);
      const { rows: [quote] } = await c.query(
        "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, 'USD', now() + interval '1 hour') RETURNING id",
        [variantId, variant.price_minor],
      );
      await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, 'USD')", [order.id, variantId, quote.id, variant.price_minor]);
    }
    return order;
  });
}

test("d2c: migration 0052 creates the seven tables with RLS forced + 18 new machine rows (state total 841)", { skip: !hasDb && skipReason }, async () => {
  const tables = ["d2c_recommendations", "d2c_recommendation_events", "d2c_bundles", "d2c_subscriptions", "d2c_subscription_orders", "d2c_price_rules", "d2c_price_changes"];
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [tables],
  );
  assert.equal(rows.length, 7, "all seven tables must exist");
  const byTable = Object.fromEntries(rows.map((r) => [r.table_name, r.cols]));
  assert.equal(byTable.d2c_recommendations, "id,org_id,store_id,source_product_id,recommended_product_id,kind,score,orders_together,orders_with_source,contribution_minor,basis,status,created_at,updated_at");
  assert.equal(byTable.d2c_subscriptions, "id,org_id,store_id,customer_id,variant_id,quantity,interval,discount_bps,status,next_charge_date,last_order_id,created_at,updated_at,curated_box_id");
  for (const table of tables) {
    const { rows: rls } = await ctx.app.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1", [table]);
    assert.equal(rls[0].relrowsecurity, true, `${table} RLS enabled`);
    assert.equal(rls[0].relforcerowsecurity, true, `${table} RLS forced`);
  }
  const { rows: machine } = await ctx.owner.query(
    "SELECT entity, COUNT(*)::int AS n FROM state_transitions WHERE entity LIKE 'd2c_%' GROUP BY entity ORDER BY entity",
  );
  assert.deepEqual(machine.map((r) => [r.entity, r.n]), [["d2c_bundles", 6], ["d2c_price_rules", 3], ["d2c_recommendations", 4], ["d2c_subscriptions", 5]]);
  const { rows: total } = await ctx.owner.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total[0].n, 841, "335 + 18 (0052 D2C extensions) + 29 (0053 multi-vendor) + 3 (0054 strategy engine) + 5 (0055 ux delight) + 30 (0056 p1 growth) + 28 (0057 p2 growth) + 22 (0058 agentic commerce) + 22 (0059 ads hub) + 10 (0060 notifications) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) = 755 + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("d2c: recommendations come from real co-occurrence + margin, and acceptance is measured", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "d2c-rec");
  const a = await seedProduct(orgId, store.id, brand.id, "d2c-rec-a", { price: 1999, cost: 1000 });
  const b = await seedProduct(orgId, store.id, brand.id, "d2c-rec-b", { price: 999, cost: 400 });
  await seedOrder(orgId, store.id, "d2c-rec-1", [a.variant.id, b.variant.id]);
  await seedOrder(orgId, store.id, "d2c-rec-2", [a.variant.id, b.variant.id]);
  await seedOrder(orgId, store.id, "d2c-rec-3", [a.variant.id]);
  const created = await runAsOrg(orgId, async (c) => computeRecommendations(c, orgId, store.id, { minOrdersTogether: 2 }));
  assert.equal(created.length, 2, "A→B and B→A");
  const aToB = created.find((r) => r.source_product_id === a.product.id);
  assert.equal(aToB.orders_together, 2);
  assert.equal(aToB.orders_with_source, 3);
  assert.equal(Number(aToB.score), 0.6667, "the score is stored to 4 decimals");
  assert.equal(Number(aToB.contribution_minor), 599, "B's price 999 minus its cost 400");
  assert.equal(aToB.basis, "orders");
  const bToA = created.find((r) => r.source_product_id === b.product.id);
  assert.equal(Number(bToA.score), 1, "every B order also had A");
  // Draft recommendations do not show.
  const hidden = await runAsOrg(orgId, async (c) => getRecommendations(c, orgId, store.id, a.product.id));
  assert.equal(hidden.length, 0);
  await runAsOrg(orgId, async (c) => activateRecommendation(c, orgId, aToB.id));
  const shown = await runAsOrg(orgId, async (c) => getRecommendations(c, orgId, store.id, a.product.id));
  assert.equal(shown.length, 1);
  assert.equal(shown[0].recommended_name, "d2c-rec-b Widget");
  for (const kind of ["shown", "shown", "shown", "purchased"]) {
    await runAsOrg(orgId, async (c) => recordRecommendationEvent(c, orgId, aToB.id, kind));
  }
  const stats = await runAsOrg(orgId, async (c) => getRecommendationStats(c, orgId, aToB.id));
  assert.equal(stats.shown, 3);
  assert.equal(stats.purchased, 1);
  assert.equal(stats.acceptanceRate, 1 / 3);
});

test("d2c: the guardrail uses the margin floor, not just the cost, and names what it refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "d2c-guard");
  const { variant } = await seedProduct(orgId, store.id, brand.id, "d2c-guard", { price: 1999, cost: 1000 });
  const lines = [{ productId: (await runAsOrg(orgId, async (c) => (await c.query("SELECT product_id FROM product_variants WHERE id = $1", [variant.id])).rows[0].product_id)), variantId: variant.id, quantity: 1, unitPriceMinor: 1999 }];
  const promo = await runAsOrg(orgId, async (c) => {
    const { promotion } = await createPromotion(c, orgId, { storeId: store.id, name: "90% off", kind: "percentage_discount", currency: "USD", rules: [{ scope: "cart", discountBps: 9000 }] });
    await activatePromotion(c, orgId, promotion.id);
    return promotion;
  });
  // No policy: the floor is the cost (1000), so the cap is 999.
  const noPolicy = await runAsOrg(orgId, async (c) => evaluatePromotions(c, { storeId: store.id, currency: "USD", lines, subtotalMinor: 1999 }));
  assert.equal(noPolicy.discountMinor, 999);
  assert.equal(noPolicy.refused.length, 0);
  // With a 1500 bps margin floor: the floor price is 1150, so the
  // cap is 849 — the policy floor beats the cost-only floor.
  await runAsOrg(orgId, async (c) => setPolicy(c, orgId, { authorityMode: "bounded_autonomy", marginFloorBps: 1500 }));
  const withPolicy = await runAsOrg(orgId, async (c) => evaluatePromotions(c, { storeId: store.id, currency: "USD", lines, subtotalMinor: 1999 }));
  assert.equal(withPolicy.discountMinor, 849);
  assert.equal(withPolicy.applied[0].floorClampedMinor, 1799 - 849, "the raw 90% discount was 1799, the floor cut 950");
  // A variant priced at its cost: the floor eats the whole
  // discount, and the promotion is named in `refused`.
  await runAsOrg(orgId, async (c) => c.query("UPDATE product_variants SET price_minor = 1000 WHERE id = $1", [variant.id]));
  const cheapLines = [{ ...lines[0], unitPriceMinor: 1000 }];
  const refused = await runAsOrg(orgId, async (c) => evaluatePromotions(c, { storeId: store.id, currency: "USD", lines: cheapLines, subtotalMinor: 1000 }));
  assert.equal(refused.discountMinor, 0);
  assert.equal(refused.refused.length, 1);
  assert.equal(refused.refused[0].promotionId, promo.id);
  assert.equal(refused.refused[0].reason, "margin_floor");
  assert.equal(refused.refused[0].floorCutMinor, 900, "the raw 90% discount was 900, all of it refused");
  void promo;
});

test("d2c: BOGO created through the engine discounts the free units", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "d2c-bogo");
  const { product, variant } = await seedProduct(orgId, store.id, brand.id, "d2c-bogo", { price: 1000, cost: 400 });
  await runAsOrg(orgId, async (c) => {
    const { promotion } = await createPromotion(c, orgId, { storeId: store.id, name: "Buy 2 get 1", kind: "buy_x_get_y", currency: "USD", rules: [{ scope: "product", targetId: product.id, buyQty: 2, getQty: 1, getDiscountBps: 10000 }] });
    await activatePromotion(c, orgId, promotion.id);
  });
  const result = await runAsOrg(orgId, async (c) => evaluatePromotions(c, { storeId: store.id, currency: "USD", lines: [{ productId: product.id, variantId: variant.id, quantity: 3, unitPriceMinor: 1000 }], subtotalMinor: 3000 }));
  assert.equal(result.discountMinor, 1000, "one of three units is free");
  assert.equal(result.applied[0].kind, "buy_x_get_y");
});

test("d2c: automated bundles are proposed from co-occurrence and approved into a bundle_price promotion; a below-floor member refuses", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "d2c-bundle");
  const a = await seedProduct(orgId, store.id, brand.id, "d2c-bundle-a", { price: 1999, cost: 1000 });
  const b = await seedProduct(orgId, store.id, brand.id, "d2c-bundle-b", { price: 999, cost: 400 });
  await seedOrder(orgId, store.id, "d2c-bundle-1", [a.variant.id, b.variant.id]);
  await seedOrder(orgId, store.id, "d2c-bundle-2", [a.variant.id, b.variant.id]);
  const proposed = await runAsOrg(orgId, async (c) => proposeBundles(c, orgId, store.id, { minOrdersTogether: 2 }));
  assert.equal(proposed.length, 1);
  assert.equal(proposed[0].status, "draft");
  assert.equal(Number(proposed[0].set_price_minor), 2698, "90% of 1999 + 999 = 2998");
  await runAsOrg(orgId, async (c) => submitBundleForApproval(c, orgId, proposed[0].id));
  const approved = await runAsOrg(orgId, async (c) => approveBundle(c, orgId, proposed[0].id));
  assert.equal(approved.status, "approved");
  assert.ok(approved.promotion_id, "approval created the bundle_price promotion");
  const { rows: [promo] } = await runAsOrg(orgId, async (c) => c.query("SELECT kind, status FROM promotions WHERE id = $1", [approved.promotion_id]));
  assert.equal(promo.kind, "bundle_price");
  assert.equal(promo.status, "active");
  // A member below its floor refuses the whole bundle.
  const orgId2 = randomUUID();
  const { store: store2, brand: brand2 } = await seedStore(orgId2, "d2c-bundle-floor");
  const c1 = await seedProduct(orgId2, store2.id, brand2.id, "d2c-bundle-floor-a", { price: 1999, cost: 1000 });
  const c2 = await seedProduct(orgId2, store2.id, brand2.id, "d2c-bundle-floor-b", { price: 1999, cost: 1000, minPrice: 1900 });
  await seedOrder(orgId2, store2.id, "d2c-bundle-floor-1", [c1.variant.id, c2.variant.id]);
  await seedOrder(orgId2, store2.id, "d2c-bundle-floor-2", [c1.variant.id, c2.variant.id]);
  await assert.rejects(
    runAsOrg(orgId2, async (c) => proposeBundles(c, orgId2, store2.id, { minOrdersTogether: 2 })),
    (err) => err.code === "d2c_bundle_below_floor",
    "the second member's allocated price (1799) is below its minimum (1900)",
  );
});

test("d2c: subscriptions charge on schedule through the test PSP and never bill after cancellation", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "d2c-sub");
  const { variant } = await seedProduct(orgId, store.id, brand.id, "d2c-sub", { price: 1999, cost: 1000 });
  const customer = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgId, "sub@d2c-sub.example.test", "Subscriber"]);
    return row;
  });
  const provider = createTestProvider({ webhookSecret: "d2c-sub-secret" });
  const sub = await runAsOrg(orgId, async (c) => createSubscription(c, orgId, store.id, customer.id, variant.id, { interval: "monthly", discountBps: 1000 }));
  assert.equal(sub.status, "active");
  // Not due yet: nothing charges.
  const early = await runAsOrg(orgId, async (c) => runSubscriptionCharges(c, orgId, { provider }));
  assert.equal(early.length, 0);
  // Make it due today.
  await runAsOrg(orgId, async (c) => c.query("UPDATE d2c_subscriptions SET next_charge_date = CURRENT_DATE WHERE id = $1", [sub.id]));
  const charged = await runAsOrg(orgId, async (c) => runSubscriptionCharges(c, orgId, { provider }));
  assert.equal(charged.length, 1);
  assert.equal(charged[0].status, "charged");
  assert.equal(Number(charged[0].chargedMinor), 1799, "1999 with a 10% discount");
  const { rows: [order] } = await runAsOrg(orgId, async (c) => c.query("SELECT status, total_minor, customer_id FROM merchant_orders WHERE id = $1", [charged[0].orderId]));
  assert.equal(order.status, "paid");
  assert.equal(order.total_minor, 1799);
  assert.equal(order.customer_id, customer.id);
  // The next charge moved a month ahead, so a second run today
  // charges nothing.
  const again = await runAsOrg(orgId, async (c) => runSubscriptionCharges(c, orgId, { provider }));
  assert.equal(again.length, 0);
  // Cancel, then make it due again: still nothing.
  await runAsOrg(orgId, async (c) => cancelSubscription(c, orgId, sub.id));
  await runAsOrg(orgId, async (c) => c.query("UPDATE d2c_subscriptions SET next_charge_date = CURRENT_DATE WHERE id = $1", [sub.id]));
  const afterCancel = await runAsOrg(orgId, async (c) => runSubscriptionCharges(c, orgId, { provider }));
  assert.equal(afterCancel.length, 0, "a cancelled subscription never bills");
  // A subscription whose discount would breach the floor is
  // refused at creation.
  await assert.rejects(
    runAsOrg(orgId, async (c) => createSubscription(c, orgId, store.id, customer.id, variant.id, { interval: "monthly", discountBps: 9000 })),
    (err) => err.code === "d2c_subscription_below_floor",
    "10% of 1999 is 199, below the cost floor of 1000",
  );
  void pauseSubscription;
});

test("d2c: inventory-aware pricing clears overstock inside the floor and restores low stock, and a frozen rule changes nothing", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "d2c-price");
  const { variant } = await seedProduct(orgId, store.id, brand.id, "d2c-price", { price: 1999, cost: 1000 });
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, available_quantity) VALUES ($1, $2, 'default', 100)", [orgId, variant.id]);
  });
  const overstock = await runAsOrg(orgId, async (c) => createPriceRule(c, orgId, store.id, variant.id, { kind: "overstock", thresholdQuantity: 50, discountBps: 2000 }));
  const lowStock = await runAsOrg(orgId, async (c) => createPriceRule(c, orgId, store.id, variant.id, { kind: "low_stock", thresholdQuantity: 5 }));
  const changes = await runAsOrg(orgId, async (c) => applyPriceRules(c, orgId, store.id));
  assert.equal(changes.length, 1, "only the overstock rule fires at 100 units");
  assert.equal(Number(changes[0].old_price_minor), 1999);
  assert.equal(Number(changes[0].new_price_minor), 1599, "20% clearance");
  const { rows: [afterClearance] } = await runAsOrg(orgId, async (c) => c.query("SELECT price_minor FROM product_variants WHERE id = $1", [variant.id]));
  assert.equal(afterClearance.price_minor, 1599);
  // Stock falls to 3: the low-stock rule restores the base price.
  await runAsOrg(orgId, async (c) => c.query("UPDATE inventory_records SET available_quantity = 3 WHERE variant_id = $1", [variant.id]));
  const restored = await runAsOrg(orgId, async (c) => applyPriceRules(c, orgId, store.id));
  assert.equal(restored.length, 1);
  assert.equal(Number(restored[0].new_price_minor), 1999);
  assert.match(restored[0].reason, /low stock/);
  // Freeze the overstock rule, restock to 100: nothing changes.
  await runAsOrg(orgId, async (c) => freezePriceRule(c, orgId, overstock.id));
  await runAsOrg(orgId, async (c) => c.query("UPDATE inventory_records SET available_quantity = 100 WHERE variant_id = $1", [variant.id]));
  const frozen = await runAsOrg(orgId, async (c) => applyPriceRules(c, orgId, store.id));
  assert.equal(frozen.length, 0, "a frozen rule changes nothing");
  void lowStock;
});

test("d2c: D2C experiments run through the Experimentation Lab and conclude only on enough samples", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "d2c-exp");
  const exp = await runAsOrg(orgId, async (c) => createD2cExperiment(c, orgId, { storeId: store.id, name: "PDP price test", hypothesis: "A lower price converts better", kind: "price", variantA: { priceMinor: 1999 }, variantB: { priceMinor: 1799 } }));
  assert.equal(exp.status, "draft");
  await runAsOrg(orgId, async (c) => transitionExperiment(c, orgId, exp.id, "running"));
  await runAsOrg(orgId, async (c) => recordOutcome(c, orgId, exp.id, { variant: "a", visitors: 120, conversions: 12, revenueMinor: 23988 }));
  await runAsOrg(orgId, async (c) => recordOutcome(c, orgId, exp.id, { variant: "b", visitors: 120, conversions: 24, revenueMinor: 43176 }));
  const concluded = await runAsOrg(orgId, async (c) => concludeExperiment(c, orgId, exp.id));
  assert.equal(concluded.result.winner, "b", "B converted twice as well on 120 samples per variant");
});
