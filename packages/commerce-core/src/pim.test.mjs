// Real-Postgres tests for the Wave 0064 PIM engine:
// taxonomy + attribute sets / attributes / values, enrichment
// drafts, bulk edits, and channel mappings.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_0064_pim
//
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  createTaxonomyNode,
  getTaxonomyNode,
  listTaxonomyTree,
  createAttributeSet,
  transitionAttributeSet,
  listAttributeSets,
  createAttribute,
  listAttributes,
  setAttributeValue,
  getProductAttributes,
  deleteAttributeValue,
  suggestAttributeValues,
  draftEnrichment,
  approveEnrichment,
  rejectEnrichment,
  applyEnrichment,
  createBulkEdit,
  applyBulkEdit,
  cancelBulkEdit,
  setChannelMapping,
  getChannelMapping,
} from "./pim.mjs";

const PIM_TABLES = [
  "pim_taxonomy_nodes",
  "pim_attribute_sets",
  "pim_attributes",
  "pim_attribute_values",
  "pim_enrichments",
  "pim_bulk_edits",
  "pim_channel_mappings",
];

const EXPECTED_COLUMNS = {
  pim_taxonomy_nodes: ["id", "org_id", "store_id", "parent_id", "kind", "name", "slug", "depth", "created_at", "updated_at"],
  pim_attribute_sets: ["id", "org_id", "store_id", "taxonomy_node_id", "name", "status", "created_at", "updated_at"],
  pim_attributes: ["id", "org_id", "store_id", "attribute_set_id", "key", "label", "value_type", "enum_options", "required", "created_at", "updated_at"],
  pim_attribute_values: ["id", "org_id", "store_id", "product_id", "variant_id", "attribute_id", "value", "created_at", "updated_at"],
  pim_enrichments: ["id", "org_id", "store_id", "product_id", "attribute_id", "drafted_value", "source", "status", "reviewed_by", "created_at", "updated_at"],
  pim_bulk_edits: ["id", "org_id", "store_id", "rows", "status", "applied_by", "created_at", "updated_at"],
  pim_channel_mappings: ["id", "org_id", "store_id", "channel", "mappings", "created_at", "updated_at"],
};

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

async function seedOrgStore(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query(
      "INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING",
      [orgId, slug, `${slug} Org`],
    );
    const { rows: [brand] } = await c.query(
      "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
      [orgId, `${slug}-brand`, `${slug} Brand`],
    );
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', 'active') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { brand, store };
  });
}

async function seedProduct(orgId, store, slug, { brandId = null } = {}) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, description, status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id",
      [store.id, brandId, slug, `${slug} Widget`, `${slug} description`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-SKU`],
    );
    return { product, variant };
  });
}

// A store with one taxonomy node, one ACTIVE attribute set, and the
// typed attributes the loop tests share. Returns the ids.
async function seedPim(orgId, store, slug) {
  const node = await runAsOrg(orgId, (c) =>
    createTaxonomyNode(c, orgId, { storeId: store.id, kind: "category", name: "Apparel", slug: `${slug}-apparel` }));
  const set = await runAsOrg(orgId, (c) =>
    createAttributeSet(c, orgId, { storeId: store.id, taxonomyNodeId: node.id, name: "Apparel attrs" }));
  await runAsOrg(orgId, (c) => transitionAttributeSet(c, orgId, set.id, "active"));
  const attrs = {};
  const defs = [
    { key: "color", label: "Color", valueType: "text", required: true },
    { key: "chest_cm", label: "Chest (cm)", valueType: "number", required: true },
    { key: "is_organic", label: "Organic", valueType: "boolean", required: false },
    { key: "size", label: "Size", valueType: "enum", enumOptions: ["S", "M", "L"], required: false },
    { key: "launch_date", label: "Launch date", valueType: "date", required: false },
  ];
  for (const def of defs) {
    attrs[def.key] = await runAsOrg(orgId, (c) =>
      createAttribute(c, orgId, { storeId: store.id, attributeSetId: set.id, ...def }));
  }
  return { node, set, attrs };
}

test("pim: migration 0064 creates the 7 PIM tables with RLS forced + org_isolation policies (state total 841)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [PIM_TABLES],
  );
  assert.equal(rows.length, 7, "all 7 PIM tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
  const rls = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [PIM_TABLES],
  );
  assert.equal(rls.rows.length, 7);
  for (const row of rls.rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
  const policies = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [PIM_TABLES],
  );
  assert.equal(policies.rows.length, 7, "org_isolation policy on every PIM table");
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "541 + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("pim: taxonomy nodes nest with computed depth; bad slug/kind/duplicate refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrgStore(orgId, "tax");
  const root = await runAsOrg(orgId, (c) =>
    createTaxonomyNode(c, orgId, { storeId: store.id, kind: "category", name: "Apparel", slug: "tax-apparel" }));
  assert.equal(root.depth, 0);
  assert.equal(root.parentId, null);
  const child = await runAsOrg(orgId, (c) =>
    createTaxonomyNode(c, orgId, { storeId: store.id, parentId: root.id, kind: "group", name: "Shirts", slug: "tax-shirts" }));
  assert.equal(child.depth, 1);
  assert.equal(child.parentId, root.id);
  const grandchild = await runAsOrg(orgId, (c) =>
    createTaxonomyNode(c, orgId, { storeId: store.id, parentId: child.id, kind: "category", name: "Tees", slug: "tax-tees" }));
  assert.equal(grandchild.depth, 2);
  const tree = await runAsOrg(orgId, (c) => listTaxonomyTree(c, orgId, store.id));
  assert.equal(tree.length, 1);
  assert.equal(tree[0].slug, "tax-apparel");
  assert.equal(tree[0].children.length, 1);
  assert.equal(tree[0].children[0].slug, "tax-shirts");
  assert.equal(tree[0].children[0].children.length, 1);
  assert.equal(tree[0].children[0].children[0].slug, "tax-tees");
  assert.equal((await runAsOrg(orgId, (c) => getTaxonomyNode(c, orgId, child.id))).slug, "tax-shirts");
  // Bad slug / bad kind / duplicate slug under the same parent.
  await assert.rejects(
    runAsOrg(orgId, (c) => createTaxonomyNode(c, orgId, { storeId: store.id, kind: "category", name: "Bad", slug: "Bad Slug!" })),
    (err) => err.code === "invalid_slug",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createTaxonomyNode(c, orgId, { storeId: store.id, kind: "aisle", name: "Bad", slug: "tax-bad" })),
    (err) => err.code === "invalid_taxonomy_kind",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createTaxonomyNode(c, orgId, { storeId: store.id, parentId: root.id, kind: "group", name: "Again", slug: "tax-shirts" })),
    (err) => err.code === "duplicate_taxonomy_slug",
  );
  // Unknown parent / unknown store.
  await assert.rejects(
    runAsOrg(orgId, (c) => createTaxonomyNode(c, orgId, { storeId: store.id, parentId: randomUUID(), kind: "group", name: "Orphan", slug: "tax-orphan" })),
    (err) => err.code === "taxonomy_node_not_found",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => listTaxonomyTree(c, orgId, randomUUID())),
    (err) => err.code === "store_not_found",
  );
});

test("pim: attribute sets walk draft->active->archived; attributes enforce key and enum rules", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrgStore(orgId, "sets");
  const node = await runAsOrg(orgId, (c) =>
    createTaxonomyNode(c, orgId, { storeId: store.id, kind: "category", name: "Gear", slug: "sets-gear" }));
  const set = await runAsOrg(orgId, (c) =>
    createAttributeSet(c, orgId, { storeId: store.id, taxonomyNodeId: node.id, name: "Gear attrs" }));
  assert.equal(set.status, "draft");
  // draft -> archived is not an edge: only draft -> active.
  await assert.rejects(
    runAsOrg(orgId, (c) => transitionAttributeSet(c, orgId, set.id, "archived")),
    (err) => err.code === "invalid_transition",
  );
  const active = await runAsOrg(orgId, (c) => transitionAttributeSet(c, orgId, set.id, "active"));
  assert.equal(active.status, "active");
  const archived = await runAsOrg(orgId, (c) => transitionAttributeSet(c, orgId, set.id, "archived"));
  assert.equal(archived.status, "archived");
  await assert.rejects(
    runAsOrg(orgId, (c) => transitionAttributeSet(c, orgId, randomUUID(), "active")),
    (err) => err.code === "attribute_set_not_found",
  );
  const sets = await runAsOrg(orgId, (c) => listAttributeSets(c, orgId, store.id));
  assert.equal(sets.length, 1);
  assert.equal(sets[0].status, "archived");

  // Attribute rules on a fresh set.
  const set2 = await runAsOrg(orgId, (c) =>
    createAttributeSet(c, orgId, { storeId: store.id, name: "Second set" }));
  assert.equal(set2.taxonomyNodeId, null, "a set may bind to the whole store");
  const text = await runAsOrg(orgId, (c) =>
    createAttribute(c, orgId, { storeId: store.id, attributeSetId: set2.id, key: "material", label: "Material", valueType: "text" }));
  assert.equal(text.enumOptions, null);
  assert.equal(text.required, false);
  await assert.rejects(
    runAsOrg(orgId, (c) => createAttribute(c, orgId, { storeId: store.id, attributeSetId: set2.id, key: "Bad Key", label: "Bad", valueType: "text" })),
    (err) => err.code === "invalid_attribute_key",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createAttribute(c, orgId, { storeId: store.id, attributeSetId: set2.id, key: "size", label: "Size", valueType: "enum" })),
    (err) => err.code === "invalid_enum_options",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createAttribute(c, orgId, { storeId: store.id, attributeSetId: set2.id, key: "size", label: "Size", valueType: "enum", enumOptions: [] })),
    (err) => err.code === "invalid_enum_options",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createAttribute(c, orgId, { storeId: store.id, attributeSetId: set2.id, key: "color", label: "Color", valueType: "text", enumOptions: ["red"] })),
    (err) => err.code === "invalid_enum_options",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createAttribute(c, orgId, { storeId: store.id, attributeSetId: set2.id, key: "material", label: "Again", valueType: "text" })),
    (err) => err.code === "duplicate_attribute_key",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createAttribute(c, orgId, { storeId: store.id, attributeSetId: set2.id, key: "weight", label: "Weight", valueType: "grams" })),
    (err) => err.code === "invalid_value_type",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createAttribute(c, orgId, { storeId: store.id, attributeSetId: randomUUID(), key: "x", label: "X", valueType: "text" })),
    (err) => err.code === "attribute_set_not_found",
  );
  const listed = await runAsOrg(orgId, (c) => listAttributes(c, orgId, set2.id));
  assert.deepEqual(listed.map((a) => a.key), ["material"]);
});

test("pim: typed values set at product and variant level; bad types refused; re-set upserts, never duplicates", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrgStore(orgId, "vals");
  const { product, variant } = await seedProduct(orgId, store, "vals-widget");
  const { attrs } = await seedPim(orgId, store, "vals");

  const color = await runAsOrg(orgId, (c) =>
    setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: attrs.color.id, value: "Red" }));
  assert.equal(color.value, "Red");
  assert.equal(color.variantId, null);
  const size = await runAsOrg(orgId, (c) =>
    setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, variantId: variant.id, attributeId: attrs.size.id, value: "M" }));
  assert.equal(size.value, "M");
  assert.equal(size.variantId, variant.id);
  // Re-setting the same product-level value upserts: still one row.
  const colorAgain = await runAsOrg(orgId, (c) =>
    setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: attrs.color.id, value: "Blue" }));
  assert.equal(colorAgain.id, color.id, "upsert keeps the same row — the partial-unique key refuses a duplicate");
  assert.equal(colorAgain.value, "Blue");
  const all = await runAsOrg(orgId, (c) => getProductAttributes(c, orgId, product.id));
  assert.equal(all.length, 2);
  assert.deepEqual(all.map((a) => a.key).sort(), ["color", "size"]);
  assert.equal(all.find((a) => a.key === "size").valueType, "enum");
  assert.deepEqual(all.find((a) => a.key === "size").enumOptions, ["S", "M", "L"]);

  // Bad-type refusals: number given a string, enum given a non-member,
  // boolean given a string, date given a non-date / impossible date.
  await assert.rejects(
    runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: attrs.chest_cm.id, value: "wide" })),
    (err) => err.code === "invalid_attribute_value",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, variantId: variant.id, attributeId: attrs.size.id, value: "XL" })),
    (err) => err.code === "invalid_attribute_value",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: attrs.is_organic.id, value: "yes" })),
    (err) => err.code === "invalid_attribute_value",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: attrs.launch_date.id, value: "08/11/2026" })),
    (err) => err.code === "invalid_attribute_value",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: attrs.launch_date.id, value: "2026-02-30" })),
    (err) => err.code === "invalid_attribute_value",
  );
  // Valid number / boolean / date land.
  await runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: attrs.chest_cm.id, value: 102 }));
  await runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: attrs.is_organic.id, value: true }));
  await runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: attrs.launch_date.id, value: "2026-11-08" }));
  const after = await runAsOrg(orgId, (c) => getProductAttributes(c, orgId, product.id));
  assert.equal(after.length, 5);
  // Unknown product / variant / attribute.
  await assert.rejects(
    runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: randomUUID(), attributeId: attrs.color.id, value: "Red" })),
    (err) => err.code === "product_not_found",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, variantId: randomUUID(), attributeId: attrs.color.id, value: "Red" })),
    (err) => err.code === "variant_not_found",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: randomUUID(), value: "Red" })),
    (err) => err.code === "attribute_not_found",
  );
  // Delete removes the row; deleting again refuses.
  const deleted = await runAsOrg(orgId, (c) =>
    deleteAttributeValue(c, orgId, { productId: product.id, attributeId: attrs.color.id }));
  assert.equal(deleted.value, "Blue");
  assert.equal((await runAsOrg(orgId, (c) => getProductAttributes(c, orgId, product.id))).length, 4);
  await assert.rejects(
    runAsOrg(orgId, (c) => deleteAttributeValue(c, orgId, { productId: product.id, attributeId: attrs.color.id })),
    (err) => err.code === "attribute_value_not_found",
  );
});

test("pim: suggest derives from structured rows only, draft never lands before approve+apply", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { brand, store } = await seedOrgStore(orgId, "enrich");
  const { product, variant } = await seedProduct(orgId, store, "enrich-widget", { brandId: brand.id });
  // Structured sources: one variant option (Color=Red), one size-chart
  // measurement (chest_cm=102), the brand row, one collection, one
  // approved Hindi name translation.
  await runAsOrg(orgId, async (c) => {
    const { rows: [option] } = await c.query(
      "INSERT INTO product_options (product_id, name, position) VALUES ($1, 'Color', 0) RETURNING id",
      [product.id],
    );
    const { rows: [optValue] } = await c.query(
      "INSERT INTO product_option_values (option_id, value, position) VALUES ($1, 'Red', 0) RETURNING id",
      [option.id],
    );
    await c.query(
      "INSERT INTO variant_option_values (variant_id, option_value_id) VALUES ($1, $2)",
      [variant.id, optValue.id],
    );
    const { rows: [chart] } = await c.query(
      "INSERT INTO size_charts (org_id, store_id, name, source, status) VALUES ($1, $2, 'Tops', 'manual', 'published') RETURNING id",
      [orgId, store.id],
    );
    await c.query(
      "INSERT INTO size_chart_rows (org_id, chart_id, size_label, measurements) VALUES ($1, $2, 'M', $3::jsonb)",
      [orgId, chart.id, JSON.stringify({ chest_cm: 102 })],
    );
    await c.query(
      "INSERT INTO product_size_charts (product_id, chart_id, org_id) VALUES ($1, $2, $3)",
      [product.id, chart.id, orgId],
    );
    const { rows: [coll] } = await c.query(
      "INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, 'collection', 'enrich-summer', 'Summer', 'published') RETURNING id",
      [orgId, store.id],
    );
    await c.query(
      "INSERT INTO collection_products (collection_id, product_id, position) VALUES ($1, $2, 0)",
      [coll.id, product.id],
    );
    await c.query(
      `INSERT INTO translations (org_id, store_id, subject_type, subject_id, field, locale, source_text, translated_text, status)
       VALUES ($1, $2, 'product', $3, 'name', 'hi', 'Enrich Widget', 'Enrich Widget Hindi', 'published')`,
      [orgId, store.id, product.id],
    );
  });
  // Active set with attributes matching each structured source, plus
  // brand / collection / name_hi keys.
  const set = await runAsOrg(orgId, (c) =>
    createAttributeSet(c, orgId, { storeId: store.id, name: "Enrich attrs" }));
  await runAsOrg(orgId, (c) => transitionAttributeSet(c, orgId, set.id, "active"));
  const attrs = {};
  for (const def of [
    { key: "color", label: "Color", valueType: "text" },
    { key: "chest_cm", label: "Chest (cm)", valueType: "number" },
    { key: "brand", label: "Brand", valueType: "text" },
    { key: "collection", label: "Collection", valueType: "text" },
    { key: "name_hi", label: "Name (hi)", valueType: "text" },
    { key: "material", label: "Material", valueType: "text" },
  ]) {
    attrs[def.key] = await runAsOrg(orgId, (c) =>
      createAttribute(c, orgId, { storeId: store.id, attributeSetId: set.id, ...def }));
  }
  const suggestions = await runAsOrg(orgId, (c) =>
    suggestAttributeValues(c, orgId, { storeId: store.id, productId: product.id }));
  assert.deepEqual(
    suggestions.map((s) => [s.key, s.suggestedValue, s.basis]),
    [
      ["brand", "enrich Brand", "brand"],
      ["chest_cm", 102, "size_chart:chest_cm"],
      ["collection", "Summer", "collection"],
      ["color", "Red", "variant_option:color"],
      ["name_hi", "Enrich Widget Hindi", "translation:name:hi"],
    ],
    "every suggestion names its structured basis; material (no source row) is never invented",
  );
  // Draft the color suggestion — the product still has no color value.
  const draft = await runAsOrg(orgId, (c) =>
    draftEnrichment(c, orgId, { storeId: store.id, productId: product.id, attributeId: attrs.color.id, draftedValue: "Red", source: "ai_draft" }));
  assert.equal(draft.status, "draft");
  assert.equal((await runAsOrg(orgId, (c) => getProductAttributes(c, orgId, product.id))).length, 0);
  // A draft cannot be applied before approval.
  await assert.rejects(
    runAsOrg(orgId, (c) => applyEnrichment(c, orgId, draft.id)),
    (err) => err.code === "invalid_transition",
  );
  const approved = await runAsOrg(orgId, (c) => approveEnrichment(c, orgId, draft.id, { reviewedBy: "owner" }));
  assert.equal(approved.status, "approved");
  assert.equal(approved.reviewedBy, "owner");
  const applied = await runAsOrg(orgId, (c) => applyEnrichment(c, orgId, draft.id));
  assert.equal(applied.enrichment.status, "applied");
  assert.equal(applied.value.value, "Red");
  const values = await runAsOrg(orgId, (c) => getProductAttributes(c, orgId, product.id));
  assert.equal(values.length, 1);
  assert.equal(values[0].key, "color");
  assert.equal(values[0].value, "Red");
  // Rejected drafts can never be applied either.
  const draft2 = await runAsOrg(orgId, (c) =>
    draftEnrichment(c, orgId, { storeId: store.id, productId: product.id, attributeId: attrs.material.id, draftedValue: "Cotton", source: "manual" }));
  const rejected = await runAsOrg(orgId, (c) => rejectEnrichment(c, orgId, draft2.id, { reviewedBy: "owner" }));
  assert.equal(rejected.status, "rejected");
  await assert.rejects(
    runAsOrg(orgId, (c) => applyEnrichment(c, orgId, draft2.id)),
    (err) => err.code === "invalid_transition",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => draftEnrichment(c, orgId, { storeId: store.id, productId: product.id, attributeId: attrs.chest_cm.id, draftedValue: "wide", source: "ai_draft" })),
    (err) => err.code === "invalid_attribute_value",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => draftEnrichment(c, orgId, { storeId: store.id, productId: product.id, attributeId: attrs.color.id, draftedValue: "Red", source: "guessed" })),
    (err) => err.code === "invalid_source",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => approveEnrichment(c, orgId, randomUUID())),
    (err) => err.code === "enrichment_not_found",
  );
});

test("pim: bulk edit applies transactionally; one bad row refuses the whole edit", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrgStore(orgId, "bulk");
  const p1 = await seedProduct(orgId, store, "bulk-one");
  const p2 = await seedProduct(orgId, store, "bulk-two");
  const { attrs } = await seedPim(orgId, store, "bulk");

  const edit = await runAsOrg(orgId, (c) =>
    createBulkEdit(c, orgId, {
      storeId: store.id,
      rows: [
        { productId: p1.product.id, attributeId: attrs.color.id, value: "Green" },
        { productId: p2.product.id, variantId: p2.variant.id, attributeId: attrs.size.id, value: "L" },
      ],
    }));
  assert.equal(edit.status, "draft");
  const applied = await runAsOrg(orgId, (c) => applyBulkEdit(c, orgId, edit.id, { appliedBy: "owner" }));
  assert.equal(applied.status, "applied");
  assert.equal(applied.appliedBy, "owner");
  assert.equal((await runAsOrg(orgId, (c) => getProductAttributes(c, orgId, p1.product.id))).find((a) => a.key === "color").value, "Green");
  assert.equal((await runAsOrg(orgId, (c) => getProductAttributes(c, orgId, p2.product.id))).find((a) => a.key === "size").value, "L");
  // An applied edit cannot be applied again or cancelled.
  await assert.rejects(
    runAsOrg(orgId, (c) => applyBulkEdit(c, orgId, edit.id)),
    (err) => err.code === "invalid_transition",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => cancelBulkEdit(c, orgId, edit.id)),
    (err) => err.code === "invalid_transition",
  );

  // One bad row refuses the WHOLE edit — and inserts nothing.
  const countBefore = await runAsOrg(orgId, async (c) => {
    const { rows: [{ n }] } = await c.query("SELECT COUNT(*)::int AS n FROM pim_bulk_edits WHERE org_id = $1", [orgId]);
    return n;
  });
  await assert.rejects(
    runAsOrg(orgId, (c) =>
      createBulkEdit(c, orgId, {
        storeId: store.id,
        rows: [
          { productId: p1.product.id, attributeId: attrs.color.id, value: "Yellow" },
          { productId: randomUUID(), attributeId: attrs.color.id, value: "Purple" },
        ],
      })),
    (err) => err.code === "product_not_found",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) =>
      createBulkEdit(c, orgId, {
        storeId: store.id,
        rows: [
          { productId: p1.product.id, attributeId: attrs.color.id, value: "Yellow" },
          { productId: p2.product.id, attributeId: attrs.size.id, value: "XXL" },
        ],
      })),
    (err) => err.code === "invalid_attribute_value",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createBulkEdit(c, orgId, { storeId: store.id, rows: [] })),
    (err) => err.code === "invalid_bulk_edit_rows",
  );
  const countAfter = await runAsOrg(orgId, async (c) => {
    const { rows: [{ n }] } = await c.query("SELECT COUNT(*)::int AS n FROM pim_bulk_edits WHERE org_id = $1", [orgId]);
    return n;
  });
  assert.equal(countAfter, countBefore, "refused edits insert no bulk-edit row");
  // And the refused rows never landed on the products.
  assert.equal((await runAsOrg(orgId, (c) => getProductAttributes(c, orgId, p1.product.id))).find((a) => a.key === "color").value, "Green");

  // Cancel path.
  const draft = await runAsOrg(orgId, (c) =>
    createBulkEdit(c, orgId, { storeId: store.id, rows: [{ productId: p1.product.id, attributeId: attrs.color.id, value: "Pink" }] }));
  const cancelled = await runAsOrg(orgId, (c) => cancelBulkEdit(c, orgId, draft.id));
  assert.equal(cancelled.status, "cancelled");
  await assert.rejects(
    runAsOrg(orgId, (c) => applyBulkEdit(c, orgId, draft.id)),
    (err) => err.code === "invalid_transition",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => applyBulkEdit(c, orgId, randomUUID())),
    (err) => err.code === "bulk_edit_not_found",
  );
});

test("pim: channel mappings require existing attribute keys; set overwrites per channel", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrgStore(orgId, "chan");
  const { attrs } = await seedPim(orgId, store, "chan");
  const mapping = await runAsOrg(orgId, (c) =>
    setChannelMapping(c, orgId, { storeId: store.id, channel: "acp", mappings: { color: "color", size: "size" } }));
  assert.equal(mapping.channel, "acp");
  assert.deepEqual(mapping.mappings, { color: "color", size: "size" });
  const fetched = await runAsOrg(orgId, (c) => getChannelMapping(c, orgId, { storeId: store.id, channel: "acp" }));
  assert.deepEqual(fetched.mappings, { color: "color", size: "size" });
  // Overwrite the same channel.
  const replaced = await runAsOrg(orgId, (c) =>
    setChannelMapping(c, orgId, { storeId: store.id, channel: "acp", mappings: { color: "product_color" } }));
  assert.equal(replaced.id, mapping.id);
  assert.deepEqual(replaced.mappings, { color: "product_color" });
  // Unknown attribute key / bad channel / missing mapping.
  await assert.rejects(
    runAsOrg(orgId, (c) => setChannelMapping(c, orgId, { storeId: store.id, channel: "ucp", mappings: { nosuchkey: "field" } })),
    (err) => err.code === "unknown_attribute_key",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => setChannelMapping(c, orgId, { storeId: store.id, channel: "ebay", mappings: { color: "color" } })),
    (err) => err.code === "invalid_channel",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => setChannelMapping(c, orgId, { storeId: store.id, channel: "ucp", mappings: { color: "" } })),
    (err) => err.code === "invalid_channel_mapping",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => getChannelMapping(c, orgId, { storeId: store.id, channel: "ucp" })),
    (err) => err.code === "channel_mapping_not_found",
  );
});

test("pim: cross-org access is refused everywhere", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const { store: storeA } = await seedOrgStore(orgA, "xorg-a");
  const { store: storeB } = await seedOrgStore(orgB, "xorg-b");
  const { product: prodA } = await seedProduct(orgA, storeA, "xorg-a-widget");
  const { node, attrs } = await seedPim(orgA, storeA, "xorg-a");
  await runAsOrg(orgA, (c) =>
    setChannelMapping(c, orgA, { storeId: storeA.id, channel: "storefront", mappings: { color: "color" } }));
  // Org B sees none of org A's PIM rows.
  await assert.rejects(
    runAsOrg(orgB, (c) => getTaxonomyNode(c, orgB, node.id)),
    (err) => err.code === "taxonomy_node_not_found",
  );
  await assert.rejects(
    runAsOrg(orgB, (c) => setAttributeValue(c, orgB, { storeId: storeB.id, productId: prodA.id, attributeId: attrs.color.id, value: "Red" })),
    (err) => err.code === "product_not_found",
  );
  await assert.rejects(
    runAsOrg(orgB, (c) => getChannelMapping(c, orgB, { storeId: storeA.id, channel: "storefront" })),
    (err) => err.code === "store_not_found",
  );
  await assert.rejects(
    runAsOrg(orgB, (c) => transitionAttributeSet(c, orgB, randomUUID(), "active")),
    (err) => err.code === "attribute_set_not_found",
  );
  // Org A itself is unaffected.
  assert.equal((await runAsOrg(orgA, (c) => getTaxonomyNode(c, orgA, node.id))).slug, "xorg-a-apparel");
});
