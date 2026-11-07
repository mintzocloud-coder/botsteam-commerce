import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  createDrizzle,
  carts,
  cartItems,
  priceQuotes,
  checkoutSessions,
  checkoutLines,
  cartInsertSchema,
  cartItemInsertSchema,
  priceQuoteInsertSchema,
  checkoutSessionInsertSchema,
  checkoutLineInsertSchema,
} from "./index.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";

// Real-Postgres tests for P1-03. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
// Test files run serially (root test script: --test-concurrency=1) because
// every file resets the same disposable database.

const TABLES = ["checkout_lines", "checkout_sessions", "cart_items", "price_quotes", "carts"];
const EXPECTED_COLUMNS = {
  carts: ["id", "store_id", "session_token_hash", "customer_id", "currency", "status", "expires_at", "created_at", "updated_at", "coupon_code"],
  cart_items: ["id", "cart_id", "variant_id", "quantity", "unit_price_minor", "currency", "created_at", "updated_at"],
  price_quotes: ["id", "variant_id", "unit_price_minor", "currency", "compare_at_minor", "valid_from", "valid_until", "issued_by", "created_at", "updated_at"],
  checkout_sessions: ["id", "cart_id", "status", "total_minor", "currency", "expires_at", "payment_intent_ref", "created_at", "updated_at"],
  checkout_lines: ["id", "checkout_id", "variant_id", "quote_id", "quantity", "unit_price_minor", "line_total_minor", "currency", "created_at", "updated_at"],
};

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

/** Full checkout chain: store + 2 variants (1999 each) + quotes + cart + checkout + 2 lines (qty 2 and 1). */
async function insertCheckoutChain(client, orgId, slug) {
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
  const line1 = randomUUID();
  const line2 = randomUUID();
  await client.query(
    "INSERT INTO checkout_lines (id, checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 2, 1999, 'USD'), ($5, $2, $6, $7, 1, 1999, 'USD')",
    [line1, checkoutId, v1.variantId, quote1, line2, v2.variantId, quote2],
  );
  return { brandId, storeId, variantId1: v1.variantId, variantId2: v2.variantId, productId1: v1.productId, productId2: v2.productId, quote1, quote2, cartId, checkoutId, line1, line2 };
}

test("p1-03: migration creates all tables with the expected columns (drift check)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 5, "all 5 tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
});

test("p1-03: RLS is enabled AND forced on all 5 tables", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rows.length, 5);
  for (const row of rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
});

test("p1-03: one org_isolation policy per table + triggers + generated column exist", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TABLES],
  );
  assert.equal(rows.length, 5, "org_isolation policy on every table");
  // information_schema.triggers lists one row per trigger EVENT, so a
  // multi-event trigger appears several times — count distinct names.
  const trig = await ctx.app.query(
    "SELECT DISTINCT trigger_name FROM information_schema.triggers WHERE trigger_name IN ('prevent_quote_change', 'sync_checkout_total')",
  );
  assert.deepEqual(
    trig.rows.map((r) => r.trigger_name).sort(),
    ["prevent_quote_change", "sync_checkout_total"],
    "both triggers exist",
  );
  const gen = await ctx.app.query(
    "SELECT is_generated FROM information_schema.columns WHERE table_name = 'checkout_lines' AND column_name = 'line_total_minor'",
  );
  assert.equal(gen.rows[0].is_generated, "ALWAYS", "line_total_minor is a generated column");
});

test("p1-03: full checkout chain — totals computed by the database, not the app", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await asOrg(ctx.app, orgId, (c) => insertCheckoutChain(c, orgId, "checkout"));
  const state = await asOrg(ctx.app, orgId, async (client) => {
    const { rows: lines } = await client.query(
      "SELECT quantity, unit_price_minor, line_total_minor FROM checkout_lines WHERE checkout_id = $1 ORDER BY quantity DESC",
      [ids.checkoutId],
    );
    const { rows: sess } = await client.query("SELECT total_minor FROM checkout_sessions WHERE id = $1", [ids.checkoutId]);
    return { lines, total: sess[0].total_minor };
  });
  // Line totals are generated by the DB: 2 x 1999 = 3998, 1 x 1999 = 1999.
  assert.deepEqual(
    state.lines.map((l) => [l.quantity, l.unit_price_minor, l.line_total_minor]),
    [[2, 1999, 3998], [1, 1999, 1999]],
  );
  // Session total is maintained by the trigger: 3998 + 1999 = 5997.
  assert.equal(state.total, 5997);
  // Deleting a line drops the total via the same trigger.
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("DELETE FROM checkout_lines WHERE id = $1", [ids.line2]);
  });
  const after = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT total_minor FROM checkout_sessions WHERE id = $1", [ids.checkoutId]);
    return rows[0].total_minor;
  });
  assert.equal(after, 3998);
  // A quote in use cannot be deleted (RESTRICT) — and the immutability
  // trigger would raise first anyway.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(client.query("DELETE FROM price_quotes WHERE id = $1", [ids.quote1]), /immutable/);
  });
  // Drizzle typed read of the session.
  const db = createDrizzle(ctx.app);
  const read = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.org_id', ${orgId}, true)`);
    const [s] = await tx.select().from(checkoutSessions).where(sql`id = ${ids.checkoutId}`);
    const ls = await tx.select().from(checkoutLines).where(sql`checkout_id = ${ids.checkoutId}`);
    return { s, ls };
  });
  assert.equal(read.s.totalMinor, 3998);
  assert.equal(read.ls.length, 1);
});

test("p1-03: price quotes are immutable — UPDATE and DELETE both raise", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await asOrg(ctx.app, orgId, (c) => insertCheckoutChain(c, orgId, "immutable"));
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("UPDATE price_quotes SET unit_price_minor = 100 WHERE id = $1", [ids.quote1]),
      /immutable/,
      "updating a quote must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(client.query("DELETE FROM price_quotes WHERE id = $1", [ids.quote1]), /immutable/, "deleting a quote must fail");
  });
});

test("p1-03: constraints enforced — dup cart item, qty 0, bad quote window, second checkout, bad FK, past expiry", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await asOrg(ctx.app, orgId, (c) => insertCheckoutChain(c, orgId, "constraint"));
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'USD')", [
        ids.cartId, ids.variantId1,
      ]),
      /duplicate key/,
      "duplicate (cart_id, variant_id) must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    // A fresh variant (not in the cart) so only the quantity CHECK can fail.
    const { rows: [v3] } = await client.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency) VALUES ($1, 'third-SKU', 999, 'USD') RETURNING id",
      [ids.productId1],
    );
    await assert.rejects(
      client.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 0, 1999, 'USD')", [
        ids.cartId, v3.id,
      ]),
      /violates check constraint/,
      "quantity 0 must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query(
        "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now() + interval '1 hour', now())",
        [ids.variantId1],
      ),
      /violates check constraint/,
      "valid_until <= valid_from must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour')", [ids.cartId]),
      /duplicate key/,
      "second checkout for one cart must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    // A fresh variant (no line yet) so only the quote FK can fail.
    const { rows: [v3] } = await client.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency) VALUES ($1, 'third-SKU', 999, 'USD') RETURNING id",
      [ids.productId1],
    );
    await assert.rejects(
      client.query(
        "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')",
        [ids.checkoutId, v3.id, randomUUID()],
      ),
      /violates foreign key/,
      "unknown quote_id must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() - interval '1 hour')", [
        ids.storeId, tokenHash("past-expiry"),
      ]),
      /violates check constraint/,
      "expires_at in the past must fail",
    );
  });
});

test("p1-03: RLS isolation — each org sees only its own carts and checkouts, unset sees nothing", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  await asOrg(ctx.app, orgA, (c) => insertCheckoutChain(c, orgA, "orga"));
  await asOrg(ctx.app, orgB, (c) => insertCheckoutChain(c, orgB, "orgb"));
  for (const [orgId, label] of [[orgA, "orga"], [orgB, "orgb"]]) {
    const counts = await asOrg(ctx.app, orgId, async (client) => {
      const out = {};
      for (const t of TABLES) {
        const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
        out[t] = rows[0].n;
      }
      return out;
    });
    assert.equal(counts.carts, 1, `${label} sees 1 cart`);
    assert.equal(counts.cart_items, 2, `${label} sees 2 cart items`);
    assert.equal(counts.price_quotes, 2, `${label} sees 2 quotes`);
    assert.equal(counts.checkout_sessions, 1, `${label} sees 1 checkout`);
    assert.equal(counts.checkout_lines, 2, `${label} sees 2 checkout lines`);
  }
  const none = await asOrg(ctx.app, null, async (client) => {
    const out = {};
    for (const t of TABLES) {
      const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
      out[t] = rows[0].n;
    }
    return out;
  });
  for (const t of TABLES) {
    assert.equal(none[t], 0, `unset session must see 0 rows in ${t}`);
  }
});

test("p1-03: Zod rejects bad token hash, negative price, bad quote window, qty 0; total cannot be smuggled in", { skip: !hasDb && skipReason }, () => {
  assert.equal(cartInsertSchema.safeParse({ storeId: randomUUID(), sessionTokenHash: "not-a-hash", currency: "USD", expiresAt: "2026-11-08T00:00:00.000Z" }).success, false);
  assert.equal(cartItemInsertSchema.safeParse({ cartId: randomUUID(), variantId: randomUUID(), quantity: 1, unitPriceMinor: -1, currency: "USD" }).success, false);
  assert.equal(
    priceQuoteInsertSchema.safeParse({ variantId: randomUUID(), unitPriceMinor: 100, currency: "USD", validFrom: "2026-11-08T01:00:00.000Z", validUntil: "2026-11-08T00:00:00.000Z" }).success,
    false,
    "validUntil before validFrom must fail",
  );
  assert.equal(checkoutLineInsertSchema.safeParse({ checkoutId: randomUUID(), variantId: randomUUID(), quoteId: randomUUID(), quantity: 0, unitPriceMinor: 100, currency: "USD" }).success, false);
  // The checkout total is trigger-maintained: validation strips it, so an
  // API caller cannot smuggle a total through the insert schema.
  const parsed = checkoutSessionInsertSchema.safeParse({ cartId: randomUUID(), currency: "USD", expiresAt: "2026-11-08T00:00:00.000Z", totalMinor: 1 });
  assert.equal(parsed.success, true);
  assert.equal("totalMinor" in parsed.data, false);
  assert.equal(cartInsertSchema.safeParse({ storeId: randomUUID(), sessionTokenHash: tokenHash("ok"), currency: "USD", expiresAt: "2026-11-08T00:00:00.000Z" }).success, true);
});
