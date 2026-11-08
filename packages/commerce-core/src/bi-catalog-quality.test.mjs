import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  DIMENSION_WEIGHTS,
  TOTAL_WEIGHT,
  scoreProduct,
  scoreCatalog,
  listCatalogScores,
  getProductScore,
} from "./bi-catalog-quality.mjs";

// Wave 0061 Catalog Quality Scoring — real-Postgres tests.
//
// Dimension weights (documented in bi-catalog-quality.mjs, must
// sum to 100): title 15, images 20, variants 20, seo 15, brand 10,
// primaryOffer 10, collection 10, importValidation 0 (informational
// only — it never moves the 0–100 score), attributes 0 (informational
// only — PIM wave 0064; never moves the score either).
import {
  createAttributeSet,
  transitionAttributeSet,
  createAttribute,
  setAttributeValue,
} from "./pim.mjs";

let ctx;
const today = new Date().toISOString().slice(0, 10);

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

async function seedOrg(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query(
      "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
      [orgId, `${slug}-brand`, `${slug} Brand`],
    );
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', 'active') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { store, brand };
  });
}

// options: description, brandId (null = none), images, seo, variant,
// inventory, primaryOffer, collection. Everything on by default;
// pass false to leave a gap out.
async function seedProduct(orgId, store, slug, opts = {}) {
  const {
    description = "A fine widget, fully described.",
    brandId = undefined, // undefined = use store brand; null = no brand
    images = 2,
    seo = true,
    variant = true,
    inventory = true,
    primaryOffer = true,
    collection = true,
  } = opts;
  return runAsOrg(orgId, async (c) => {
    const { rows: [storeRow] } = await c.query("SELECT brand_id FROM stores WHERE id = $1", [store.id]);
    const productBrandId = brandId === undefined ? storeRow.brand_id : brandId;
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, description, status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id",
      [store.id, productBrandId, slug, `${slug} Widget`, description],
    );
    let variantId = null;
    if (variant) {
      const { rows: [v] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
        [product.id, `${slug}-SKU`],
      );
      variantId = v.id;
      if (inventory) {
        await c.query(
          "INSERT INTO inventory_records (org_id, variant_id, location_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', 10, 0)",
          [orgId, variantId],
        );
      }
      if (primaryOffer) {
        const { rows: [supplier] } = await c.query(
          "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'custom_url') RETURNING id",
          [orgId, `${slug}-supplier`],
        );
        const { rows: [sp] } = await c.query(
          "INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id",
          [supplier.id, `${slug}-SUP-SKU`, `${slug} Supply`],
        );
        await c.query(
          "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary, stock_status) VALUES ($1, $2, 1000, 'USD', true, 'in_stock')",
          [variantId, sp.id],
        );
      }
    }
    for (let i = 0; i < images; i++) {
      await c.query(
        "INSERT INTO product_media (org_id, product_id, source_url, position, is_primary, media_type) VALUES ($1, $2, $3, $4, $5, 'image')",
        [orgId, product.id, `https://example.test/${slug}-${i}.jpg`, i, i === 0],
      );
    }
    if (seo) {
      await c.query(
        "INSERT INTO seo_overrides (org_id, product_id, locale, meta_title, meta_description) VALUES ($1, $2, 'en', $3, $4)",
        [orgId, product.id, `${slug} Widget — Buy Now`, `Buy the ${slug} widget. Fully described.`],
      );
    }
    if (collection) {
      const { rows: [coll] } = await c.query(
        "INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, 'collection', $3, $4, 'published') RETURNING id",
        [orgId, store.id, `${slug}-coll`, `${slug} Collection`],
      );
      await c.query(
        "INSERT INTO collection_products (collection_id, product_id, position) VALUES ($1, $2, 0)",
        [coll.id, product.id],
      );
    }
    return { product, variantId };
  });
}

async function countScoreRows(orgId, productId, date = today) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [{ n }] } = await c.query(
      "SELECT COUNT(*)::int AS n FROM bi_catalog_scores WHERE org_id = $1 AND product_id = $2 AND score_date = $3",
      [orgId, productId, date],
    );
    return n;
  });
}

test("weights sum to 100", () => {
  assert.equal(TOTAL_WEIGHT, 100);
  assert.deepEqual(DIMENSION_WEIGHTS, {
    title: 15,
    images: 20,
    variants: 20,
    seo: 15,
    brand: 10,
    primaryOffer: 10,
    collection: 10,
    importValidation: 0,
    attributes: 0,
  });
});

test("fully-complete product scores 100 with every weighted dimension passed", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "complete");
  const { product } = await seedProduct(orgId, store, "complete-widget");
  const result = await runAsOrg(orgId, (c) => scoreProduct(c, orgId, product.id, { date: today }));
  assert.equal(result.score, 100);
  assert.equal(result.productId, product.id);
  for (const [name, weight] of Object.entries(DIMENSION_WEIGHTS)) {
    if (weight === 0) continue;
    assert.equal(result.dimensions[name].status, "pass", `${name} should pass`);
    assert.equal(result.dimensions[name].points, weight, `${name} points`);
    assert.equal(result.dimensions[name].max, weight, `${name} max`);
    assert.equal(result.dimensions[name].passed, true, `${name} passed`);
  }
  // No import ever ran for this product: the import-validation
  // dimension is unknown (with a named reason), never scored 0.
  assert.equal(result.dimensions.importValidation.status, "unknown");
  assert.match(result.dimensions.importValidation.reason, /no failed import row/);
  assert.equal(result.dimensions.importValidation.points, 0);
  assert.equal(result.dimensions.importValidation.max, 0);
  const stored = await runAsOrg(orgId, (c) => getProductScore(c, orgId, product.id));
  assert.equal(stored.score, 100);
  assert.equal(stored.productId, product.id);
  assert.equal(stored.scoreDate, today);
});

test("product missing images / SEO / primary offer / brand / collection loses exactly those weights", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "gappy");
  // Keeps title (15) + variants (20) = 35. Drops images (20), seo
  // (15), brand (10), primaryOffer (10), collection (10) = 65.
  const { product } = await seedProduct(orgId, store, "gappy-widget", {
    images: 0,
    seo: false,
    brandId: null,
    primaryOffer: false,
    collection: false,
  });
  const result = await runAsOrg(orgId, (c) => scoreProduct(c, orgId, product.id, { date: today }));
  assert.equal(result.score, 35);
  assert.equal(result.dimensions.title.status, "pass");
  assert.equal(result.dimensions.variants.status, "pass");
  for (const [name, weight] of [["images", 20], ["seo", 15], ["brand", 10], ["primaryOffer", 10], ["collection", 10]]) {
    assert.equal(result.dimensions[name].status, "fail", `${name} should fail`);
    assert.equal(result.dimensions[name].points, 0, `${name} points`);
    assert.equal(result.dimensions[name].max, weight, `${name} max`);
    assert.equal(result.dimensions[name].passed, false, `${name} passed`);
  }
});

test("variant without a stock record fails the variants dimension", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "nostock");
  const { product } = await seedProduct(orgId, store, "nostock-widget", { inventory: false });
  const result = await runAsOrg(orgId, (c) => scoreProduct(c, orgId, product.id, { date: today }));
  // Loses only the variants weight (20): everything else is complete.
  assert.equal(result.score, 80);
  assert.equal(result.dimensions.variants.status, "fail");
  assert.deepEqual(result.dimensions.variants.details.incompleteVariants.length, 1);
});

test("re-scoring the same product on the same day upserts to exactly one row", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "rescore");
  const { product } = await seedProduct(orgId, store, "rescore-widget", { images: 0 });
  const first = await runAsOrg(orgId, (c) => scoreProduct(c, orgId, product.id, { date: today }));
  assert.equal(first.score, 80);
  assert.equal(await countScoreRows(orgId, product.id), 1);
  // Improve the product, re-score: still one row, new score.
  await runAsOrg(orgId, async (c) => {
    await c.query(
      "INSERT INTO product_media (org_id, product_id, source_url, position, is_primary, media_type) VALUES ($1, $2, 'https://example.test/a.jpg', 0, true, 'image'), ($1, $2, 'https://example.test/b.jpg', 1, false, 'image')",
      [orgId, product.id],
    );
  });
  const second = await runAsOrg(orgId, (c) => scoreProduct(c, orgId, product.id, { date: today }));
  assert.equal(second.score, 100);
  assert.equal(await countScoreRows(orgId, product.id), 1);
});

test("scoreCatalog returns worst-first ordering and the average", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "catalog");
  const complete = await seedProduct(orgId, store, "cat-complete", {});
  const gappy = await seedProduct(orgId, store, "cat-gappy", {
    images: 0, seo: false, brandId: null, primaryOffer: false, collection: false,
  });
  const mid = await seedProduct(orgId, store, "cat-mid", { images: 0 });
  const result = await runAsOrg(orgId, (c) => scoreCatalog(c, orgId, { storeId: store.id, date: today }));
  assert.equal(result.scored, 3);
  assert.equal(result.averageScore, Math.round((100 + 35 + 80) / 3));
  assert.deepEqual(
    result.worst.map((r) => r.productId),
    [gappy.product.id, mid.product.id, complete.product.id],
  );
  assert.deepEqual(result.worst.map((r) => r.score), [35, 80, 100]);
  // listCatalogScores worst-first agrees with the recompute order.
  const listed = await runAsOrg(orgId, (c) => listCatalogScores(c, orgId, { storeId: store.id, date: today, worstFirst: true }));
  assert.deepEqual(listed.map((r) => r.score), [35, 80, 100]);
  const listedNewest = await runAsOrg(orgId, (c) => listCatalogScores(c, orgId, { storeId: store.id, date: today }));
  assert.equal(listedNewest.length, 3);
});

test("cross-org isolation: another org's scores are invisible", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgA = randomUUID();
  const orgB = randomUUID();
  const { store: storeA } = await seedOrg(orgA, "iso-a");
  const { store: storeB } = await seedOrg(orgB, "iso-b");
  const prodA = await seedProduct(orgA, storeA, "iso-a-widget", {});
  const prodB = await seedProduct(orgB, storeB, "iso-b-widget", {});
  await runAsOrg(orgA, (c) => scoreProduct(c, orgA, prodA.product.id, { date: today }));
  await runAsOrg(orgB, (c) => scoreProduct(c, orgB, prodB.product.id, { date: today }));
  // Org A cannot see org B's product score at all.
  assert.equal(await runAsOrg(orgA, (c) => getProductScore(c, orgA, prodB.product.id)), null);
  const listedA = await runAsOrg(orgA, (c) => listCatalogScores(c, orgA, { date: today }));
  assert.deepEqual(listedA.map((r) => r.productId), [prodA.product.id]);
  // And scoring org B's product as org A fails (no leak, no score).
  await assert.rejects(
    runAsOrg(orgA, (c) => scoreProduct(c, orgA, prodB.product.id, { date: today })),
    (err) => err.code === "product_not_found",
  );
});

test("failed import row for the product flips importValidation to fail (weight still 0)", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "impfail");
  const { product } = await seedProduct(orgId, store, "impfail-widget", {});
  await runAsOrg(orgId, async (c) => {
    const { rows: [job] } = await c.query(
      `INSERT INTO import_jobs (org_id, store_id, kind, status, filename, content_type, file_bytes, file_sha256, idempotency_key)
       VALUES ($1, $2, 'upsert', 'failed', 'catalog.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', $3, $4, $5) RETURNING id`,
      [orgId, store.id, Buffer.from("x"), "a".repeat(64), `impfail-${randomUUID()}`],
    );
    await c.query(
      `INSERT INTO import_job_rows (job_id, sheet, row_number, raw, action, status, error)
       VALUES ($1, 'Products', 2, $2::jsonb, 'invalid', 'failed', $3::jsonb)`,
      [job.id, JSON.stringify({ product_id: product.id, handle: "impfail-widget", title: "" }), JSON.stringify([{ column: "title", message: "title is required" }])],
    );
  });
  const result = await runAsOrg(orgId, (c) => scoreProduct(c, orgId, product.id, { date: today }));
  assert.equal(result.score, 100, "importValidation carries weight 0 — the score is untouched");
  assert.equal(result.dimensions.importValidation.status, "fail");
  assert.equal(result.dimensions.importValidation.details.sheet, "Products");
  assert.equal(result.dimensions.importValidation.details.rowNumber, 2);
});

test("attributes dimension passes when all required attributes of active sets have values (weight still 0)", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "attrpass");
  const { product } = await seedProduct(orgId, store, "attrpass-widget", {});
  const set = await runAsOrg(orgId, (c) =>
    createAttributeSet(c, orgId, { storeId: store.id, name: "Attr pass set" }));
  await runAsOrg(orgId, (c) => transitionAttributeSet(c, orgId, set.id, "active"));
  const color = await runAsOrg(orgId, (c) =>
    createAttribute(c, orgId, { storeId: store.id, attributeSetId: set.id, key: "color", label: "Color", valueType: "text", required: true }));
  const chest = await runAsOrg(orgId, (c) =>
    createAttribute(c, orgId, { storeId: store.id, attributeSetId: set.id, key: "chest_cm", label: "Chest (cm)", valueType: "number", required: true }));
  await runAsOrg(orgId, (c) =>
    createAttribute(c, orgId, { storeId: store.id, attributeSetId: set.id, key: "size", label: "Size", valueType: "enum", enumOptions: ["S", "M", "L"], required: false }));
  await runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: color.id, value: "Red" }));
  await runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: chest.id, value: 102 }));
  const result = await runAsOrg(orgId, (c) => scoreProduct(c, orgId, product.id, { date: today }));
  assert.equal(result.score, 100, "attributes carries weight 0 — the score is untouched");
  assert.equal(result.dimensions.attributes.status, "pass");
  assert.equal(result.dimensions.attributes.points, 0);
  assert.equal(result.dimensions.attributes.max, 0);
  assert.deepEqual(result.dimensions.attributes.details.requiredAttributes, ["chest_cm", "color"]);
  assert.deepEqual(result.dimensions.attributes.details.missingAttributes, []);
});

test("attributes dimension fails when a required attribute is missing; unknown with no active set", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "attrfail");
  const { product } = await seedProduct(orgId, store, "attrfail-widget", {});
  // No attribute set at all: unknown, with a named reason.
  const before = await runAsOrg(orgId, (c) => scoreProduct(c, orgId, product.id, { date: today }));
  assert.equal(before.dimensions.attributes.status, "unknown");
  assert.match(before.dimensions.attributes.reason, /no active attribute set/);
  assert.equal(before.score, 100);
  // Active set with two required attributes; value only one of them.
  const set = await runAsOrg(orgId, (c) =>
    createAttributeSet(c, orgId, { storeId: store.id, name: "Attr fail set" }));
  await runAsOrg(orgId, (c) => transitionAttributeSet(c, orgId, set.id, "active"));
  const color = await runAsOrg(orgId, (c) =>
    createAttribute(c, orgId, { storeId: store.id, attributeSetId: set.id, key: "color", label: "Color", valueType: "text", required: true }));
  await runAsOrg(orgId, (c) =>
    createAttribute(c, orgId, { storeId: store.id, attributeSetId: set.id, key: "chest_cm", label: "Chest (cm)", valueType: "number", required: true }));
  await runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: color.id, value: "Red" }));
  const result = await runAsOrg(orgId, (c) => scoreProduct(c, orgId, product.id, { date: today }));
  assert.equal(result.score, 100, "attributes carries weight 0 — a fail moves nothing");
  assert.equal(result.dimensions.attributes.status, "fail");
  assert.deepEqual(result.dimensions.attributes.details.missingAttributes, ["chest_cm"]);
  // A DRAFT set does not count: archiving the active set returns the
  // dimension to unknown.
  await runAsOrg(orgId, (c) => transitionAttributeSet(c, orgId, set.id, "archived"));
  const after = await runAsOrg(orgId, (c) => scoreProduct(c, orgId, product.id, { date: today }));
  assert.equal(after.dimensions.attributes.status, "unknown");
});

test("getProductScore returns null when never scored; errors carry codes", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "never");
  const { product } = await seedProduct(orgId, store, "never-widget", {});
  assert.equal(await runAsOrg(orgId, (c) => getProductScore(c, orgId, product.id)), null);
  await assert.rejects(
    runAsOrg(orgId, (c) => scoreProduct(c, orgId, randomUUID(), { date: today })),
    (err) => err.code === "product_not_found",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => scoreProduct(c, orgId, product.id, { date: "not-a-date" })),
    (err) => err.code === "invalid_date",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => scoreCatalog(c, orgId, { storeId: randomUUID(), date: today })),
    (err) => err.code === "store_not_found",
  );
});

test("empty store scores zero products with a null average", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "empty");
  const result = await runAsOrg(orgId, (c) => scoreCatalog(c, orgId, { storeId: store.id, date: today }));
  assert.deepEqual(result, { scored: 0, averageScore: null, worst: [] });
});
