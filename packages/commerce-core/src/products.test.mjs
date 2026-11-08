import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  createDrizzle,
  products,
  productVariants,
  productOptions,
  productOptionValues,
  variantOptionValues,
  suppliers,
  supplierProducts,
  supplierOffers,
  productInsertSchema,
  variantInsertSchema,
  supplierInsertSchema,
  supplierProductInsertSchema,
  supplierOfferInsertSchema,
} from "./index.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";

// Real-Postgres tests for P1-02. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
// Test files run serially (root test script: --test-concurrency=1) because
// every file resets the same disposable database.

const TABLES = [
  "variant_option_values",
  "product_option_values",
  "product_options",
  "supplier_offers",
  "supplier_products",
  "suppliers",
  "product_variants",
  "products",
];
const EXPECTED_COLUMNS = {
  suppliers: ["id", "org_id", "name", "adapter", "status", "created_at", "updated_at"],
  supplier_products: ["id", "supplier_id", "supplier_sku", "title", "status", "created_at", "updated_at"],
  products: ["id", "store_id", "brand_id", "slug", "name", "description", "status", "created_at", "updated_at", "hs_code", "country_of_origin", "search_vector", "product_kind"],
  product_variants: ["id", "product_id", "sku", "title", "price_minor", "currency", "compare_at_minor", "weight_grams", "status", "created_at", "updated_at", "min_price_minor", "availability_kind", "available_from"],
  product_options: ["id", "product_id", "name", "position", "created_at", "updated_at"],
  product_option_values: ["id", "option_id", "value", "position", "created_at", "updated_at"],
  variant_option_values: ["variant_id", "option_value_id", "created_at"],
  supplier_offers: ["id", "variant_id", "supplier_product_id", "cost_minor", "currency", "lead_time_days", "moq", "stock_status", "is_primary", "created_at", "updated_at"],
};

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

/** Insert org + brand + store for `orgId` (already inside an asOrg tx). */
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

/** Full product chain for one org: product + Size option (S/M) + 2 variants + CJ supplier + offer. */
async function insertProductChain(client, orgId, slug) {
  const { brandId, storeId } = await insertStore(client, orgId, slug);
  const productId = randomUUID();
  await client.query("INSERT INTO products (id, store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, $5, 'active')", [
    productId, storeId, brandId, `${slug}-tee`, `${slug} Tee`,
  ]);
  const optionId = randomUUID();
  await client.query("INSERT INTO product_options (id, product_id, name, position) VALUES ($1, $2, 'Size', 0)", [optionId, productId]);
  const valueS = randomUUID();
  const valueM = randomUUID();
  await client.query("INSERT INTO product_option_values (id, option_id, value, position) VALUES ($1, $2, 'S', 0), ($3, $2, 'M', 1)", [valueS, optionId, valueM]);
  const variantS = randomUUID();
  const variantM = randomUUID();
  await client.query(
    "INSERT INTO product_variants (id, product_id, sku, title, price_minor, currency, status) VALUES ($1, $2, $3, 'Tee S', 1999, 'USD', 'active'), ($4, $2, $5, 'Tee M', 1999, 'USD', 'active')",
    [variantS, productId, `${slug}-TEE-S`, variantM, `${slug}-TEE-M`],
  );
  await client.query("INSERT INTO variant_option_values (variant_id, option_value_id) VALUES ($1, $2), ($3, $4)", [variantS, valueS, variantM, valueM]);
  const supplierId = randomUUID();
  await client.query("INSERT INTO suppliers (id, org_id, name, adapter) VALUES ($1, $2, $3, 'cj')", [supplierId, orgId, `${slug}-cj`]);
  const supplierProductId = randomUUID();
  await client.query("INSERT INTO supplier_products (id, supplier_id, supplier_sku, title) VALUES ($1, $2, 'CJ-TEE-001', 'CJ Tee')", [
    supplierProductId, supplierId,
  ]);
  await client.query(
    "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, moq, stock_status, is_primary) VALUES ($1, $2, 899, 'USD', 7, 1, 'in_stock', true)",
    [variantS, supplierProductId],
  );
  return { brandId, storeId, productId, variantS, variantM, supplierId, supplierProductId };
}

test("p1-02: migration creates all tables with the expected columns (drift check)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 8, "all 8 tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
});

test("p1-02: RLS is enabled AND forced on all 8 tables", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rows.length, 8);
  for (const row of rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
});

test("p1-02: one org_isolation policy per table + primary-offer index exist", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TABLES],
  );
  assert.equal(rows.length, 8, "org_isolation policy on every table");
  const idx = await ctx.app.query("SELECT indexname FROM pg_indexes WHERE indexname = 'supplier_offers_one_primary_per_variant'");
  assert.equal(idx.rows.length, 1, "partial unique index for one primary offer per variant");
});

test("p1-02: full product chain inserts via Drizzle and reads back with joins", { skip: !hasDb && skipReason }, async () => {
  const db = createDrizzle(ctx.app);
  const orgId = randomUUID();
  const ids = await asOrg(ctx.app, orgId, (c) => insertProductChain(c, orgId, "drizzle"));
  // Price is stored as integer minor units — 1999 means $19.99, never a float.
  const variants = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query(
      "SELECT v.sku, v.price_minor, v.currency, o.cost_minor, o.is_primary FROM product_variants v JOIN supplier_offers o ON o.variant_id = v.id WHERE v.id = $1",
      [ids.variantS],
    );
    return rows;
  });
  assert.equal(variants.length, 1);
  assert.equal(variants[0].sku, "drizzle-TEE-S");
  assert.equal(variants[0].price_minor, 1999);
  assert.equal(typeof variants[0].price_minor, "number");
  assert.equal(variants[0].cost_minor, 899);
  assert.equal(variants[0].is_primary, true);
  // Drizzle typed read of the product + its variants (inside a tx with
  // app.org_id set — a pool query outside the tx would see nothing, by RLS).
  const read = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.org_id', ${orgId}, true)`);
    const [p] = await tx.select().from(products).where(sql`id = ${ids.productId}`);
    const vs = await tx.select().from(productVariants).where(sql`product_id = ${ids.productId}`);
    const [o] = await tx.select().from(supplierOffers).where(sql`variant_id = ${ids.variantS}`);
    return { p, vs, o };
  });
  assert.equal(read.p.slug, "drizzle-tee");
  assert.equal(read.vs.length, 2);
  assert.equal(read.o.moq, 1);
  assert.equal(read.o.stockStatus, "in_stock");
});

test("p1-02: constraints enforced — dup SKU, negative price, second primary offer, bad FK, dup supplier", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await asOrg(ctx.app, orgId, (c) => insertProductChain(c, orgId, "constraint"));
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO product_variants (product_id, sku, price_minor, currency) VALUES ($1, $2, 100, 'USD')", [
        ids.productId, "constraint-TEE-S",
      ]),
      /duplicate key/,
      "duplicate (product_id, sku) must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO product_variants (product_id, sku, price_minor, currency) VALUES ($1, $2, -5, 'USD')", [
        ids.productId, "neg-price",
      ]),
      /violates check constraint/,
      "negative price_minor must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query(
        "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 700, 'USD', true)",
        [ids.variantS, ids.supplierProductId],
      ),
      /duplicate key/,
      "second primary offer for one variant must fail (also violates the unique variant+supplier_product)",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query(
        "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency) VALUES ($1, $2, 700, 'USD')",
        [ids.variantS, randomUUID()],
      ),
      /violates foreign key/,
      "unknown supplier_product_id must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'cj')", [orgId, "constraint-cj"]),
      /duplicate key/,
      "duplicate (org_id, name) supplier must fail",
    );
  });
});

test("p1-02: RLS isolation — each org sees only its own catalog, unset sees nothing", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  await asOrg(ctx.app, orgA, (c) => insertProductChain(c, orgA, "orga"));
  await asOrg(ctx.app, orgB, (c) => insertProductChain(c, orgB, "orgb"));
  for (const [orgId, label] of [[orgA, "orga"], [orgB, "orgb"]]) {
    const counts = await asOrg(ctx.app, orgId, async (client) => {
      const out = {};
      for (const t of TABLES) {
        const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
        out[t] = rows[0].n;
      }
      return out;
    });
    assert.equal(counts.products, 1, `${label} sees 1 product`);
    assert.equal(counts.product_variants, 2, `${label} sees 2 variants`);
    assert.equal(counts.suppliers, 1, `${label} sees 1 supplier`);
    assert.equal(counts.supplier_offers, 1, `${label} sees 1 offer`);
    assert.equal(counts.product_options, 1, `${label} sees 1 option`);
    assert.equal(counts.product_option_values, 2, `${label} sees 2 option values`);
    assert.equal(counts.variant_option_values, 2, `${label} sees 2 variant-option links`);
    assert.equal(counts.supplier_products, 1, `${label} sees 1 supplier product`);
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

test("p1-02: Zod rejects float money, negative cost, bad adapter, moq 0", { skip: !hasDb && skipReason }, () => {
  assert.equal(variantInsertSchema.safeParse({ productId: randomUUID(), sku: "S1", priceMinor: 10.5, currency: "USD" }).success, false, "float price is an error, not a rounding decision");
  assert.equal(variantInsertSchema.safeParse({ productId: randomUUID(), sku: "S1", priceMinor: -1, currency: "USD" }).success, false);
  assert.equal(variantInsertSchema.safeParse({ productId: randomUUID(), sku: "S1", priceMinor: 1999, currency: "usd" }).success, false);
  assert.equal(supplierInsertSchema.safeParse({ orgId: randomUUID(), name: "X", adapter: "shopify" }).success, false, "shopify is not a supplier adapter here");
  assert.equal(supplierOfferInsertSchema.safeParse({ variantId: randomUUID(), supplierProductId: randomUUID(), costMinor: 100, currency: "USD", moq: 0 }).success, false);
  assert.equal(supplierOfferInsertSchema.safeParse({ variantId: randomUUID(), supplierProductId: randomUUID(), costMinor: -1, currency: "USD" }).success, false);
  assert.equal(productInsertSchema.safeParse({ storeId: randomUUID(), slug: "ok-slug", name: "Tee" }).success, true);
  assert.equal(supplierProductInsertSchema.safeParse({ supplierId: randomUUID(), supplierSku: "CJ-1", title: "Tee" }).success, true);
});
