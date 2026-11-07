import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout, verifyQuote, applyRateBps, embeddedTaxMinor } from "./pricing.mjs";

// Real-Postgres tests for P3-02 (authoritative server-side pricing).
// SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=<redacted>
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

// A checkout with two lines: 2x1999 + 1x1999 = 5997. Returns the ids the
// pricing tests need. Rules are seeded separately per test.
async function seedCheckout(client, orgId, slug, currency = "USD") {
  const { brandId, storeId } = await insertStore(client, orgId, slug, currency);
  const v1 = await insertVariant(client, storeId, brandId, `${slug}-a`, 1999, currency);
  const v2 = await insertVariant(client, storeId, brandId, `${slug}-b`, 1999, currency);
  const quote1 = randomUUID();
  const quote2 = randomUUID();
  await client.query(
    `INSERT INTO price_quotes (id, variant_id, unit_price_minor, currency, valid_from, valid_until)
     VALUES ($1, $2, 1999, $5, now(), now() + interval '1 hour'), ($3, $4, 1999, $5, now(), now() + interval '1 hour')`,
    [quote1, v1.variantId, quote2, v2.variantId, currency],
  );
  const cartId = randomUUID();
  await client.query(
    "INSERT INTO carts (id, store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')",
    [cartId, storeId, tokenHash(`${slug}-cart`), currency],
  );
  await client.query(
    "INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 2, 1999, $4), ($1, $3, 1, 1999, $4)",
    [cartId, v1.variantId, v2.variantId, currency],
  );
  const checkoutId = randomUUID();
  await client.query(
    "INSERT INTO checkout_sessions (id, cart_id, currency, expires_at) VALUES ($1, $2, $3, now() + interval '1 hour')",
    [checkoutId, cartId, currency],
  );
  await client.query(
    "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, $6), ($1, $4, $5, 1, 1999, $6)",
    [checkoutId, v1.variantId, quote1, v2.variantId, quote2, currency],
  );
  return { brandId, storeId, checkoutId, quote1, quote2 };
}

async function seedRule(client, orgId, storeId, table, row) {
  if (table === "shipping_rules") {
    const { rows } = await client.query(
      "INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, free_above_minor, currency) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
      [orgId, storeId, row.country, row.rateMinor, row.freeAboveMinor ?? null, row.currency],
    );
    return rows[0].id;
  }
  const { rows } = await client.query(
    "INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
    [orgId, storeId, row.country, row.name, row.rateBps, row.inclusive ?? false],
  );
  return rows[0].id;
}

test("p3-02: rate math is pure (no DB needed)", async () => {
  assert.equal(applyRateBps(6496, 1800), 1169, "6496 * 18% = 1169.28 -> 1169");
  assert.equal(applyRateBps(10000, 0), 0);
  assert.equal(applyRateBps(0, 1800), 0);
  assert.equal(embeddedTaxMinor(11800, 1800), 1800, "11800 incl. 18% holds 1800 tax");
  assert.equal(embeddedTaxMinor(5997, 1800), 915, "5997 incl. 18% holds 915 tax");
  assert.equal(embeddedTaxMinor(10000, 0), 0);
});

test("p3-02: happy path — subtotal + freight + exclusive tax, hash verifies", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await asOrg(ctx.app, orgId, (c) => seedCheckout(c, orgId, "price-happy"));
  const shippingRuleId = await asOrg(ctx.app, orgId, (c) =>
    seedRule(c, orgId, ids.storeId, "shipping_rules", { country: "IN", rateMinor: 499, currency: "USD" }),
  );
  const taxRuleId = await asOrg(ctx.app, orgId, (c) =>
    seedRule(c, orgId, ids.storeId, "tax_rules", { country: "IN", name: "GST", rateBps: 1800, inclusive: false }),
  );
  const quote = await asOrg(ctx.app, orgId, (c) => priceCheckout(c, { checkoutId: ids.checkoutId, country: "IN" }));
  assert.equal(quote.subtotalMinor, 5997);
  assert.equal(quote.freightMinor, 499);
  assert.equal(quote.taxMinor, 1169, "18% of (5997 + 499)");
  assert.equal(quote.discountMinor, 0);
  assert.equal(quote.totalMinor, 7665);
  assert.equal(quote.currency, "USD");
  assert.equal(quote.country, "IN");
  assert.equal(quote.shippingRuleId, shippingRuleId);
  assert.equal(quote.taxRuleId, taxRuleId);
  assert.match(quote.hash, /^[0-9a-f]{64}$/);
  const expiresInMs = new Date(quote.expiresAt).getTime() - Date.now();
  assert.ok(expiresInMs > 14 * 60 * 1000 && expiresInMs <= 15 * 60 * 1000, "15-minute quote window");
  const verified = await asOrg(ctx.app, orgId, (c) => verifyQuote(c, { quoteId: quote.id }));
  assert.deepEqual(verified, { valid: true, reason: null });
});

test("p3-02: free shipping above the threshold; inclusive tax stays inside the subtotal", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await asOrg(ctx.app, orgId, (c) => seedCheckout(c, orgId, "price-free"));
  await asOrg(ctx.app, orgId, (c) =>
    seedRule(c, orgId, ids.storeId, "shipping_rules", { country: "IN", rateMinor: 499, freeAboveMinor: 5000, currency: "USD" }),
  );
  await asOrg(ctx.app, orgId, (c) =>
    seedRule(c, orgId, ids.storeId, "tax_rules", { country: "IN", name: "VAT", rateBps: 1800, inclusive: true }),
  );
  const quote = await asOrg(ctx.app, orgId, (c) => priceCheckout(c, { checkoutId: ids.checkoutId, country: "IN" }));
  assert.equal(quote.freightMinor, 0, "5997 >= 5000 free threshold");
  assert.equal(quote.taxMinor, 915, "18% embedded in the 5997 subtotal");
  assert.equal(quote.totalMinor, 5997, "inclusive tax is not added on top");
});

test("p3-02: a country with no shipping rule is not shippable; a country with no tax rule pays 0 tax", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await asOrg(ctx.app, orgId, (c) => seedCheckout(c, orgId, "price-market"));
  await asOrg(ctx.app, orgId, (c) =>
    seedRule(c, orgId, ids.storeId, "shipping_rules", { country: "IN", rateMinor: 499, currency: "USD" }),
  );
  await asOrg(ctx.app, orgId, (c) =>
    seedRule(c, orgId, ids.storeId, "shipping_rules", { country: "US", rateMinor: 999, currency: "USD" }),
  );
  await asOrg(ctx.app, orgId, (c) =>
    seedRule(c, orgId, ids.storeId, "tax_rules", { country: "IN", name: "GST", rateBps: 1800, inclusive: false }),
  );
  // No shipping rule for GB at all: fail-closed.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => priceCheckout(c, { checkoutId: ids.checkoutId, country: "GB" })),
    (error) => error.code === "market_not_shippable",
  );
  // US ships but has no tax rule: tax 0, and the quote says so (NULL rule id).
  const quote = await asOrg(ctx.app, orgId, (c) => priceCheckout(c, { checkoutId: ids.checkoutId, country: "US" }));
  assert.equal(quote.freightMinor, 999);
  assert.equal(quote.taxMinor, 0);
  assert.equal(quote.taxRuleId, null);
  assert.equal(quote.totalMinor, 5997 + 999);
});

test("p3-02: a tampered line price is refused — the spoof fence", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await asOrg(ctx.app, orgId, (c) => seedCheckout(c, orgId, "price-spoof"));
  await asOrg(ctx.app, orgId, (c) =>
    seedRule(c, orgId, ids.storeId, "shipping_rules", { country: "IN", rateMinor: 499, currency: "USD" }),
  );
  // The line's stored price no longer matches its immutable server quote:
  // someone (or a bug) rewrote the line to 1 minor unit. Pricing refuses.
  await asOrg(ctx.app, orgId, (c) =>
    c.query("UPDATE checkout_lines SET unit_price_minor = 1 WHERE checkout_id = $1", [ids.checkoutId]),
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => priceCheckout(c, { checkoutId: ids.checkoutId, country: "IN" })),
    (error) => error.code === "checkout_price_mismatch",
  );
});

test("p3-02: expired line quotes refuse pricing; unknown checkouts fail closed", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  // Seed a checkout whose first variant quote was issued already expired
  // (insert-time expiry — price_quotes are immutable, so expiry is a
  // property of the issued quote, never an UPDATE).
  const ids = await asOrg(ctx.app, orgId, async (c) => {
    const seeded = await seedCheckout(c, orgId, "price-stale");
    await c.query(
      "UPDATE checkout_lines SET quote_id = $2 WHERE checkout_id = $1 AND quote_id = $3",
      [seeded.checkoutId, await expiredQuoteId(c, seeded), seeded.quote1],
    );
    return seeded;
  });
  await asOrg(ctx.app, orgId, (c) =>
    seedRule(c, orgId, ids.storeId, "shipping_rules", { country: "IN", rateMinor: 499, currency: "USD" }),
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => priceCheckout(c, { checkoutId: ids.checkoutId, country: "IN" })),
    (error) => error.code === "checkout_stale",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => priceCheckout(c, { checkoutId: randomUUID(), country: "IN" })),
    (error) => error.code === "checkout_not_found",
  );
});

// An already-expired variant quote for the first line's variant.
async function expiredQuoteId(client, seeded) {
  const { rows: [line] } = await client.query(
    "SELECT variant_id FROM checkout_lines WHERE checkout_id = $1 ORDER BY created_at ASC LIMIT 1",
    [seeded.checkoutId],
  );
  const id = randomUUID();
  await client.query(
    "INSERT INTO price_quotes (id, variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, 1999, 'USD', now() - interval '2 hours', now() - interval '1 hour')",
    [id, line.variant_id],
  );
  return id;
}

test("p3-02: verifyQuote catches a tampered total, a changed line, and expiry", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await asOrg(ctx.app, orgId, (c) => seedCheckout(c, orgId, "price-verify"));
  await asOrg(ctx.app, orgId, (c) =>
    seedRule(c, orgId, ids.storeId, "shipping_rules", { country: "IN", rateMinor: 499, currency: "USD" }),
  );
  const quote = await asOrg(ctx.app, orgId, (c) => priceCheckout(c, { checkoutId: ids.checkoutId, country: "IN" }));
  // 1. Tamper with the stored total.
  await asOrg(ctx.app, orgId, (c) =>
    c.query("UPDATE checkout_price_quotes SET total_minor = 1 WHERE id = $1", [quote.id]),
  );
  assert.deepEqual(await asOrg(ctx.app, orgId, (c) => verifyQuote(c, { quoteId: quote.id })), {
    valid: false,
    reason: "tampered",
  });
  // 2. Restore the total, then change a line underneath the quote.
  await asOrg(ctx.app, orgId, (c) =>
    c.query("UPDATE checkout_price_quotes SET total_minor = $1 WHERE id = $2", [quote.totalMinor, quote.id]),
  );
  assert.deepEqual(await asOrg(ctx.app, orgId, (c) => verifyQuote(c, { quoteId: quote.id })), {
    valid: true,
    reason: null,
  });
  await asOrg(ctx.app, orgId, (c) =>
    c.query("UPDATE checkout_lines SET quantity = 5 WHERE checkout_id = $1", [ids.checkoutId]),
  );
  assert.deepEqual(await asOrg(ctx.app, orgId, (c) => verifyQuote(c, { quoteId: quote.id })), {
    valid: false,
    reason: "tampered",
  });
  // 3. Expire the quote (the expiry check precedes the hash check, so it
  // reports expired even while the lines underneath are still changed).
  await asOrg(ctx.app, orgId, (c) =>
    c.query("UPDATE checkout_price_quotes SET expires_at = now() - interval '1 minute' WHERE id = $1", [quote.id]),
  );
  assert.deepEqual(await asOrg(ctx.app, orgId, (c) => verifyQuote(c, { quoteId: quote.id })), {
    valid: false,
    reason: "expired",
  });
});
