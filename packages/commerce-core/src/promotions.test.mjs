import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  evaluatePromotions,
  recordPromotionUsages,
  getProductDiscount,
  listDiscountedProducts,
} from "./promotions.mjs";

// Real-Postgres tests for the P4 promotions engine (Master Spec §11).
// SKIP loudly when no database is configured.
// Test files run serially (root test script: --test-concurrency=1) because
// every file resets the same disposable database.

let ctx;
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

async function insertStore(client, orgId, slug, currency = "USD") {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const brandId = randomUUID();
  await client.query("INSERT INTO brands (id, org_id, slug, name) VALUES ($1, $2, $3, $4)", [brandId, orgId, `${slug}-brand`, `${slug} Brand`]);
  const storeId = randomUUID();
  await client.query(
    "INSERT INTO stores (id, org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    [storeId, orgId, brandId, `${slug}-store`, `${slug} Store`, currency, "US"],
  );
  return { brandId, storeId };
}

async function insertVariant(client, storeId, brandId, slug, priceMinor, currency = "USD") {
  const productId = randomUUID();
  await client.query("INSERT INTO products (id, store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, $5, 'active')", [
    productId, storeId, brandId, slug, slug,
  ]);
  const variantId = randomUUID();
  await client.query("INSERT INTO product_variants (id, product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, $4, $5, 'active')", [
    variantId, productId, `${slug}-SKU`, priceMinor, currency,
  ]);
  return { productId, variantId };
}

// Seed a store with two products: A at 1999, B at 2999. Lines are the
// engine's input shape (product + variant + qty + unit price).
async function seedStore(client, orgId, slug) {
  const { brandId, storeId } = await insertStore(client, orgId, slug);
  const a = await insertVariant(client, storeId, brandId, `${slug}-a`, 1999);
  const b = await insertVariant(client, storeId, brandId, `${slug}-b`, 2999);
  return { brandId, storeId, a, b };
}

async function seedPromotion(client, orgId, storeId, promo, rules) {
  const { rows: [row] } = await client.query(
    `INSERT INTO promotions (org_id, store_id, code, name, kind, status, starts_at, ends_at,
       priority, stackable, max_uses, max_uses_per_customer, min_subtotal_minor, currency)
     VALUES ($1, $2, $3, $4, $5, 'draft', $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
    [
      orgId, storeId, promo.code ?? null, promo.name, promo.kind,
      promo.startsAt ?? null, promo.endsAt ?? null, promo.priority ?? 0,
      promo.stackable ?? false, promo.maxUses ?? null,
      promo.maxUsesPerCustomer ?? null, promo.minSubtotalMinor ?? null, "USD",
    ],
  );
  // The machine is enforced in the DB: born 'draft', then activated.
  await client.query("UPDATE promotions SET status = 'active' WHERE id = $1", [row.id]);
  for (const rule of rules) {
    await client.query(
      `INSERT INTO promotion_rules (promotion_id, scope, target_id, discount_bps, discount_minor,
         buy_qty, get_qty, get_discount_bps, bundle_price_minor)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        row.id, rule.scope, rule.targetId ?? null, rule.discountBps ?? null,
        rule.discountMinor ?? null, rule.buyQty ?? null, rule.getQty ?? null,
        rule.getDiscountBps ?? null, rule.bundlePriceMinor ?? null,
      ],
    );
  }
  return row.id;
}

function linesFor(a, b, qtyA = 2, qtyB = 1) {
  return [
    { productId: a.productId, variantId: a.variantId, quantity: qtyA, unitPriceMinor: 1999 },
    { productId: b.productId, variantId: b.variantId, quantity: qtyB, unitPriceMinor: 2999 },
  ];
}
const subtotalOf = (lines) => lines.reduce((s, l) => s + l.quantity * l.unitPriceMinor, 0);

test("p4: percentage discount on one product (25% of 2x1999 = 999)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, a, b } = await asOrg(ctx.app, orgId, (c) => seedStore(c, orgId, "promo-pct"));
  const lines = linesFor(a, b);
  const promoId = await asOrg(ctx.app, orgId, (c) =>
    seedPromotion(c, orgId, storeId, { name: "25% off A", kind: "percentage_discount" }, [
      { scope: "product", targetId: a.productId, discountBps: 2500 },
    ]),
  );
  const result = await asOrg(ctx.app, orgId, (c) =>
    evaluatePromotions(c, { storeId, currency: "USD", lines, subtotalMinor: subtotalOf(lines) }),
  );
  assert.equal(result.discountMinor, 999, "floor(3998 * 25%) = 999");
  assert.equal(result.applied.length, 1);
  assert.equal(result.applied[0].promotionId, promoId);
  assert.equal(result.couponError, null);
});

test("p4: coupon code — lowercase input matches, wrong code reports, automatic still applies", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, a, b } = await asOrg(ctx.app, orgId, (c) => seedStore(c, orgId, "promo-coupon"));
  const lines = linesFor(a, b);
  await asOrg(ctx.app, orgId, (c) =>
    seedPromotion(c, orgId, storeId, { code: "SAVE10", name: "Save 10%", kind: "percentage_discount" }, [
      { scope: "cart", discountBps: 1000 },
    ]),
  );
  const hit = await asOrg(ctx.app, orgId, (c) =>
    evaluatePromotions(c, { storeId, currency: "USD", lines, subtotalMinor: subtotalOf(lines), couponCode: "save10" }),
  );
  assert.equal(hit.discountMinor, 698, "per-line floors: 399 (A) + 299 (B) = 698");
  assert.equal(hit.couponError, null);
  const miss = await asOrg(ctx.app, orgId, (c) =>
    evaluatePromotions(c, { storeId, currency: "USD", lines, subtotalMinor: subtotalOf(lines), couponCode: "NOPE" }),
  );
  assert.equal(miss.discountMinor, 0);
  assert.equal(miss.couponError, "coupon_not_found");
});

test("p4: threshold discount — below the minimum it does not apply, at it it does", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, a, b } = await asOrg(ctx.app, orgId, (c) => seedStore(c, orgId, "promo-threshold"));
  await asOrg(ctx.app, orgId, (c) =>
    seedPromotion(c, orgId, storeId, { name: "10% over 5000", kind: "threshold_discount", minSubtotalMinor: 5000 }, [
      { scope: "cart", discountBps: 1000 },
    ]),
  );
  const lines = linesFor(a, b); // 2x1999 + 1x2999 = 6997
  const above = await asOrg(ctx.app, orgId, (c) =>
    evaluatePromotions(c, { storeId, currency: "USD", lines, subtotalMinor: subtotalOf(lines) }),
  );
  assert.equal(above.discountMinor, 699, "10% of 6997");
  const small = [{ productId: a.productId, variantId: a.variantId, quantity: 1, unitPriceMinor: 1999 }];
  const below = await asOrg(ctx.app, orgId, (c) =>
    evaluatePromotions(c, { storeId, currency: "USD", lines: small, subtotalMinor: 1999 }),
  );
  assert.equal(below.discountMinor, 0, "1999 is below the 5000 threshold");
  assert.equal(below.applied.length, 0);
});

test("p4: buy 2 get 1 free — 3 units of A discount one unit, 2 units discount nothing", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, a, b } = await asOrg(ctx.app, orgId, (c) => seedStore(c, orgId, "promo-bogo"));
  await asOrg(ctx.app, orgId, (c) =>
    seedPromotion(c, orgId, storeId, { name: "Buy 2 get 1", kind: "buy_x_get_y" }, [
      { scope: "product", targetId: a.productId, buyQty: 2, getQty: 1 },
    ]),
  );
  const three = linesFor(a, b, 3, 0).filter((l) => l.quantity > 0);
  const hit = await asOrg(ctx.app, orgId, (c) =>
    evaluatePromotions(c, { storeId, currency: "USD", lines: three, subtotalMinor: subtotalOf(three) }),
  );
  assert.equal(hit.discountMinor, 1999, "one free unit of A");
  const two = linesFor(a, b, 2, 0).filter((l) => l.quantity > 0);
  const miss = await asOrg(ctx.app, orgId, (c) =>
    evaluatePromotions(c, { storeId, currency: "USD", lines: two, subtotalMinor: subtotalOf(two) }),
  );
  assert.equal(miss.discountMinor, 0, "2 units is not a full 2+1 set");
});

test("p4: bundle price — A + B for 3999 instead of 4998", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, a, b } = await asOrg(ctx.app, orgId, (c) => seedStore(c, orgId, "promo-bundle"));
  await asOrg(ctx.app, orgId, (c) =>
    seedPromotion(c, orgId, storeId, { name: "A+B bundle", kind: "bundle_price" }, [
      { scope: "product", targetId: a.productId, bundlePriceMinor: 3999 },
      { scope: "product", targetId: b.productId, bundlePriceMinor: 3999 },
    ]),
  );
  const lines = linesFor(a, b, 1, 1);
  const result = await asOrg(ctx.app, orgId, (c) =>
    evaluatePromotions(c, { storeId, currency: "USD", lines, subtotalMinor: subtotalOf(lines) }),
  );
  assert.equal(result.discountMinor, 999, "4998 - 3999 = 999 for one complete set");
  const incomplete = linesFor(a, b, 1, 0).filter((l) => l.quantity > 0);
  const miss = await asOrg(ctx.app, orgId, (c) =>
    evaluatePromotions(c, { storeId, currency: "USD", lines: incomplete, subtotalMinor: subtotalOf(incomplete) }),
  );
  assert.equal(miss.discountMinor, 0, "a bundle needs every member present");
});

test("p4: margin floor — a 90% discount never sells below the supplier cost", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, a, b } = await asOrg(ctx.app, orgId, (c) => seedStore(c, orgId, "promo-floor"));
  // Supplier cost for A is 1800; the floor is (1999 - 1800) * 2 = 398.
  await asOrg(ctx.app, orgId, (c) => c.query(
    `INSERT INTO suppliers (id, org_id, name, adapter) VALUES ($1, $2, 'Costly', 'custom_url') RETURNING id`,
    [randomUUID(), orgId],
  ).then(async ({ rows: [supplier] }) => {
    const { rows: [sp] } = await c.query(
      "INSERT INTO supplier_products (id, supplier_id, supplier_sku, title) VALUES ($1, $2, 'SP-A', 'A') RETURNING id",
      [randomUUID(), supplier.id],
    );
    await c.query(
      "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency) VALUES ($1, $2, 1800, 'USD')",
      [a.variantId, sp.id],
    );
  }));
  await asOrg(ctx.app, orgId, (c) =>
    seedPromotion(c, orgId, storeId, { name: "90% off A", kind: "percentage_discount" }, [
      { scope: "product", targetId: a.productId, discountBps: 9000 },
    ]),
  );
  const lines = linesFor(a, b, 2, 0).filter((l) => l.quantity > 0);
  const result = await asOrg(ctx.app, orgId, (c) =>
    evaluatePromotions(c, { storeId, currency: "USD", lines, subtotalMinor: subtotalOf(lines) }),
  );
  assert.equal(result.discountMinor, 398, "90% of 3998 is 3598, but the cost floor caps it at 398");
});

test("p4: stacking — best non-stackable wins, stackable adds on top", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, a, b } = await asOrg(ctx.app, orgId, (c) => seedStore(c, orgId, "promo-stack"));
  const lines = linesFor(a, b);
  await asOrg(ctx.app, orgId, (c) => seedPromotion(c, orgId, storeId, { name: "25% off", kind: "percentage_discount" }, [
    { scope: "cart", discountBps: 2500 },
  ]));
  await asOrg(ctx.app, orgId, (c) => seedPromotion(c, orgId, storeId, { name: "10% off", kind: "percentage_discount" }, [
    { scope: "cart", discountBps: 1000 },
  ]));
  const both = await asOrg(ctx.app, orgId, (c) =>
    evaluatePromotions(c, { storeId, currency: "USD", lines, subtotalMinor: subtotalOf(lines) }),
  );
  assert.equal(both.discountMinor, 1748, "only the best non-stackable applies: per-line 999 (A) + 749 (B)");
  assert.equal(both.applied.length, 1);
  // Now make the 10% one stackable: 25% + 10% (each on the original total).
  await asOrg(ctx.app, orgId, (c) => c.query(
    "UPDATE promotions SET stackable = true WHERE name = '10% off'",
  ));
  const stacked = await asOrg(ctx.app, orgId, (c) =>
    evaluatePromotions(c, { storeId, currency: "USD", lines, subtotalMinor: subtotalOf(lines) }),
  );
  assert.equal(stacked.discountMinor, 1748 + 698, "25% + 10%, both on the original lines");
  assert.equal(stacked.applied.length, 2);
});

test("p4: caps — max_uses and max_uses_per_customer are enforced, usages recorded", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, a, b } = await asOrg(ctx.app, orgId, (c) => seedStore(c, orgId, "promo-caps"));
  const lines = linesFor(a, b);
  const promoId = await asOrg(ctx.app, orgId, (c) =>
    seedPromotion(c, orgId, storeId, { name: "One use", kind: "percentage_discount", maxUses: 1, maxUsesPerCustomer: 1 }, [
      { scope: "cart", discountBps: 1000 },
    ]),
  );
  const customerId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => c.query(
    "INSERT INTO customers (id, org_id, email) VALUES ($1, $2, 'buyer@example.test')",
    [customerId, orgId],
  ));
  const before = await asOrg(ctx.app, orgId, (c) =>
    evaluatePromotions(c, { storeId, currency: "USD", lines, subtotalMinor: subtotalOf(lines), customerId }),
  );
  assert.equal(before.discountMinor, 698, "per-line floors: 399 + 299");
  // order_id is nullable: the cap counts the usage row itself, and
  // the real order id arrives from placeOrder (covered where the
  // pricing wiring is tested). A random UUID would violate the FK.
  await asOrg(ctx.app, orgId, (c) =>
    recordPromotionUsages(c, { promotionIds: [promoId], orderId: null, customerId }),
  );
  const after = await asOrg(ctx.app, orgId, (c) =>
    evaluatePromotions(c, { storeId, currency: "USD", lines, subtotalMinor: subtotalOf(lines), customerId }),
  );
  assert.equal(after.discountMinor, 0, "the single use is spent — the promotion no longer applies");
  assert.equal(after.applied.length, 0);
});

test("p4: collection scope — a promotion on a collection discounts its members only", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, a, b } = await asOrg(ctx.app, orgId, (c) => seedStore(c, orgId, "promo-coll"));
  const collectionId = await asOrg(ctx.app, orgId, (c) => c.query(
    "INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, 'collection', 'sale', 'Sale', 'published') RETURNING id",
    [orgId, storeId],
  ).then(({ rows: [r] }) => r.id));
  await asOrg(ctx.app, orgId, (c) => c.query(
    "INSERT INTO collection_products (collection_id, product_id, position) VALUES ($1, $2, 0)",
    [collectionId, a.productId],
  ));
  await asOrg(ctx.app, orgId, (c) =>
    seedPromotion(c, orgId, storeId, { name: "Collection 50%", kind: "percentage_discount" }, [
      { scope: "collection", targetId: collectionId, discountBps: 5000 },
    ]),
  );
  const lines = linesFor(a, b);
  const result = await asOrg(ctx.app, orgId, (c) =>
    evaluatePromotions(c, { storeId, currency: "USD", lines, subtotalMinor: subtotalOf(lines) }),
  );
  assert.equal(result.discountMinor, 1999, "50% of A's 3998 only — B is not in the collection");
});

test("p4: getProductDiscount + listDiscountedProducts — only really discounted products appear", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, a, b } = await asOrg(ctx.app, orgId, (c) => seedStore(c, orgId, "promo-deals"));
  await asOrg(ctx.app, orgId, (c) =>
    seedPromotion(c, orgId, storeId, { name: "25% off A", kind: "percentage_discount" }, [
      { scope: "product", targetId: a.productId, discountBps: 2500 },
    ]),
  );
  const discountA = await asOrg(ctx.app, orgId, (c) => getProductDiscount(c, { storeId, productId: a.productId }));
  assert.equal(discountA.discountMinor, 499, "floor(1999 * 25%) = 499");
  const discountB = await asOrg(ctx.app, orgId, (c) => getProductDiscount(c, { storeId, productId: b.productId }));
  assert.equal(discountB, null, "B has no promotion");
  const listed = await asOrg(ctx.app, orgId, (c) => listDiscountedProducts(c, { storeId, page: 1, perPage: 12 }));
  assert.equal(listed.total, 1);
  assert.equal(listed.items[0].id, a.productId);
  assert.equal(listed.items[0].discount_minor, 499);
  assert.equal(listed.items[0].discounted_price_minor, 1500);
});

test("p4: promotions run on the table-driven machine (841 transitions total)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId } = await asOrg(ctx.app, orgId, (c) => seedStore(c, orgId, "promo-machine"));
  const promoId = await asOrg(ctx.app, orgId, (c) =>
    seedPromotion(c, orgId, storeId, { name: "Machine", kind: "percentage_discount" }, [
      { scope: "cart", discountBps: 1000 },
    ]),
  );
  // seedPromotion inserts 'draft' and walks to 'active' — now walk
  // it through the rest of the machine and prove an illegal move
  // is refused by the database trigger, not just by the API.
  await asOrg(ctx.app, orgId, (c) => c.query("UPDATE promotions SET status = 'paused' WHERE id = $1", [promoId]));
  await asOrg(ctx.app, orgId, (c) => c.query("UPDATE promotions SET status = 'active' WHERE id = $1", [promoId]));
  await asOrg(ctx.app, orgId, (c) => c.query("UPDATE promotions SET status = 'archived' WHERE id = $1", [promoId]));
  const illegal = await asOrg(ctx.app, orgId, (c) => c.query(
    "UPDATE promotions SET status = 'active' WHERE id = $1",
    [promoId],
  ).then(() => null, (e) => e));
  assert.ok(illegal, "archived -> active must be refused by the machine");
  const { rows: total } = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total[0].n, 841, "100 + 6 (0023 promotions) + 5 (0024 posts) + 4 (0025 reviews) + 6 (0026 ai_jobs) + 5 (0026 ai_contents) + 2 (0027 invoices) + 5 (0028 size_charts) + 5 (0030 translations) + 5 (0031 competitor_reports) + 5 (0032 voice_assets) + 5 (0033 ad_recommendations) + 4 (0034 chargebacks) + 3 (0035 settlement_batches) + 11 (0036 supplier_capabilities) + 32 (0038 ai manager: 4 agents + 9 opportunities + 7 plans + 6 executions + 3 approvals + 4 alerts) + 5 (0040 ai_experiments) + 6 (0041 ai_workflows) + 7 (0042 ai_launch_flows) + 5 (0043 ai_simulations) + 16 (0044 excel import: 12 import_jobs + 4 import_job_rows) + 10 (0045 self-evaluation: 3 ai_predictions + 7 ai_rule_weights) + 18 (0046 qa: 13 ai_incidents + 5 ai_recoveries) + 5 (0047 truth: 5 ai_reconciliation_runs) = 353 + 8 (0049 multi-store part 2: 4 store_psp_configs + 4 store_policies) + 4 (0050 multi-store part 3: 4 store_marketing_budgets) + 29 (0051 B2B core: 5 companies + 4 price lists + 7 RFQs + 6 quotations + 7 POs) + 18 (0052 D2C extensions: 4 recommendations + 6 bundles + 5 subscriptions + 3 price rules) + 29 (0053 multi-vendor: 5 vendors + 5 vendor offers + 2 vendor commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders) + 3 (0054 strategy engine: 3 strategy_evaluations) + 5 (0055 ux delight: 5 ux_product_videos) + 30 (0056 p1 growth: 30 machine rows across 7 p1 entities) + 28 (0057 p2 growth: 6 brand_checks + 6 supplier_quality + 5 profit_allocations + 4 lab_scenarios + 7 tenants) + 22 (0058 agentic commerce: 7 agent_sessions + 6 checkout_sessions + 4 delegated_tokens + 5 order_webhooks) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});
