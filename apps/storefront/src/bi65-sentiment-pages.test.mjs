import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import {
  sentimentPage,
  sentimentProductPage,
  sentimentRecomputeRoute,
} from "./bi65-sentiment-pages.mjs";
import {
  scoreReview,
  recomputeSentiment,
} from "../../../packages/commerce-core/src/bi-sentiment.mjs";

// Wave 0065 sentiment pages — direct-call tests (the routes are
// not wired into server.mjs yet — the integrator adds the
// dispatch — so these tests call the page and route functions
// directly with a DB client). Run alone:
//   TEST_DATABASE_URL=... node --test apps/storefront/src/bi65-sentiment-pages.test.mjs

let ctx;
const emptyUrl = () => ({ searchParams: new URLSearchParams() });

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

async function seedWorld(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query(
    "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}-brand`, `${slug} Brand`],
  );
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`],
  );
  const { rows: [owner] } = await client.query(
    "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
    [orgId, randomUUID()],
  );
  const { rows: [member] } = await client.query(
    "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
    [orgId, randomUUID()],
  );
  const { rows: [product] } = await client.query(
    "INSERT INTO products (store_id, brand_id, slug, name, description, status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id",
    [store.id, brand.id, `${slug}-product`, `${slug} Product`, "A product."],
  );
  const { rows: [variant] } = await client.query(
    "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
    [product.id, `${slug}-SKU`, 1999],
  );
  const { rows: [quote] } = await client.query(
    "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 day') RETURNING id",
    [variant.id],
  );
  const { rows: [customer] } = await client.query(
    "INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}@example.test`, "Sentiment Buyer"],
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
  return { storeId: store.id, productId: product.id, customerId: customer.id, orderId: order.id, ownerId: owner.id, memberId: member.id };
}

async function seedReview(client, orgId, world, rating, body, tag) {
  const { rows: [review] } = await client.query(
    "INSERT INTO reviews (org_id, store_id, product_id, customer_id, order_id, rating, body, status) VALUES ($1, $2, $3, $4, $5, $6, $7, 'approved') RETURNING id",
    [orgId, world.storeId, world.productId, world.customerId, world.orderId, rating, body],
  );
  void tag;
  return review.id;
}

test("sentiment pages: summary + per-product distribution, labelled model-scored", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const world = await seedWorld(c, orgId, "pg-sen");
    const reviewId = await seedReview(c, orgId, world, 5, "Excellent! Love it, perfect quality.");
    await scoreReview(c, orgId, reviewId);
    await recomputeSentiment(c, orgId, { storeId: world.storeId });
    return world;
  });
  const page = await runAsOrg(orgId, (c) => sentimentPage(c, orgId, { searchParams: new URLSearchParams([["store", ids.storeId]]) }));
  assert.equal(page.status, 200);
  assert.match(page.html, /Review Sentiment/);
  assert.match(page.html, /model-scored/);
  assert.match(page.html, /lexicon_v1/);
  assert.match(page.html, /NOT verified customer sentiment/);
  assert.match(page.html, /never triggers any action/);
  assert.match(page.html, /pg-sen Product/);
  assert.match(page.html, /1\.00/, "the positive average score shows");
  assert.match(page.html, /Recompute sentiment/);
});

test("sentiment pages: empty store says so honestly, never invents a score", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => seedWorld(c, orgId, "pg-sen2"));
  const page = await runAsOrg(orgId, (c) => sentimentPage(c, orgId, { searchParams: new URLSearchParams([["store", ids.storeId]]) }));
  assert.equal(page.status, 200);
  assert.match(page.html, /No scored reviews yet/);
  assert.doesNotMatch(page.html, /NaN/);
});

test("sentiment pages: product page shows per-review scores and matched words", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const world = await seedWorld(c, orgId, "pg-sen3");
    const reviewId = await seedReview(c, orgId, world, 1, "Terrible, broken, awful waste.");
    await scoreReview(c, orgId, reviewId);
    await recomputeSentiment(c, orgId, { storeId: world.storeId });
    return world;
  });
  const page = await runAsOrg(orgId, (c) => sentimentProductPage(c, orgId, ids.productId, emptyUrl()));
  assert.equal(page.status, 200);
  assert.match(page.html, /pg-sen3 Product/);
  assert.match(page.html, /negative/);
  assert.match(page.html, /terrible \(negative\)/);
  assert.match(page.html, /Daily aggregates/);
  assert.match(page.html, /Per-review scores/);
});

test("sentiment pages: recompute route re-scores (owner) and refuses a plain member", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const world = await seedWorld(c, orgId, "pg-sen4");
    await seedReview(c, orgId, world, 5, "Excellent! Love it, perfect quality.");
    return world;
  });
  const denied = await runAsOrg(orgId, (c) => sentimentRecomputeRoute(c, orgId, {
    form: new Map([["store_id", ids.storeId]]), memberId: ids.memberId, traceId: "test-trace",
  }));
  assert.equal(denied.status, 403);
  const { rows: [{ n: before }] } = await runAsOrg(orgId, (c) => c.query("SELECT COUNT(*)::int AS n FROM bi_review_sentiment WHERE org_id = $1", [orgId]));
  assert.equal(before, 0, "the refused recompute scored nothing");
  const ok = await runAsOrg(orgId, (c) => sentimentRecomputeRoute(c, orgId, {
    form: new Map([["store_id", ids.storeId]]), memberId: ids.ownerId, traceId: "test-trace",
  }));
  assert.equal(ok.status, 303);
  assert.equal(ok.redirect, "/admin/bi/sentiment");
  const { rows: [{ n: after }] } = await runAsOrg(orgId, (c) => c.query("SELECT COUNT(*)::int AS n FROM bi_review_sentiment WHERE org_id = $1", [orgId]));
  assert.equal(after, 1);
});
