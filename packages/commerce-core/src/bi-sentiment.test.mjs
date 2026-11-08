import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  SENTIMENT_METHOD,
  POSITIVE_THRESHOLD,
  NEGATIVE_THRESHOLD,
  scoreReviewText,
  labelForScore,
  scoreReview,
  getReviewSentiment,
  aggregateProductSentiment,
  listSentimentScores,
  listReviewSentiments,
  recomputeSentiment,
} from "./bi-sentiment.mjs";

// Wave 0065 sentiment — pure-scorer tests (no DB) plus real-Postgres
// tests for per-review scoring and daily aggregates. Run alone:
//   TEST_DATABASE_URL=... node --test packages/commerce-core/src/bi-sentiment.test.mjs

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

// --- Pure scorer: no DB needed ---

test("sentiment: known positive text scores positive", () => {
  const r = scoreReviewText("Excellent product! I love it — amazing quality, perfect fit, highly recommended.");
  assert.equal(r.method, SENTIMENT_METHOD);
  assert.equal(r.label, "positive");
  assert.ok(r.score > POSITIVE_THRESHOLD, `score ${r.score} clears the positive threshold`);
  assert.equal(r.reason, null);
  assert.ok(r.wordsMatched.some((w) => w.word === "excellent" && w.polarity === "positive"));
  assert.ok(r.wordsMatched.some((w) => w.word === "love"));
});

test("sentiment: known negative text scores negative", () => {
  const r = scoreReviewText("Terrible — broken on arrival, awful quality. I hate it, complete waste of money, never again.");
  assert.equal(r.label, "negative");
  assert.ok(r.score < NEGATIVE_THRESHOLD, `score ${r.score} clears the negative threshold`);
  assert.ok(r.wordsMatched.some((w) => w.word === "terrible" && w.polarity === "negative"));
  assert.ok(r.wordsMatched.some((w) => w.word === "broken"));
});

test("sentiment: balanced text is neutral; unscored text is neutral with a named reason", () => {
  const balanced = scoreReviewText("Great price, but the delivery was late.");
  assert.equal(balanced.label, "neutral");
  assert.equal(balanced.positiveCount, 1);
  assert.equal(balanced.negativeCount, 1);
  const unscored = scoreReviewText("The parcel arrived on Tuesday in a brown box.");
  assert.equal(unscored.score, null);
  assert.equal(unscored.label, "neutral");
  assert.equal(unscored.reason, "no_scored_words");
});

test("sentiment: empty / blank / null text never crashes — neutral with reason empty_text", () => {
  for (const text of ["", "   ", null, undefined, 42]) {
    const r = scoreReviewText(text);
    assert.equal(r.score, null);
    assert.equal(r.label, "neutral");
    assert.equal(r.reason, "empty_text");
    assert.deepEqual(r.wordsMatched, []);
  }
});

test("sentiment: thresholds are named and labelForScore honours them", () => {
  assert.equal(POSITIVE_THRESHOLD, 0.2);
  assert.equal(NEGATIVE_THRESHOLD, -0.2);
  assert.equal(labelForScore(0.21), "positive");
  assert.equal(labelForScore(0.2), "neutral");
  assert.equal(labelForScore(-0.21), "negative");
  assert.equal(labelForScore(-0.2), "neutral");
  assert.equal(labelForScore(null), "neutral");
  assert.equal(labelForScore(0), "neutral");
});

test("sentiment: matching is whole-token, not substring", () => {
  // 'goodness' contains 'good' but is not the word 'good'.
  const r = scoreReviewText("goodness gracious, this is goodness itself");
  assert.equal(r.positiveCount, 0);
  assert.equal(r.reason, "no_scored_words");
});

// --- DB-backed scoring ---

async function seedReviewWorld(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query(
    "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}-brand`, `${slug} Brand`],
  );
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`],
  );
  const { rows: [product] } = await client.query(
    "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
    [store.id, brand.id, `${slug}-product`, `${slug} Product`],
  );
  const { rows: [customer] } = await client.query(
    "INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}@example.test`, "Sentiment Buyer"],
  );
  // A review needs an order. Minimal order scaffolding.
  const { rows: [variant] } = await client.query(
    "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
    [product.id, `${slug}-SKU`],
  );
  const { rows: [quote] } = await client.query(
    "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 day') RETURNING id",
    [variant.id],
  );
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
    [store.id, createHash("sha256").update(`${slug}-cart`).digest("hex")],
  );
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
    [cart.id],
  );
  const { rows: [cpq] } = await client.query(
    `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
     VALUES ($1, $2, $3, 'USD', 'US', 1999, 0, 0, 0, 1999, now() + interval '1 hour', $4) RETURNING id`,
    [orgId, checkout.id, store.id, createHash("sha256").update(`${slug}-cpq`).digest("hex")],
  );
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const { rows: [order] } = await client.query(
    "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id) VALUES ($1, $2, $3, 'placed', 'USD', 0, 0, 0, $4) RETURNING id",
    [store.id, checkout.id, `ORD-${slug}-${seq.n}`, cpq.id],
  );
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')",
    [order.id, variant.id, quote.id],
  );
  return { storeId: store.id, productId: product.id, customerId: customer.id, orderId: order.id };
}

async function seedReview(client, orgId, world, rating, body, seq) {
  const { rows: [review] } = await client.query(
    "INSERT INTO reviews (org_id, store_id, product_id, customer_id, order_id, rating, body, status) VALUES ($1, $2, $3, $4, $5, $6, $7, 'approved') RETURNING id",
    [orgId, world.storeId, world.productId, world.customerId, world.orderId, rating, body],
  );
  void seq;
  return review.id;
}

test("sentiment: scoreReview stores a lexicon_v1 row with matched words", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const world = await seedReviewWorld(c, orgId, "sen-one");
    const reviewId = await seedReview(c, orgId, world, 5, "Excellent! Love it, perfect quality.");
    return { ...world, reviewId };
  });
  const scored = await runAsOrg(orgId, (c) => scoreReview(c, orgId, ids.reviewId));
  assert.equal(scored.method, "lexicon_v1");
  assert.equal(scored.label, "positive");
  assert.equal(scored.score, 1);
  assert.ok(scored.wordsMatched.length >= 3);
  const fetched = await runAsOrg(orgId, (c) => getReviewSentiment(c, orgId, ids.reviewId));
  assert.equal(fetched.id, scored.id);
  assert.equal(fetched.label, "positive");
  // Re-scoring the same review upserts, never duplicates.
  await runAsOrg(orgId, (c) => scoreReview(c, orgId, ids.reviewId));
  const rows = await runAsOrg(orgId, (c) => listReviewSentiments(c, orgId, { productId: ids.productId }));
  assert.equal(rows.length, 1);
});

test("sentiment: scoreReview on an unknown review is a named error", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, (c) => c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, 'sen-missing', 'Missing Org')", [orgId]));
  await assert.rejects(
    runAsOrg(orgId, (c) => scoreReview(c, orgId, randomUUID())),
    (err) => err.code === "review_not_found",
  );
});

test("sentiment: recomputeSentiment scores reviews and aggregates distribution + trend", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const today = new Date().toISOString().slice(0, 10);
  const ids = await runAsOrg(orgId, async (c) => {
    const world = await seedReviewWorld(c, orgId, "sen-agg");
    // Three reviews of the same product need three orders (one
    // review per product/customer/order) — reuse the world order
    // for the first and seed two more orders via new customers.
    const r1 = await seedReview(c, orgId, world, 5, "Excellent! Love it, perfect quality.");
    const { rows: [c2] } = await c.query("INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "sen-agg-2@example.test", "Buyer Two"]);
    const { rows: [o2] } = await c.query("INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id) SELECT store_id, checkout_id, order_number || '-b', 'placed', 'USD', 0, 0, 0, price_quote_id FROM merchant_orders WHERE id = $1 RETURNING id", [world.orderId]);
    const r2 = await c.query("INSERT INTO reviews (org_id, store_id, product_id, customer_id, order_id, rating, body, status) VALUES ($1, $2, $3, $4, $5, 1, 'Terrible, broken, awful waste.', 'approved') RETURNING id", [orgId, world.storeId, world.productId, c2.id, o2.id]);
    const { rows: [c3] } = await c.query("INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "sen-agg-3@example.test", "Buyer Three"]);
    const { rows: [o3] } = await c.query("INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id) SELECT store_id, checkout_id, order_number || '-c', 'placed', 'USD', 0, 0, 0, price_quote_id FROM merchant_orders WHERE id = $1 RETURNING id", [world.orderId]);
    const r3 = await c.query("INSERT INTO reviews (org_id, store_id, product_id, customer_id, order_id, rating, body, status) VALUES ($1, $2, $3, $4, $5, 3, 'The parcel arrived on Tuesday in a brown box.', 'approved') RETURNING id", [orgId, world.storeId, world.productId, c3.id, o3.id]);
    return { ...world, reviewIds: [r1, r2.rows[0].id, r3.rows[0].id] };
  });
  const result = await runAsOrg(orgId, (c) => recomputeSentiment(c, orgId, { storeId: ids.storeId }));
  assert.equal(result.scored, 3);
  assert.equal(result.products.length, 1);
  assert.equal(result.date, today);
  const [agg] = await runAsOrg(orgId, (c) => listSentimentScores(c, orgId, { productId: ids.productId }));
  assert.equal(agg.reviewCount, 3);
  assert.equal(agg.positiveCount, 1);
  assert.equal(agg.negativeCount, 1);
  assert.equal(agg.neutralCount, 1);
  // avg = (1 + -1 + 0) / 3 = 0: the unscored review is stored as
  // 0 / neutral (the score column is NOT NULL), so it counts in
  // review_count and the neutral bucket and pulls the mean to 0.
  assert.equal(agg.avgScore, 0);
  const again = await runAsOrg(orgId, (c) => recomputeSentiment(c, orgId, { storeId: ids.storeId }));
  assert.equal(again.scored, 3, "recompute is idempotent on the review rows");
  const [agg2] = await runAsOrg(orgId, (c) => listSentimentScores(c, orgId, { productId: ids.productId }));
  assert.equal(agg2.reviewCount, 3, "the daily aggregate upserts, never duplicates");
});

test("sentiment: aggregateProductSentiment writes no row for a product with no scored reviews", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const world = await seedReviewWorld(c, orgId, "sen-none");
    return world;
  });
  const row = await runAsOrg(orgId, (c) => aggregateProductSentiment(c, orgId, ids.productId));
  assert.equal(row, null);
  const scores = await runAsOrg(orgId, (c) => listSentimentScores(c, orgId, { productId: ids.productId }));
  assert.deepEqual(scores, []);
});
