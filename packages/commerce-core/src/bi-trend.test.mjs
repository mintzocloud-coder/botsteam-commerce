// Real-Postgres tests for the Wave 0065 internal-demand trend
// signals (bi-trend.mjs): search-term signals from
// search_submitted events, category signals from order lines +
// quiz sessions, direction/velocity math, and the minimum-sample
// refusal.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_b65d node --test packages/commerce-core/src/bi-trend.test.mjs
//
// Test files run serially; each scenario seeds its own org so
// scenarios cannot leak into each other. All seeded timestamps
// are midday UTC so the Asia/Kolkata calendar day is the same
// date as the UTC date.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  MIN_TREND_SAMPLE,
  TREND_WINDOW_DAYS,
  computeTrendSignals,
  recomputeTrends,
  listTrendSignals,
} from "./bi-trend.mjs";
import { recordAnalyticsEvent } from "./analytics.mjs";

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

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

const DAY = "2026-11-07";
// Prior window: 2026-10-31 .. 2026-11-06 (7 days).
const PRIOR_DAYS = ["2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06"];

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
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1000, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-SKU`],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1000, 'USD', now(), now() + interval '1 day') RETURNING id",
      [variant.id],
    );
    const { rows: [collection] } = await c.query(
      "INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, 'category', 'scarves', 'Scarves', 'published') RETURNING id",
      [orgId, store.id],
    );
    await c.query("INSERT INTO collection_products (collection_id, product_id) VALUES ($1, $2)", [collection.id, product.id]);
    ids = { orgId, storeId: store.id, productId: product.id, variantId: variant.id, quoteId: quote.id };
  });
  return ids;
}

async function seedSearch(orgId, term, dayCounts) {
  // dayCounts: { "YYYY-MM-DD": n } — one real analytics fact per search.
  for (const [day, n] of Object.entries(dayCounts)) {
    for (let i = 0; i < n; i += 1) {
      await runAsOrg(orgId, async (c) => {
        await recordAnalyticsEvent(c, orgId, {
          type: "search_submitted",
          sourceEventId: `trend-${term}-${day}-${i}`,
          occurredAt: `${day}T12:00:00Z`,
          payload: { q: term },
        });
      });
    }
  }
}

async function seedOrder(ids, slug, day, qty, { variantId = null, quoteId = null } = {}) {
  const vId = variantId ?? ids.variantId;
  const qId = quoteId ?? ids.quoteId;
  await runAsOrg(ids.orgId, async (c) => {
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [ids.storeId, tokenHash(`${slug}-cart-${day}-${qty}`)],
    );
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
      [cart.id],
    );
    const total = qty * 1000;
    const { rows: [cpq] } = await c.query(
      `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
       VALUES ($1, $2, $3, 'USD', 'US', $4, 0, 0, 0, $4, now() + interval '1 hour', $5) RETURNING id`,
      [ids.orgId, checkout.id, ids.storeId, total, tokenHash(`${slug}-cpq-${day}-${qty}`)],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const createdAt = `${day}T12:00:00Z`;
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, created_at, updated_at)
       VALUES ($1, $2, $3, 'placed', 'USD', 0, 0, 0, $4, $5, $5) RETURNING id`,
      [ids.storeId, checkout.id, `ORD-${slug}-${day}-${seq.n}`, cpq.id, createdAt],
    );
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 1000, 'USD')",
      [order.id, vId, qId, qty],
    );
  });
}

async function seedQuiz(ids, slug, categorySlug, day, index = 0) {
  await runAsOrg(ids.orgId, async (c) => {
    await c.query(
      `INSERT INTO ux_quiz_sessions (org_id, store_id, session_token_hash, recipient, occasion, max_price_minor, category_slug, result_product_ids, created_at)
       VALUES ($1, $2, $3, 'myself', 'birthday', NULL, $4, '[]'::jsonb, $5)`,
      [ids.orgId, ids.storeId, tokenHash(`${slug}-quiz-${categorySlug}-${day}-${index}`), categorySlug, `${day}T12:00:00Z`],
    );
  });
}

test("trend: constants — minimum sample 5, 7-day trailing window", { skip: !hasDb && skipReason }, async () => {
  assert.equal(MIN_TREND_SAMPLE, 5);
  assert.equal(TREND_WINDOW_DAYS, 7);
});

test("trend: search-term signals — direction/velocity math from real events", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("trend-search");
  // wool scarf: 6 today, 2/day prior -> score 6, priorMean 2, velocity +4, up.
  await seedSearch(ids.orgId, "wool scarf", { [DAY]: 6, ...Object.fromEntries(PRIOR_DAYS.map((d) => [d, 2])) });
  // silk tie: 6 today, 7/day prior -> score 6, priorMean 7, velocity -1, down.
  await seedSearch(ids.orgId, "silk tie", { [DAY]: 6, ...Object.fromEntries(PRIOR_DAYS.map((d) => [d, 7])) });
  // cotton cap: 5 today, 5/day prior -> score 5, velocity 0, flat.
  await seedSearch(ids.orgId, "cotton cap", { [DAY]: 5, ...Object.fromEntries(PRIOR_DAYS.map((d) => [d, 5])) });
  // rare find: 3 today -> below the minimum sample, not emitted.
  await seedSearch(ids.orgId, "rare find", { [DAY]: 3 });
  const result = await runAsOrg(ids.orgId, async (c) => computeTrendSignals(c, ids.orgId, { storeId: ids.storeId, date: DAY }));
  const byTerm = Object.fromEntries(result.signals.map((s) => [s.term, s]));
  assert.equal(byTerm["wool scarf"].score, 6);
  assert.equal(byTerm["wool scarf"].velocity, 4);
  assert.equal(byTerm["wool scarf"].direction, "up");
  assert.equal(byTerm["wool scarf"].sampleSize, 6);
  assert.equal(byTerm["wool scarf"].storeId, null, "search signals are org-wide — analytics_facts carries no store");
  assert.equal(byTerm["silk tie"].velocity, -1);
  assert.equal(byTerm["silk tie"].direction, "down");
  assert.equal(byTerm["cotton cap"].velocity, 0);
  assert.equal(byTerm["cotton cap"].direction, "flat");
  assert.ok(!byTerm["rare find"], "below-minimum terms are not emitted");
  const skipped = result.skippedBelowMinimum.find((s) => s.term === "rare find");
  assert.ok(skipped, "below-minimum terms are reported, not silently dropped");
  assert.equal(skipped.sampleSize, 3);
  assert.equal(skipped.reason, "below_minimum_sample");
  // Idempotent: a second run rewrites the same rows, nothing doubles.
  const again = await runAsOrg(ids.orgId, async (c) => computeTrendSignals(c, ids.orgId, { storeId: ids.storeId, date: DAY }));
  assert.equal(again.signals.length, result.signals.length);
  const stored = await runAsOrg(ids.orgId, async (c) => listTrendSignals(c, ids.orgId, { kind: "search_term" }));
  assert.equal(stored.filter((s) => s.term === "wool scarf").length, 1);
});

test("trend: category signals combine order units + quiz sessions", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("trend-cat");
  // scarves: 4 order units today + 2 quiz sessions today = 6 combined.
  // Prior: 1 order unit/day x 7 + 1 quiz session on 2026-11-06 = 8 over 7 days -> mean 1.14, velocity 4.86, up.
  await seedOrder(ids, "trend-cat", DAY, 4);
  for (const day of PRIOR_DAYS) await seedOrder(ids, "trend-cat", day, 1);
  await seedQuiz(ids, "trend-cat", "scarves", DAY, 0);
  await seedQuiz(ids, "trend-cat", "scarves", DAY, 1);
  await seedQuiz(ids, "trend-cat", "scarves", "2026-11-06");
  // ties: its own product in the ties collection only, with 2 quiz
  // sessions today and no orders — combined sample 2, below minimum.
  const tiesIds = await runAsOrg(ids.orgId, async (c) => {
    const { rows: [brand] } = await c.query("SELECT id FROM brands WHERE org_id = $1 LIMIT 1", [ids.orgId]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'ties-product', 'Ties Product', 'active') RETURNING id",
      [ids.storeId, brand.id],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, 'TIES-SKU', 1000, 'USD', 'active') RETURNING id",
      [product.id],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1000, 'USD', now(), now() + interval '1 day') RETURNING id",
      [variant.id],
    );
    const { rows: [collection] } = await c.query(
      "INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, 'category', 'ties', 'Ties', 'published') RETURNING id",
      [ids.orgId, ids.storeId],
    );
    await c.query("INSERT INTO collection_products (collection_id, product_id) VALUES ($1, $2)", [collection.id, product.id]);
    return { variantId: variant.id, quoteId: quote.id };
  });
  void tiesIds;
  await seedQuiz(ids, "trend-cat", "ties", DAY, 0);
  await seedQuiz(ids, "trend-cat", "ties", DAY, 1);
  const result = await runAsOrg(ids.orgId, async (c) => computeTrendSignals(c, ids.orgId, { storeId: ids.storeId, date: DAY }));
  const scarves = result.signals.find((s) => s.kind === "category" && s.term === "scarves");
  assert.ok(scarves, "scarves category signal emitted");
  assert.equal(scarves.score, 6, "4 order units + 2 quiz sessions");
  assert.equal(scarves.sampleSize, 6);
  assert.equal(scarves.velocity, 4.86, "6 - 8/7 rounded to 2dp");
  assert.equal(scarves.direction, "up");
  assert.equal(scarves.storeId, ids.storeId, "category signals are per-store");
  assert.ok(!result.signals.find((s) => s.kind === "category" && s.term === "ties"), "ties below minimum is not emitted");
  const skippedTies = result.skippedBelowMinimum.find((s) => s.term === "ties");
  assert.ok(skippedTies);
  assert.equal(skippedTies.sampleSize, 2);
  // Stored rows round-trip through listTrendSignals.
  const stored = await runAsOrg(ids.orgId, async (c) => listTrendSignals(c, ids.orgId, { kind: "category", storeId: ids.storeId }));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].term, "scarves");
});

test("trend: recomputeTrends scheduler job covers every store", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("trend-job");
  await seedSearch(ids.orgId, "wool scarf", { [DAY]: 6 });
  const result = await runAsOrg(ids.orgId, async (c) => recomputeTrends(c, ids.orgId, { date: DAY }));
  assert.equal(result.date, DAY);
  assert.equal(result.stores, 1);
  assert.equal(result.signals, 1);
  assert.equal(result.perStore[0].storeId, ids.storeId);
});

test("trend: invalid inputs throw named errors", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("trend-bad");
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => computeTrendSignals(c, ids.orgId, { storeId: ids.storeId, date: "07-11-2026" })),
    (err) => err.code === "invalid_date",
  );
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => computeTrendSignals(c, ids.orgId, { storeId: randomUUID(), date: DAY })),
    (err) => err.code === "invalid_store",
  );
  await assert.rejects(
    runAsOrg(ids.orgId, async (c) => listTrendSignals(c, ids.orgId, { kind: "nope" })),
    (err) => err.code === "invalid_kind",
  );
});
