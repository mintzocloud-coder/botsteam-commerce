import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { renderXlsxWorkbook, renderCsv } from "./exports.mjs";
import { parseSpreadsheet } from "./spreadsheet.mjs";
import {
  catalogTemplate, catalogTemplateSheets, exportCatalog,
  createImportJob, validateImportJob, commitImportJob, rollbackImportJob,
  retryFailedRows, exportFailedRows, getImportJobRows,
} from "./imports.mjs";
import { setPolicy } from "./ai-manager.mjs";
import { checkMarginFloor } from "./ai-budgets.mjs";

// Real-Postgres tests for Master Spec v1.1 §35: Enterprise
// spreadsheet catalog import/export. The wizard is upload →
// dry-run → owner review → commit → rollback. An unknown input is
// a row error, never a guessed value. Cost prices never change
// through a price sheet. A dry-run writes nothing.

let ctx;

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

async function seedStore(orgId, slug, currency = "USD", country = "US") {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`, currency, country],
    );
    const { rows: [supplierRow] } = await c.query(
      "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, 'Test Supplier', 'test') ON CONFLICT (org_id, name) DO NOTHING RETURNING id",
      [orgId],
    );
    const supplierId = supplierRow?.id ?? (await c.query("SELECT id FROM suppliers WHERE org_id = $1 AND name = 'Test Supplier'", [orgId])).rows[0].id;
    const { rows: [sp] } = await c.query(
      "INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'SUP-TEE', 'Test T-Shirt') ON CONFLICT (supplier_id, supplier_sku) DO NOTHING RETURNING id",
      [supplierId],
    );
    const spId = sp?.id ?? (await c.query("SELECT id FROM supplier_products WHERE supplier_id = $1 AND supplier_sku = 'SUP-TEE'", [supplierId])).rows[0].id;
    const supplier = { id: supplierId };
    const supplierProduct = { id: spId };
    return { store, supplier, supplierProduct };
  });
}

function workbook(sheets) {
  return renderXlsxWorkbook(sheets);
}

async function importFile(orgId, storeId, bytes, kind = "upsert", filename = "catalog.xlsx") {
  return runAsOrg(orgId, async (c) => {
    const job = await createImportJob(c, orgId, { storeId, kind, filename, contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", fileBytes: bytes });
    const validated = await validateImportJob(c, orgId, job.id);
    return validated;
  });
}

test("import: template has every canonical sheet with its documented columns", () => {
  const sheets = catalogTemplateSheets();
  const names = sheets.map((s) => s.name);
  for (const required of ["ReadMe", "Products", "Variants", "Prices", "Inventory", "Images", "Collections", "Categories", "SEO", "SupplierOffers", "Translations", "Bundles", "B2BPricing"]) {
    assert.ok(names.includes(required), `template is missing sheet ${required}`);
  }
  const template = catalogTemplate({ format: "xlsx" });
  assert.equal(template.filename, "catalog-template.xlsx");
  const parsed = parseSpreadsheet(template.bytes, { filename: template.filename });
  assert.equal(parsed.sheets.length, sheets.length);
  const csv = catalogTemplate({ format: "csv" });
  assert.equal(csv.filename, "catalog-template.csv");
});

test("import: dry-run + commit across two countries creates the whole catalog", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const us = await seedStore(orgId, "imp-us", "USD", "US");
  const inStore = await seedStore(orgId, "imp-in", "INR", "IN");
  const sheets = [
    { name: "Products", columns: ["handle", "title", "brand", "status"], rows: [
      { handle: "tee", title: "Test Tee", brand: "Acme", status: "active" },
      { handle: "hoodie", title: "Test Hoodie", brand: "Acme", status: "draft" },
    ] },
    { name: "Variants", columns: ["handle", "sku", "weight_grams", "status"], rows: [
      { handle: "tee", sku: "TEE-S", weight_grams: 200, status: "active" },
      { handle: "hoodie", sku: "HOD-M", weight_grams: 400, status: "draft" },
    ] },
    { name: "Prices", columns: ["handle", "sku", "currency", "selling_price", "compare_at_price", "minimum_allowed_price"], rows: [
      { handle: "tee", sku: "TEE-S", currency: "USD", selling_price: 19.99, compare_at_price: 24.99, minimum_allowed_price: 12 },
      { handle: "hoodie", sku: "HOD-M", currency: "USD", selling_price: 39.99, compare_at_price: null, minimum_allowed_price: null },
    ] },
    { name: "Inventory", columns: ["handle", "sku", "supplier_name", "available_quantity", "reserved_quantity", "lead_time_days", "inventory_policy"], rows: [
      { handle: "tee", sku: "TEE-S", supplier_name: "Test Supplier", available_quantity: 50, reserved_quantity: 5, lead_time_days: 3, inventory_policy: "deny_oversell" },
    ] },
    { name: "SEO", columns: ["handle", "locale", "meta_title", "meta_description", "index_policy"], rows: [
      { handle: "tee", locale: "en", meta_title: "Test Tee — Acme", meta_description: "A test tee.", index_policy: "index" },
    ] },
    { name: "Images", columns: ["handle", "source_url", "position", "alt_text", "is_primary"], rows: [
      { handle: "tee", source_url: "https://cdn.example.com/tee.jpg", position: 0, alt_text: "Test tee front", is_primary: true },
    ] },
    { name: "SupplierOffers", columns: ["supplier_name", "supplier_sku", "handle", "sku", "cost_minor", "currency", "is_primary", "moq"], rows: [
      { supplier_name: "Test Supplier", supplier_sku: "SUP-TEE", handle: "tee", sku: "TEE-S", cost_minor: 1000, currency: "USD", is_primary: true, moq: 1 },
    ] },
    { name: "Translations", columns: ["handle", "locale", "field", "value", "status"], rows: [
      { handle: "tee", locale: "hi", field: "name", value: "टेस्ट टी", status: "draft" },
    ] },
  ];
  const { job, manifest } = await importFile(orgId, us.store.id, workbook(sheets));
  assert.equal(job.status, "awaiting_approval");
  assert.equal(manifest.totals.create, 11); // 2 products + 2 variants + 2 prices + inventory + SEO + image + offer + translation
  assert.equal(manifest.totals.invalid, 0);
  assert.deepEqual(manifest.created.brands, ["Acme"]);
  // A dry-run writes nothing.
  const before = await runAsOrg(orgId, async (c) => (await c.query("SELECT count(*)::int AS n FROM products")).rows[0].n);
  assert.equal(before, 0);
  const committed = await runAsOrg(orgId, async (c) => commitImportJob(c, orgId, job.id));
  assert.equal(committed.job.status, "done");
  assert.equal(committed.manifest.applied.rows, 11);
  const after = await runAsOrg(orgId, async (c) => {
    const products = (await c.query("SELECT slug, name FROM products ORDER BY slug")).rows;
    const variants = (await c.query("SELECT sku, price_minor, compare_at_minor, min_price_minor FROM product_variants ORDER BY sku")).rows;
    const inv = (await c.query("SELECT available_quantity, reserved_quantity, inventory_policy FROM inventory_records")).rows;
    const seo = (await c.query("SELECT meta_title FROM seo_overrides")).rows;
    const media = (await c.query("SELECT source_url, is_primary FROM product_media")).rows;
    const offers = (await c.query("SELECT cost_minor, is_primary FROM supplier_offers")).rows;
    const tr = (await c.query("SELECT translated_text FROM translations WHERE field = 'name'")).rows;
    return { products, variants, inv, seo, media, offers, tr };
  });
  assert.deepEqual(after.products.map((p) => p.slug), ["hoodie", "tee"]);
  assert.deepEqual(after.variants, [
    { sku: "HOD-M", price_minor: 3999, compare_at_minor: null, min_price_minor: null },
    { sku: "TEE-S", price_minor: 1999, compare_at_minor: 2499, min_price_minor: 1200 },
  ]);
  assert.deepEqual(after.inv, [{ available_quantity: 50, reserved_quantity: 5, inventory_policy: "deny_oversell" }]);
  assert.deepEqual(after.seo, [{ meta_title: "Test Tee — Acme" }]);
  assert.deepEqual(after.media, [{ source_url: "https://cdn.example.com/tee.jpg", is_primary: true }]);
  assert.deepEqual(after.offers, [{ cost_minor: 1000, is_primary: true }]);
  assert.deepEqual(after.tr, [{ translated_text: "टेस्ट टी" }]);
  // The second store (INR) imports the same file shape with its own
  // currency — the catalog is store-scoped.
  const inSheets = JSON.parse(JSON.stringify(sheets));
  inSheets[2].rows = [
    { handle: "tee", sku: "TEE-S", currency: "INR", selling_price: 1499, compare_at_price: null, minimum_allowed_price: null },
    { handle: "hoodie", sku: "HOD-M", currency: "INR", selling_price: 2999, compare_at_price: null, minimum_allowed_price: null },
  ]; // both variants need a price row — the cross-check refuses a new variant without one
  const inResult = await importFile(orgId, inStore.store.id, workbook(inSheets));
  assert.equal(inResult.manifest.totals.create, 11); // same 11 rows, INR prices
});

test("import: round-trip — export, edit two fields, re-import changes only those two", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "imp-rt");
  await runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, 'tee', 'Test Tee', 'active') RETURNING id", [store.id]);
    await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, 'TEE-S', 1999, 'USD', 'active')", [product.id]);
    await c.query("INSERT INTO seo_overrides (org_id, product_id, locale, meta_title) VALUES ($1, $2, 'en', 'Old title')", [orgId, product.id]);
  });
  const exported = await runAsOrg(orgId, async (c) => exportCatalog(c, orgId, { storeId: store.id, format: "xlsx" }));
  const parsed = parseSpreadsheet(exported.bytes, { filename: "catalog-export.xlsx" });
  const prices = parsed.sheets.find((s) => s.name === "Prices");
  const seo = parsed.sheets.find((s) => s.name === "SEO");
  prices.rows[0].selling_price = 24.99;
  seo.rows[0].meta_title = "New title";
  const edited = renderXlsxWorkbook(parsed.sheets.map((s) => ({ name: s.name, columns: s.columns, rows: s.rows.map((r) => { const { __row, ...rest } = r; return rest; }) })));
  const { job, manifest } = await importFile(orgId, store.id, edited);
  assert.equal(manifest.totals.update, 2);
  // The ReadMe sheet is metadata, not data — it is never counted.
  const dataRows = parsed.sheets.filter((sh) => sh.name !== "ReadMe").reduce((n, sh) => n + sh.rows.length, 0);
  assert.equal(manifest.totals.unchanged, dataRows - 2);
  const committed = await runAsOrg(orgId, async (c) => commitImportJob(c, orgId, job.id));
  assert.equal(committed.job.status, "done");
  const after = await runAsOrg(orgId, async (c) => ({
    price: (await c.query("SELECT price_minor FROM product_variants")).rows[0].price_minor,
    title: (await c.query("SELECT meta_title FROM seo_overrides")).rows[0].meta_title,
    name: (await c.query("SELECT name FROM products")).rows[0].name,
  }));
  assert.equal(after.price, 2499);
  assert.equal(after.title, "New title");
  assert.equal(after.name, "Test Tee"); // untouched
});

test("import: error cases are row errors, never guesses — and good rows still apply", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "imp-err");
  const sheets = [
    { name: "Products", columns: ["handle", "title", "status"], rows: [
      { handle: "tee", title: "Test Tee", status: "active" },
      { handle: "tee", title: "Duplicate Tee", status: "active" },
      { handle: "Bad Handle!", title: "Bad", status: "active" },
    ] },
    { name: "Variants", columns: ["handle", "sku", "status"], rows: [
      { handle: "tee", sku: "TEE-S", status: "active" },
      { handle: "tee", sku: "TEE-M", status: "active" },
    ] },
    { name: "Prices", columns: ["handle", "sku", "currency", "selling_price", "compare_at_price", "minimum_allowed_price"], rows: [
      { handle: "tee", sku: "TEE-S", currency: "XXX", selling_price: 19.99, compare_at_price: null, minimum_allowed_price: null },
      { handle: "tee", sku: "TEE-S", currency: "USD", selling_price: 19.99, compare_at_price: 9.99, minimum_allowed_price: null },
      { handle: "tee", sku: "TEE-S", currency: "USD", selling_price: 19.99, compare_at_price: null, minimum_allowed_price: 25 },
      { handle: "tee", sku: "TEE-M", currency: "USD", selling_price: 19.99, compare_at_price: null, minimum_allowed_price: null },
    ] },
    { name: "Inventory", columns: ["handle", "sku", "available_quantity", "reserved_quantity"], rows: [
      { handle: "tee", sku: "TEE-S", available_quantity: 5, reserved_quantity: 9 },
    ] },
    { name: "Images", columns: ["handle", "source_url"], rows: [
      { handle: "tee", source_url: "http://localhost:8080/tee.jpg" },
      { handle: "tee", source_url: "https://cdn.example.com/tee.pdf" },
    ] },
    { name: "SupplierOffers", columns: ["supplier_name", "handle", "sku", "cost_minor", "currency"], rows: [
      { supplier_name: "No Such Supplier", handle: "tee", sku: "TEE-S", cost_minor: 1000, currency: "USD" },
    ] },
  ];
  const { job, manifest } = await importFile(orgId, store.id, workbook(sheets));
  assert.equal(manifest.totals.invalid, 9);
  assert.equal(manifest.totals.duplicate, 1);
  assert.equal(manifest.totals.create, 3); // the good product + variant + its price (the bad variant has no valid price)
  const committed = await runAsOrg(orgId, async (c) => commitImportJob(c, orgId, job.id));
  assert.equal(committed.job.status, "done");
  const failed = await runAsOrg(orgId, async (c) => getImportJobRows(c, orgId, job.id, { status: "failed" }));
  assert.equal(failed.length, 0); // invalid rows were never actionable — nothing failed at commit
  const failedExport = await runAsOrg(orgId, async (c) => exportFailedRows(c, orgId, job.id).catch((e) => e));
  assert.equal(failedExport.code, "no_failed_rows");
  const counts = await runAsOrg(orgId, async (c) => ({
    products: (await c.query("SELECT count(*)::int AS n FROM products")).rows[0].n,
    variants: (await c.query("SELECT count(*)::int AS n FROM product_variants")).rows[0].n,
  }));
  assert.equal(counts.products, 1);
  assert.equal(counts.variants, 1); // only the good variant landed
});

test("import: rollback deletes created rows and restores updated ones", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "imp-rb");
  const first = await importFile(orgId, store.id, workbook([
    { name: "Products", columns: ["handle", "title", "status"], rows: [{ handle: "tee", title: "Test Tee", status: "active" }] },
    { name: "Variants", columns: ["handle", "sku", "status"], rows: [{ handle: "tee", sku: "TEE-S", status: "active" }] },
    { name: "Prices", columns: ["handle", "sku", "currency", "selling_price"], rows: [{ handle: "tee", sku: "TEE-S", currency: "USD", selling_price: 19.99 }] },
  ]));
  await runAsOrg(orgId, async (c) => commitImportJob(c, orgId, first.job.id));
  const second = await importFile(orgId, store.id, workbook([
    { name: "Products", columns: ["handle", "title", "status"], rows: [
      { handle: "tee", title: "Test Tee", status: "active" },
      { handle: "cap", title: "Test Cap", status: "active" },
    ] },
    { name: "Variants", columns: ["handle", "sku", "status"], rows: [
      { handle: "cap", sku: "CAP-1", status: "active" },
    ] },
    { name: "Prices", columns: ["handle", "sku", "currency", "selling_price"], rows: [
      { handle: "tee", sku: "TEE-S", currency: "USD", selling_price: 24.99 },
      { handle: "cap", sku: "CAP-1", currency: "USD", selling_price: 9.99 },
    ] },
  ]));
  await runAsOrg(orgId, async (c) => commitImportJob(c, orgId, second.job.id));
  const before = await runAsOrg(orgId, async (c) => ({
    price: (await c.query("SELECT price_minor FROM product_variants WHERE sku = 'TEE-S'")).rows[0].price_minor,
    products: (await c.query("SELECT count(*)::int AS n FROM products")).rows[0].n,
  }));
  assert.equal(before.price, 2499);
  assert.equal(before.products, 2);
  const rolled = await runAsOrg(orgId, async (c) => rollbackImportJob(c, orgId, second.job.id));
  assert.equal(rolled.job.status, "rolled_back");
  assert.equal(rolled.manifest.rollback.restored, 1);
  assert.equal(rolled.manifest.rollback.deleted, 2); // the cap product + its variant
  const after = await runAsOrg(orgId, async (c) => ({
    price: (await c.query("SELECT price_minor FROM product_variants WHERE sku = 'TEE-S'")).rows[0].price_minor,
    products: (await c.query("SELECT count(*)::int AS n FROM products")).rows[0].n,
  }));
  assert.equal(after.price, 1999);
  assert.equal(after.products, 1);
});

test("import: the Prices minimum is enforced by the margin-floor check", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store, supplierProduct } = await seedStore(orgId, "imp-floor");
  await runAsOrg(orgId, async (c) => {
    await setPolicy(c, orgId, { authorityMode: "bounded_autonomy", marginFloorBps: 1000 });
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, 'tee', 'Test Tee', 'active') RETURNING id", [store.id]);
    const { rows: [variant] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, min_price_minor, status) VALUES ($1, 'TEE-S', 1999, 'USD', 1500, 'active') RETURNING id", [product.id]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1000, 'USD', true)", [variant.id, supplierProduct.id]);
    const below = await checkMarginFloor(c, orgId, { variantId: variant.id, priceMinor: 1400 });
    assert.equal(below.passes, false);
    assert.equal(below.floorPriceMinor, 1500);
    assert.equal(below.floorSource, "variant_minimum");
    const above = await checkMarginFloor(c, orgId, { variantId: variant.id, priceMinor: 1600 });
    assert.equal(above.passes, true);
  });
});

test("import: CSV import works, and a .xls file is refused", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "imp-csv");
  const csv = renderCsv(["handle", "title", "status"], [{ handle: "tee", title: "CSV Tee", status: "active" }]);
  const { job, manifest } = await runAsOrg(orgId, async (c) => {
    // A CSV has no sheet name — the upload form names the entity.
    const created = await createImportJob(c, orgId, { storeId: store.id, kind: "upsert", filename: "products.csv", contentType: "text/csv", fileBytes: Buffer.from(csv, "utf8"), mapping: { csvSheet: "Products" } });
    return validateImportJob(c, orgId, created.id);
  });
  assert.equal(manifest.totals.create, 1);
  const committed = await runAsOrg(orgId, async (c) => commitImportJob(c, orgId, job.id));
  assert.equal(committed.job.status, "done");
  const xls = await runAsOrg(orgId, async (c) => {
    const created = await createImportJob(c, orgId, { storeId: store.id, kind: "upsert", filename: "old.xls", contentType: "application/vnd.ms-excel", fileBytes: Buffer.from("not excel") });
    return validateImportJob(c, orgId, created.id);
  });
  assert.equal(xls.job.status, "failed");
  assert.equal(xls.manifest.error.code, "legacy_xls_unsupported");
});

test("import: retry re-applies only the failed rows", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "imp-retry");
  const { job } = await importFile(orgId, store.id, workbook([
    { name: "Products", columns: ["handle", "title", "status"], rows: [{ handle: "tee", title: "Test Tee", status: "active" }] },
    { name: "Variants", columns: ["handle", "sku", "status"], rows: [{ handle: "tee", sku: "TEE-S", status: "active" }] },
    { name: "Prices", columns: ["handle", "sku", "currency", "selling_price"], rows: [{ handle: "tee", sku: "TEE-S", currency: "USD", selling_price: 19.99 }] },
  ]));
  await runAsOrg(orgId, async (c) => commitImportJob(c, orgId, job.id));
  // Simulate a partial failure: delete the variant and mark its row
  // failed, then retry — the retry re-validates the whole file and
  // applies only what is missing.
  await runAsOrg(orgId, async (c) => {
    await c.query("DELETE FROM product_variants WHERE sku = 'TEE-S'");
    await c.query("UPDATE import_job_rows SET status = 'failed' WHERE job_id = $1 AND sheet = 'Variants'", [job.id]);
  });
  const retried = await runAsOrg(orgId, async (c) => retryFailedRows(c, orgId, job.id));
  assert.equal(retried.job.status, "done");
  // The variant AND its price are re-applied — the price lives on
  // the variant row, so re-creating the variant re-applies its price.
  assert.equal(retried.manifest.applied.rows, 2);
  const variants = await runAsOrg(orgId, async (c) => (await c.query("SELECT count(*)::int AS n FROM product_variants")).rows[0].n);
  assert.equal(variants, 1);
});

test("import: 5000-product round-trip — export, edit 50 prices, re-import changes only those 50", async () => {
  if (!hasDb) return test.skip(skipReason);
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "imp-5k");
  await runAsOrg(orgId, async (c) => {
    await c.query(
      `INSERT INTO products (store_id, slug, name, status)
       SELECT $1, 'prod-' || g, 'Product ' || g, 'active' FROM generate_series(1, 5000) g`,
      [store.id],
    );
    await c.query(
      `INSERT INTO product_variants (product_id, sku, price_minor, currency, status)
       SELECT id, 'SKU-' || slug, 1999, 'USD', 'active' FROM products WHERE store_id = $1`,
      [store.id],
    );
  });
  const t0 = Date.now();
  const exported = await runAsOrg(orgId, async (c) => exportCatalog(c, orgId, { storeId: store.id, format: "xlsx" }));
  const exportMs = Date.now() - t0;
  const parsed = parseSpreadsheet(exported.bytes, { filename: "catalog-export.xlsx" });
  assert.equal(parsed.sheets.find((s) => s.name === "Products").rows.length, 5000);
  const prices = parsed.sheets.find((s) => s.name === "Prices");
  for (let i = 0; i < 50; i++) prices.rows[i].selling_price = 29.99;
  const edited = renderXlsxWorkbook(parsed.sheets.map((s) => ({ name: s.name, columns: s.columns, rows: s.rows.map((r) => { const { __row, ...rest } = r; return rest; }) })));
  const t1 = Date.now();
  const { job, manifest } = await importFile(orgId, store.id, edited);
  const validateMs = Date.now() - t1;
  assert.equal(manifest.totals.update, 50);
  assert.equal(manifest.totals.invalid, 0);
  const t2 = Date.now();
  const committed = await runAsOrg(orgId, async (c) => commitImportJob(c, orgId, job.id, { confirmedRisky: true }));
  const commitMs = Date.now() - t2;
  assert.equal(committed.job.status, "done");
  assert.equal(committed.manifest.applied.rows, 50);
  const changed = await runAsOrg(orgId, async (c) => (await c.query("SELECT count(*)::int AS n FROM product_variants WHERE price_minor = 2999")).rows[0].n);
  assert.equal(changed, 50);
  console.log(`5000-row benchmark: export ${exportMs}ms, validate ${validateMs}ms, commit ${commitMs}ms`);
});
