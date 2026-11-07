import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../commerce-core/src/db-setup.mjs";
import { paymentIntentInsertSchema } from "../../commerce-core/src/validation.mjs";
import { createTestProvider } from "./test-provider.mjs";
import { runProviderConformance } from "./conformance.mjs";
import { isPaidState, isActiveIntentState } from "./index.mjs";

// Real-Postgres tests for P3-01 (PSP interface + test-mode adapter). SKIP
// loudly when no database is configured.
//   TEST_DATABASE_URL=<redacted>
// Test files run serially (root test script: --test-concurrency=1) because
// every file resets the same disposable database.

const WEBHOOK_SECRET = "test-webhook-secret-p3-01";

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

async function insertStore(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const brandId = randomUUID();
  await client.query("INSERT INTO brands (id, org_id, slug, name) VALUES ($1, $2, $3, $4)", [brandId, orgId, `${slug}-brand`, `${slug} Brand`]);
  const storeId = randomUUID();
  await client.query(
    "INSERT INTO stores (id, org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    [storeId, orgId, brandId, `${slug}-store`, `${slug} Store`, "USD", "US"],
  );
  return { brandId, storeId };
}

async function insertVariant(client, storeId, brandId, slug, priceMinor) {
  const productId = randomUUID();
  await client.query("INSERT INTO products (id, store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, $5, 'active')", [
    productId, storeId, brandId, slug, slug,
  ]);
  const variantId = randomUUID();
  await client.query("INSERT INTO product_variants (id, product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, $4, 'USD', 'active')", [
    variantId, productId, `${slug}-SKU`, priceMinor,
  ]);
  return { productId, variantId };
}

// Full cart -> quote -> checkout -> order chain (P1-11 lesson: orders are
// seeded through the chain, never directly). Total: 2x1999 + 1x1999 = 5997 USD.
async function insertOrderChain(client, orgId, slug, orderNumber) {
  const { brandId, storeId } = await insertStore(client, orgId, slug);
  const v1 = await insertVariant(client, storeId, brandId, `${slug}-a`, 1999);
  const v2 = await insertVariant(client, storeId, brandId, `${slug}-b`, 1999);
  const quote1 = randomUUID();
  const quote2 = randomUUID();
  await client.query(
    "INSERT INTO price_quotes (id, variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, 1999, 'USD', now(), now() + interval '1 hour'), ($3, $4, 1999, 'USD', now(), now() + interval '1 hour')",
    [quote1, v1.variantId, quote2, v2.variantId],
  );
  const cartId = randomUUID();
  await client.query(
    "INSERT INTO carts (id, store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, 'USD', now() + interval '1 day')",
    [cartId, storeId, tokenHash(`${slug}-cart`)],
  );
  await client.query(
    "INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 2, 1999, 'USD'), ($1, $3, 1, 1999, 'USD')",
    [cartId, v1.variantId, v2.variantId],
  );
  const checkoutId = randomUUID();
  await client.query(
    "INSERT INTO checkout_sessions (id, cart_id, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 hour')",
    [checkoutId, cartId],
  );
  await client.query(
    "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, 'USD'), ($1, $4, $5, 1, 1999, 'USD')",
    [checkoutId, v1.variantId, quote1, v2.variantId, quote2],
  );
  const orderId = randomUUID();
  await client.query(
    "INSERT INTO merchant_orders (id, store_id, checkout_id, order_number, currency) VALUES ($1, $2, $3, $4, 'USD')",
    [orderId, storeId, checkoutId, orderNumber],
  );
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, 'USD'), ($1, $4, $5, 1, 1999, 'USD')",
    [orderId, v1.variantId, quote1, v2.variantId, quote2],
  );
  return { brandId, storeId, orderId };
}

let orderCounter = 0;

async function newOrder() {
  orderCounter += 1;
  const n = orderCounter;
  const orgId = randomUUID();
  const slug = `psp-${n}`;
  const ids = await asOrg(ctx.app, orgId, (c) => insertOrderChain(c, orgId, slug, `ORD-PSP-${String(n).padStart(6, "0")}`));
  const { rows } = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT total_minor, currency FROM merchant_orders WHERE id = $1", [ids.orderId]),
  );
  return {
    orderId: ids.orderId,
    totalMinor: rows[0].total_minor,
    currency: rows[0].currency,
    run: (fn) => asOrg(ctx.app, orgId, fn),
  };
}

test("p3-01: paid rule + intent schemas are pure (no DB needed)", async () => {
  // Authorized is NOT paid; captured and succeeded are.
  assert.equal(isPaidState("authorized"), false);
  assert.equal(isPaidState("created"), false);
  assert.equal(isPaidState("processing"), false);
  assert.equal(isPaidState("captured"), true);
  assert.equal(isPaidState("succeeded"), true);
  assert.equal(isPaidState("failed"), false);
  assert.equal(isActiveIntentState("authorized"), true);
  assert.equal(isActiveIntentState("captured"), false);
  assert.equal(isActiveIntentState("succeeded"), false);
  // The test provider and the new statuses pass validation; an unknown
  // provider does not.
  const base = { orderId: randomUUID(), amountMinor: 5997, currency: "USD" };
  assert.equal(paymentIntentInsertSchema.parse({ ...base, provider: "test", status: "authorized" }).provider, "test");
  assert.equal(paymentIntentInsertSchema.parse({ ...base, provider: "test", status: "captured" }).status, "captured");
  assert.throws(() => paymentIntentInsertSchema.parse({ ...base, provider: "paypal" }), /invalid_value/);
});

test("p3-01: test provider passes the full conformance suite on real PG", { skip: !hasDb && skipReason }, async () => {
  const provider = createTestProvider({ webhookSecret: WEBHOOK_SECRET });
  const report = await runProviderConformance({ provider, newOrder, webhookSecret: WEBHOOK_SECRET });
  assert.equal(report.provider, "test");
  assert.equal(report.checks.length, 15);
  for (const check of report.checks) {
    assert.equal(check.ok, true, check.name);
  }
});

test("p3-01: test provider refuses to start without a webhook secret", async () => {
  assert.throws(() => createTestProvider({}), (error) => error.code === "psp_config");
  assert.throws(() => createTestProvider({ webhookSecret: "" }), (error) => error.code === "psp_config");
});
