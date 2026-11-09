// Real-Postgres tests for Wave 0066 full-text search
// (reliability-search.mjs) + the storefront searchProducts wrapper
// (catalog.mjs) + /search/suggest (wishlist.mjs).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66c node --test packages/commerce-core/src/reliability-search.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  searchProductsFts,
  recordSearchAnalytics,
  listSearchAnalytics,
  buildSearchTsQuery,
} from "./reliability-search.mjs";
import { searchProducts } from "../../../apps/storefront/src/catalog.mjs";
import { suggestSearch } from "../../../apps/storefront/src/wishlist.mjs";

let ctx;
let orgId;
let storeId;
let p1;
let p2;
let p3;
let p4;
let p5;
let p6;

async function seedProduct(c, slug, name, description, createdAt, status = "active") {
  const { rows: [brand] } = await c.query("SELECT id FROM brands LIMIT 1");
  const { rows: [product] } = await c.query(
    "INSERT INTO products (store_id, brand_id, slug, name, description, status, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
    [storeId, brand.id, slug, name, description, status, createdAt],
  );
  await c.query(
    "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1000, 'USD', 'active')",
    [product.id, `${slug}-SKU`],
  );
  return product.id;
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "rel-search-org", "Reliability Search Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'rel-search-brand', 'Rel Search Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', 'active') RETURNING id",
      [orgId, brand.id, "rel-search-store", "Rel Search Store"],
    );
    storeId = store.id;
    // P1 has "alpine" in the NAME (weight A); P2 only in the
    // DESCRIPTION (weight C) — the ranking test pins that order.
    p1 = await seedProduct(c, "alpine-trail-boots", "Alpine Trail Boots", "Sturdy boots for mountain trails.", "2026-11-01T10:00:00Z");
    p2 = await seedProduct(c, "trail-mix-snacks", "Trail Mix Snacks", "Alpine energy snacks for hikers.", "2026-11-02T10:00:00Z");
    // Four equal-rank "red" products (name match each) for pagination.
    p3 = await seedProduct(c, "red-running-shoes", "Red Running Shoes", "Lightweight shoes.", "2026-11-03T10:00:00Z");
    p4 = await seedProduct(c, "red-wool-scarf", "Red Wool Scarf", "Warm scarf.", "2026-11-04T10:00:00Z");
    p5 = await seedProduct(c, "red-cotton-cap", "Red Cotton Cap", "Sun cap.", "2026-11-05T10:00:00Z");
    p6 = await seedProduct(c, "red-leather-belt", "Red Leather Belt", "Sturdy belt.", "2026-11-06T10:00:00Z");
    // A draft "alpine" product must never surface.
    await seedProduct(c, "alpine-draft-jacket", "Alpine Draft Jacket", "Not for sale.", "2026-11-07T10:00:00Z", "draft");
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);

test("reliability drift: migration 0066 applied, state total 841", { skip: !hasDb && skipReason }, async () => {
  const { rows: [total] } = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.n, 841, "628 + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const { rows } = await ctx.app.query(
    "SELECT entity, COUNT(*)::int AS n FROM state_transitions WHERE entity LIKE 'reliability_%' GROUP BY entity ORDER BY entity",
  );
  const byEntity = Object.fromEntries(rows.map((r) => [r.entity, r.n]));
  assert.deepEqual(byEntity, {
    reliability_a11y_findings: 5,
    reliability_cdn_invalidations: 4,
    reliability_consent_records: 7,
    reliability_dlq_messages: 4,
    reliability_drills: 4,
    reliability_dsar_requests: 5,
    reliability_mfa_enrollments: 5,
    reliability_rate_limit_blocks: 3,
    reliability_retention_runs: 3,
    reliability_slo_breaches: 4,
  });
  const { rows: tables } = await ctx.app.query(
    "SELECT relname FROM pg_class WHERE relkind = 'r' AND relname LIKE 'reliability_%' ORDER BY relname",
  );
  assert.equal(tables.length, 18, "18 reliability_* tables");
});

test("fts: a name match outranks a description match", { skip: !hasDb && skipReason }, async () => {
  const found = await asOrgClient((c) => searchProductsFts(c, orgId, { query: "alpine", storeId }));
  assert.equal(found.total, 2, "the draft alpine product is excluded");
  assert.deepEqual(found.results.map((r) => r.id), [p1, p2], "name (weight A) outranks description (weight C)");
  assert.ok(found.results[0].rank > found.results[1].rank, "ts_rank differs");
  assert.equal(found.limit, 20);
  assert.equal(found.offset, 0);
});

test("fts: prefix matching + multi-term AND", { skip: !hasDb && skipReason }, async () => {
  assert.equal(buildSearchTsQuery("alp"), "alp:*");
  assert.equal(buildSearchTsQuery("red shoes"), "red:* & shoes:*");
  assert.equal(buildSearchTsQuery("  !!! "), null, "punctuation-only query has no terms");
  const prefixed = await asOrgClient((c) => searchProductsFts(c, orgId, { query: "alp", storeId }));
  assert.equal(prefixed.total, 2, "'alp' prefix-matches 'alpine' in name and description");
  const both = await asOrgClient((c) => searchProductsFts(c, orgId, { query: "red shoes", storeId }));
  assert.deepEqual(both.results.map((r) => r.id), [p3], "both terms must match");
  const none = await asOrgClient((c) => searchProductsFts(c, orgId, { query: "zzz-no-match", storeId }));
  assert.deepEqual(none.results, []);
  assert.equal(none.total, 0);
});

test("fts: pagination (limit/offset + total) in rank order", { skip: !hasDb && skipReason }, async () => {
  const page1 = await asOrgClient((c) => searchProductsFts(c, orgId, { query: "red", storeId, limit: 2, offset: 0 }));
  assert.equal(page1.total, 4);
  assert.deepEqual(page1.results.map((r) => r.id), [p6, p5], "equal rank orders newest first in the engine");
  const page2 = await asOrgClient((c) => searchProductsFts(c, orgId, { query: "red", storeId, limit: 2, offset: 2 }));
  assert.equal(page2.total, 4);
  assert.deepEqual(page2.results.map((r) => r.id), [p4, p3]);
  const beyond = await asOrgClient((c) => searchProductsFts(c, orgId, { query: "red", storeId, limit: 2, offset: 10 }));
  assert.deepEqual(beyond.results, []);
  assert.equal(beyond.total, 4, "total is the full match count, not the page size");
});

test("fts: bad input rejects with a named code; empty query matches nothing", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    asOrgClient((c) => searchProductsFts(c, orgId, { query: "red", storeId, limit: 0 })),
    (err) => err.code === "search_bad_input",
  );
  await assert.rejects(
    asOrgClient((c) => searchProductsFts(c, orgId, { query: "x".repeat(201), storeId })),
    (err) => err.code === "search_bad_input",
  );
  const empty = await asOrgClient((c) => searchProductsFts(c, orgId, { query: "   ", storeId }));
  assert.deepEqual(empty, { results: [], total: 0, limit: 20, offset: 0 });
});

test("catalog searchProducts: still an array, ranked, paginated, merchandising-safe", { skip: !hasDb && skipReason }, async () => {
  const base = await asOrgClient((c) => searchProducts(c, storeId, "alpine"));
  assert.ok(Array.isArray(base), "the wrapper keeps the historical array shape");
  assert.deepEqual(base.map((r) => r.id), [p1, p2], "name match first");
  const reds = await asOrgClient((c) => searchProducts(c, storeId, "red"));
  assert.deepEqual(reds.map((r) => r.id), [p3, p4, p5, p6], "equal-rank ties keep the pre-FTS oldest-first base order");
  const page = await asOrgClient((c) => searchProducts(c, storeId, "red", { limit: 2, offset: 1 }));
  assert.deepEqual(page.map((r) => r.id), [p4, p5], "offset applies after the base ordering");
  const blank = await asOrgClient((c) => searchProducts(c, storeId, "   "));
  assert.deepEqual(blank, [], "a blank query matches nothing, never the whole catalogue");
});

test("suggest: prefix match on the vector; short and no-match queries return nothing", { skip: !hasDb && skipReason }, async () => {
  const hit = await asOrgClient((c) => suggestSearch(c, storeId, "alp"));
  assert.deepEqual(hit.products.map((p) => p.slug), ["alpine-trail-boots"]);
  assert.deepEqual(hit.collections, []);
  const red = await asOrgClient((c) => suggestSearch(c, storeId, "red"));
  assert.equal(red.products.length, 4);
  const short = await asOrgClient((c) => suggestSearch(c, storeId, "a"));
  assert.deepEqual(short, { products: [], collections: [] });
  const none = await asOrgClient((c) => suggestSearch(c, storeId, "zzz-no-match"));
  assert.deepEqual(none, { products: [], collections: [] });
});

test("search analytics: only recorded with consent=true", { skip: !hasDb && skipReason }, async () => {
  const noRow = await asOrgClient((c) => recordSearchAnalytics(c, orgId, { storeId, query: "alpine", resultCount: 2, consent: false }));
  assert.equal(noRow, null);
  const empty = await asOrgClient((c) => listSearchAnalytics(c, orgId, { storeId }));
  assert.equal(empty.length, 0, "nothing was recorded without consent");
  const row = await asOrgClient((c) => recordSearchAnalytics(c, orgId, { storeId, query: "alpine", resultCount: 2, consent: true }));
  assert.equal(row.query, "alpine");
  assert.equal(row.resultCount, 2);
  assert.equal(row.consent, true);
  const listed = await asOrgClient((c) => listSearchAnalytics(c, orgId, { storeId }));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].query, "alpine");
  await assert.rejects(
    asOrgClient((c) => recordSearchAnalytics(c, orgId, { storeId, query: "  ", resultCount: 0, consent: true })),
    (err) => err.code === "search_bad_query",
  );
});
