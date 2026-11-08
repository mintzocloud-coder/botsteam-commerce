// Real-Postgres tests for the Wave 0065 market-expansion ranking
// (bi-market-expansion.mjs): rankMarkets reuses
// evaluateProductMarket once per candidate country and ranks by
// its score; the checklist reflects real rows (a country without
// a tax/shipping rule shows unchecked, not claimed).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_b65d node --test packages/commerce-core/src/bi-market-expansion.test.mjs
//
// Test files run serially; each scenario seeds its own org so
// scenarios cannot leak into each other.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  MARKET_POLICY_KINDS,
  rankMarkets,
  recomputeMarketRankings,
  listMarketRankings,
} from "./bi-market-expansion.mjs";
import { evaluateProductMarket } from "./strategy.mjs";
import { walkCapability } from "./supplier-capabilities.mjs";
import { configureStorePsp, activateStorePsp } from "./multi-store.mjs";

let ctx;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

const DAY = "2026-11-07";

// Price 1999, primary cost 1000. Landed costs (CAC unknown -> 0,
// PSP fee unknown -> 0):
//   CA: cost 1000 + no freight + tax 0   = 1000 -> contribution 999
//   GB: cost 1000 + freight 100 + tax 0  = 1100 -> contribution 899
//   US: cost 1000 + freight 499 + tax 10% of (1999+499)=250 -> 1749 -> contribution 250
// Ranking must be CA > GB > US.
async function seedBase(slug) {
  const orgId = randomUUID();
  let ids;
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query(
      "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
      [orgId, `${slug}-brand`, `${slug} Brand`],
    );
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, `${slug}-product`, `${slug} Product`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-SKU`],
    );
    const { rows: [supplier] } = await c.query(
      "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id",
      [orgId, `${slug} Supplier`],
    );
    const { rows: [sp] } = await c.query(
      "INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id",
      [supplier.id, `${slug}-SUP`, `${slug} Supply`],
    );
    await c.query(
      "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1000, 'USD', true)",
      [variant.id, sp.id],
    );
    // US: shipping + tax. GB: shipping + tax. CA: tax only (no shipping rule).
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'GB', 100, 'USD')", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'GB', 'GB VAT', 0, false)", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'CA', 'CA Tax', 0, false)", [orgId, store.id]);
    // All four policies published.
    for (const kind of MARKET_POLICY_KINDS) {
      await c.query(
        "INSERT INTO store_policies (org_id, store_id, kind, body, status) VALUES ($1, $2, $3, 'Published policy text.', 'published')",
        [orgId, store.id, kind],
      );
    }
    const { rows: [existingSupplier] } = await c.query(
      "SELECT id FROM suppliers WHERE org_id = $1 LIMIT 1",
      [orgId],
    );
    ids = { orgId, storeId: store.id, productId: product.id, variantId: variant.id, supplierId: existingSupplier.id };
  });
  return ids;
}

async function seedReadiness(ids) {
  // Active test PSP config + a supplier with verified create_order
  // and an unrestricted scope (covers every country).
  await runAsOrg(ids.orgId, async (c) => {
    const config = await configureStorePsp(c, ids.orgId, ids.storeId, { provider: "test", mode: "test", vaultRef: "vault://test/psp" });
    await activateStorePsp(c, ids.orgId, config.id);
    await walkCapability(c, ids.orgId, { supplierId: ids.supplierId, capability: "create_order", to: "unverified" });
    await walkCapability(c, ids.orgId, {
      supplierId: ids.supplierId, capability: "create_order", to: "verified_sandbox",
      scope: { countries: [], currencies: [] }, actorRef: "test",
    });
  });
}

test("market: rankMarkets ranks by the scorer's order (CA > GB > US)", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("mkt-rank");
  await seedReadiness(ids);
  // The scorer's own order, independently: call evaluateProductMarket
  // once per candidate country and compare with the ranking.
  const scorerScores = {};
  for (const country of ["CA", "GB", "US"]) {
    const { recommended, scores } = await runAsOrg(ids.orgId, async (c) =>
      evaluateProductMarket(c, ids.orgId, { storeId: ids.storeId, productId: ids.productId, country }));
    assert.equal(recommended, "d2c", `${country} recommends D2C`);
    scorerScores[country] = scores.find((s) => s.model === "d2c").expectedContributionMinor;
  }
  assert.equal(scorerScores.CA, 999);
  assert.equal(scorerScores.GB, 899);
  assert.equal(scorerScores.US, 250);

  const result = await runAsOrg(ids.orgId, async (c) =>
    rankMarkets(c, ids.orgId, { storeId: ids.storeId, productId: ids.productId, date: DAY }));
  assert.deepEqual(result.candidates, ["CA", "GB", "US"], "candidates come from store country + shipping/tax rule countries only");
  assert.equal(result.rankings.length, 3);
  assert.deepEqual(result.rankings.map((r) => r.country), ["CA", "GB", "US"], "ranking order matches the scorer's order");
  assert.deepEqual(result.rankings.map((r) => r.rank), [1, 2, 3]);
  assert.deepEqual(result.rankings.map((r) => r.score), [999, 899, 250], "ranking scores ARE the scorer's contributions");
  assert.equal(result.skipped.length, 0);
  for (const ranking of result.rankings) {
    assert.equal(ranking.readiness.recommendedModel, "d2c");
    assert.equal(ranking.readiness.checksPassed, ranking.country === "CA" ? 4 : 5, "CA is missing its shipping rule");
  }
  const ca = result.rankings[0];
  assert.equal(ca.readiness.ready, false, "CA is not ready — no shipping rule");
  assert.equal(ca.checklist.shipping.pass, false);
  assert.equal(ca.checklist.tax.pass, true, "CA has a tax rule");
  assert.equal(ca.checklist.payment.pass, true, "active PSP config exists");
  assert.equal(ca.checklist.policy.pass, true, "all four policies published");
  assert.equal(ca.checklist.supplier.pass, true, "verified supplier with unrestricted scope ships there");
  const us = result.rankings[2];
  assert.equal(us.readiness.ready, true, "US passes all five checks");
  assert.equal(us.checklist.shipping.pass, true);
  // Stored rows round-trip.
  const stored = await runAsOrg(ids.orgId, async (c) =>
    listMarketRankings(c, ids.orgId, { productId: ids.productId, rankingDate: DAY }));
  assert.equal(stored.length, 3);
  assert.equal(stored[0].country, "CA");
  // Idempotent: a second run rewrites the same three rows.
  const again = await runAsOrg(ids.orgId, async (c) =>
    rankMarkets(c, ids.orgId, { storeId: ids.storeId, productId: ids.productId, date: DAY }));
  assert.equal(again.rankings.length, 3);
  const storedAgain = await runAsOrg(ids.orgId, async (c) =>
    listMarketRankings(c, ids.orgId, { productId: ids.productId, rankingDate: DAY }));
  assert.equal(storedAgain.length, 3);
});

test("market: checklist reflects real rows — missing tax rule, no PSP, unpublished policy", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("mkt-checks");
  // Deliberately do NOT seed readiness: no PSP config, no verified
  // supplier. Unpublish the returns policy.
  await runAsOrg(ids.orgId, async (c) => {
    await c.query("UPDATE store_policies SET status = 'draft' WHERE store_id = $1 AND kind = 'returns'", [ids.storeId]);
  });
  const result = await runAsOrg(ids.orgId, async (c) =>
    rankMarkets(c, ids.orgId, { storeId: ids.storeId, productId: ids.productId, date: DAY }));
  assert.equal(result.rankings.length, 3);
  for (const ranking of result.rankings) {
    assert.equal(ranking.checklist.payment.pass, false, "no active PSP config — not claimed eligible");
    assert.equal(ranking.checklist.supplier.pass, false, "no verified supplier — not claimed");
    assert.equal(ranking.checklist.policy.pass, false, "returns policy is a draft");
    assert.deepEqual(ranking.checklist.policy.evidence.unpublished, ["returns"]);
    assert.equal(ranking.readiness.ready, false);
  }
  // US still has its tax rule; CA still lacks its shipping rule.
  const us = result.rankings.find((r) => r.country === "US");
  assert.equal(us.checklist.tax.pass, true);
  const ca = result.rankings.find((r) => r.country === "CA");
  assert.equal(ca.checklist.shipping.pass, false);
  assert.equal(ca.checklist.shipping.evidence.reason, "no_shipping_rules_row_for_country");
});

test("market: a product with no applicable model is skipped, never scored zero", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("mkt-skip");
  await seedReadiness(ids);
  // Second product: a variant with no primary supplier offer, so
  // D2C is inapplicable and no other model has any inputs either.
  const bare = await runAsOrg(ids.orgId, async (c) => {
    const { rows: [brand] } = await c.query("SELECT id FROM brands WHERE org_id = $1 LIMIT 1", [ids.orgId]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'bare-product', 'Bare Product', 'active') RETURNING id",
      [ids.storeId, brand.id],
    );
    await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, 'BARE-SKU', 1999, 'USD', 'active')",
      [product.id],
    );
    return { productId: product.id };
  });
  const result = await runAsOrg(ids.orgId, async (c) =>
    rankMarkets(c, ids.orgId, { storeId: ids.storeId, productId: bare.productId, date: DAY }));
  assert.equal(result.rankings.length, 0, "nothing scored");
  assert.equal(result.skipped.length, 3, "all three candidate countries skipped");
  assert.ok(result.skipped.every((s) => s.reason === "no_applicable_model"));
});

test("market: rankMarkets needs a product; recomputeMarketRankings job ranks it", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("mkt-job");
  await seedReadiness(ids);
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => rankMarkets(c, ids.orgId, { storeId: ids.storeId, productId: null, date: DAY })),
    (err) => err.code === "market_ranking_needs_product",
  );
  const result = await runAsOrg(ids.orgId, async (c) =>
    recomputeMarketRankings(c, ids.orgId, { date: DAY, productId: ids.productId }));
  assert.equal(result.products, 1);
  assert.equal(result.rankingCount, 3);
  assert.deepEqual(result.rankings.map((r) => r.country), ["CA", "GB", "US"]);
});
