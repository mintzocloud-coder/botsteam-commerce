import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  createRule,
  transitionRule,
  getRule,
  listRules,
  evaluateListing,
  setFeaturedCollection,
  unsetFeaturedCollection,
  listFeaturedCollections,
  setCollectionPosition,
  createMerchandisingExperiment,
  getMerchandisingExperiment,
} from "./merchandising.mjs";
import {
  createExperiment,
  transitionExperiment,
  recordOutcome,
  concludeExperiment,
  MIN_SAMPLES_PER_VARIANT,
} from "./ai-experiments.mjs";
import { listProducts, searchProducts } from "../../../apps/storefront/src/catalog.mjs";

// Wave 0064 Merchandising — real-Postgres tests.
//
// Rules: boost / bury / pin, scope collection | search | listing,
// priority ascending (lower = first), first-match-wins per
// product, schedule window [start_at, end_at] with NULL = unbounded.
// Pins land exactly on pin_position; two pins at the same position
// resolve by priority, the lower-priority pin pushed down one slot.

const TABLES = ["merch_rules", "merch_featured_collections"];
const EXPECTED_COLUMNS = {
  merch_rules: [
    "id", "org_id", "store_id", "collection_id", "scope", "action", "product_id",
    "pin_position", "priority", "start_at", "end_at", "status", "created_at", "updated_at",
  ],
  merch_featured_collections: [
    "id", "org_id", "store_id", "collection_id", "position", "created_at", "updated_at",
  ],
};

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

async function seedCollection(orgId, store, slug, kind = "collection") {
  return runAsOrg(orgId, async (c) => {
    const { rows: [collection] } = await c.query(
      "INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, $3, $4, $5, 'published') RETURNING id",
      [orgId, store.id, kind, slug, `${slug} Collection`],
    );
    return collection;
  });
}

async function seedProduct(orgId, store, slug, { priceMinor = 1000, collectionId = null, position = 0 } = {}) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [storeRow] } = await c.query("SELECT brand_id FROM stores WHERE id = $1", [store.id]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, description, status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id",
      [store.id, storeRow.brand_id, slug, `${slug} Widget`, "A fine widget."],
    );
    await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active')",
      [product.id, `${slug}-SKU`, priceMinor],
    );
    if (collectionId) {
      await c.query(
        "INSERT INTO collection_products (collection_id, product_id, position) VALUES ($1, $2, $3)",
        [collectionId, product.id, position],
      );
    }
    return product;
  });
}

async function seedRule(orgId, input, { activate = true } = {}) {
  const rule = await runAsOrg(orgId, (c) => createRule(c, orgId, input));
  if (activate) {
    return runAsOrg(orgId, (c) => transitionRule(c, orgId, rule.id, "active"));
  }
  return rule;
}

test("merchandising: migration 0064 creates merch_rules + merch_featured_collections with RLS forced + 5 merch machine rows (state total 841)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 2, "both merchandising tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
  const rls = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rls.rows.length, 2);
  for (const row of rls.rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
  const policies = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TABLES],
  );
  assert.equal(policies.rows.length, 2, "org_isolation policy on every table");
  const { rows: machine } = await ctx.app.query(
    "SELECT count(*)::int AS n FROM state_transitions WHERE entity = 'merch_rules'",
  );
  assert.equal(machine[0].n, 5, "merch_rules machine: NULL->draft, draft->active, active->paused, paused->active, active->archived");
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "541 + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("rules loop: create draft -> activate -> evaluate boost/bury/pin ordering", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "loop");
  const p1 = await seedProduct(orgId, store, "loop-1");
  const p2 = await seedProduct(orgId, store, "loop-2");
  const p3 = await seedProduct(orgId, store, "loop-3");
  const p4 = await seedProduct(orgId, store, "loop-4");
  const rule = await runAsOrg(orgId, (c) => createRule(c, orgId, {
    storeId: store.id, scope: "listing", action: "boost", productId: p3.id, priority: 10,
  }));
  assert.equal(rule.status, "draft");
  assert.equal(rule.scope, "listing");
  assert.equal(rule.action, "boost");
  assert.equal(rule.priority, 10);
  assert.equal(rule.pinPosition, null);
  // Draft cannot pause: the machine has no draft -> paused edge.
  await assert.rejects(
    runAsOrg(orgId, (c) => transitionRule(c, orgId, rule.id, "paused")),
    (err) => err.code === "invalid_transition",
  );
  // A draft rule never moves a product.
  const before = await runAsOrg(orgId, (c) => evaluateListing(c, orgId, {
    storeId: store.id, scope: "listing", productIds: [p1.id, p2.id, p3.id, p4.id],
  }));
  assert.deepEqual(before.orderedProductIds, [p1.id, p2.id, p3.id, p4.id]);
  assert.deepEqual(before.matchedRules, {});
  await runAsOrg(orgId, (c) => transitionRule(c, orgId, rule.id, "active"));
  await seedRule(orgId, { storeId: store.id, scope: "listing", action: "bury", productId: p1.id, priority: 20 });
  await seedRule(orgId, { storeId: store.id, scope: "listing", action: "pin", productId: p4.id, pinPosition: 1, priority: 30 });
  const result = await runAsOrg(orgId, (c) => evaluateListing(c, orgId, {
    storeId: store.id, scope: "listing", productIds: [p1.id, p2.id, p3.id, p4.id],
  }));
  // Base: boosted [p3], plain [p2], buried [p1] -> [p3, p2, p1];
  // pin p4 at 1 -> [p3, p4, p2, p1].
  assert.deepEqual(result.orderedProductIds, [p3.id, p4.id, p2.id, p1.id]);
  assert.equal(result.matchedRules[p3.id].ruleId, rule.id);
  assert.equal(result.matchedRules[p3.id].action, "boost");
  assert.equal(result.matchedRules[p4.id].action, "pin");
  assert.equal(result.matchedRules[p4.id].pinPosition, 1);
  assert.equal(result.matchedRules[p1.id].action, "bury");
  assert.equal(result.matchedRules[p2.id], undefined, "an unmatched product has no matched rule");
});

test("first-match-wins: lower priority wins per product; same-position pins resolve by priority", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "fmw");
  const p1 = await seedProduct(orgId, store, "fmw-1");
  const p2 = await seedProduct(orgId, store, "fmw-2");
  const p3 = await seedProduct(orgId, store, "fmw-3");
  const p4 = await seedProduct(orgId, store, "fmw-4");
  // Two rules for p2: bury at priority 5 beats boost at priority 10.
  await seedRule(orgId, { storeId: store.id, scope: "listing", action: "boost", productId: p2.id, priority: 10 });
  const bury = await seedRule(orgId, { storeId: store.id, scope: "listing", action: "bury", productId: p2.id, priority: 5 });
  const result = await runAsOrg(orgId, (c) => evaluateListing(c, orgId, {
    storeId: store.id, scope: "listing", productIds: [p1.id, p2.id, p3.id],
  }));
  assert.deepEqual(result.orderedProductIds, [p1.id, p3.id, p2.id]);
  assert.equal(result.matchedRules[p2.id].ruleId, bury.id);
  assert.equal(result.matchedRules[p2.id].action, "bury");
  // Two pins at position 0: priority 1 takes the slot, priority 2 is pushed down one.
  await seedRule(orgId, { storeId: store.id, scope: "listing", action: "pin", productId: p3.id, pinPosition: 0, priority: 2 });
  await seedRule(orgId, { storeId: store.id, scope: "listing", action: "pin", productId: p4.id, pinPosition: 0, priority: 1 });
  const pinned = await runAsOrg(orgId, (c) => evaluateListing(c, orgId, {
    storeId: store.id, scope: "listing", productIds: [p1.id, p2.id, p3.id, p4.id],
  }));
  assert.deepEqual(pinned.orderedProductIds, [p4.id, p3.id, p1.id, p2.id]);
  // Same-priority tie: the earlier-created rule wins (created_at, then id).
  const orgTie = randomUUID();
  const { store: storeTie } = await seedOrg(orgTie, "tie");
  const t1 = await seedProduct(orgTie, storeTie, "tie-1");
  const t2 = await seedProduct(orgTie, storeTie, "tie-2");
  const tie = await runAsOrg(orgTie, async (c) => {
    const { rows: [early] } = await c.query(
      `INSERT INTO merch_rules (org_id, store_id, scope, action, product_id, priority, status, created_at)
       VALUES ($1, $2, 'listing', 'boost', $3, 10, 'active', '2026-01-01T00:00:00Z') RETURNING *`,
      [orgTie, storeTie.id, t2.id],
    );
    await c.query(
      `INSERT INTO merch_rules (org_id, store_id, scope, action, product_id, priority, status, created_at)
       VALUES ($1, $2, 'listing', 'bury', $3, 10, 'active', '2026-01-02T00:00:00Z')`,
      [orgTie, storeTie.id, t2.id],
    );
    return early;
  });
  const tied = await runAsOrg(orgTie, (c) => evaluateListing(c, orgTie, {
    storeId: storeTie.id, scope: "listing", productIds: [t1.id, t2.id],
  }));
  assert.deepEqual(tied.orderedProductIds, [t2.id, t1.id], "the earlier-created rule wins the tie");
  assert.equal(tied.matchedRules[t2.id].ruleId, tie.id);
});

test("schedule window and paused rules: future, expired and paused rules are ignored", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "sched");
  const p1 = await seedProduct(orgId, store, "sched-1");
  const p2 = await seedProduct(orgId, store, "sched-2");
  const p3 = await seedProduct(orgId, store, "sched-3");
  const p4 = await seedProduct(orgId, store, "sched-4");
  const now = Date.now();
  const future = new Date(now + 3600e3).toISOString();
  const past = new Date(now - 3600e3).toISOString();
  const longPast = new Date(now - 7200e3).toISOString();
  await seedRule(orgId, { storeId: store.id, scope: "listing", action: "boost", productId: p1.id, priority: 1, startAt: future });
  await seedRule(orgId, { storeId: store.id, scope: "listing", action: "boost", productId: p2.id, priority: 2, startAt: longPast, endAt: past });
  const paused = await seedRule(orgId, { storeId: store.id, scope: "listing", action: "boost", productId: p3.id, priority: 3 });
  await runAsOrg(orgId, (c) => transitionRule(c, orgId, paused.id, "paused"));
  // p4: live window (started an hour ago, ends in an hour) — the only match.
  await seedRule(orgId, { storeId: store.id, scope: "listing", action: "boost", productId: p4.id, priority: 4, startAt: past, endAt: future });
  const result = await runAsOrg(orgId, (c) => evaluateListing(c, orgId, {
    storeId: store.id, scope: "listing", productIds: [p1.id, p2.id, p3.id, p4.id],
  }));
  assert.deepEqual(result.orderedProductIds, [p4.id, p1.id, p2.id, p3.id]);
  assert.deepEqual(Object.keys(result.matchedRules), [p4.id]);
  // Un-pause: the rule applies again.
  await runAsOrg(orgId, (c) => transitionRule(c, orgId, paused.id, "active"));
  const resumed = await runAsOrg(orgId, (c) => evaluateListing(c, orgId, {
    storeId: store.id, scope: "listing", productIds: [p1.id, p2.id, p3.id, p4.id],
  }));
  assert.deepEqual(resumed.orderedProductIds, [p3.id, p4.id, p1.id, p2.id]);
});

test("rule validation refuses bad scope, bad pin, wrong-store product and wrong-store collection", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const orgOther = randomUUID();
  const { store } = await seedOrg(orgId, "valid");
  const { store: storeOther } = await seedOrg(orgOther, "valid-other");
  const collection = await seedCollection(orgId, store, "valid-coll");
  const product = await seedProduct(orgId, store, "valid-1");
  const otherProduct = await seedProduct(orgOther, storeOther, "valid-other-1");
  // Pin without a position; a non-pin carrying one.
  await assert.rejects(
    runAsOrg(orgId, (c) => createRule(c, orgId, { storeId: store.id, scope: "listing", action: "pin", productId: product.id })),
    (err) => err.code === "invalid_pin_position",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createRule(c, orgId, { storeId: store.id, scope: "listing", action: "boost", productId: product.id, pinPosition: 0 })),
    (err) => err.code === "invalid_pin_position",
  );
  // Collection scope needs a collection; listing/search scope must not carry one.
  await assert.rejects(
    runAsOrg(orgId, (c) => createRule(c, orgId, { storeId: store.id, scope: "collection", action: "boost", productId: product.id })),
    (err) => err.code === "invalid_rule_scope",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createRule(c, orgId, { storeId: store.id, scope: "listing", action: "boost", productId: product.id, collectionId: collection.id })),
    (err) => err.code === "invalid_rule_scope",
  );
  // End before start.
  await assert.rejects(
    runAsOrg(orgId, (c) => createRule(c, orgId, {
      storeId: store.id, scope: "listing", action: "boost", productId: product.id,
      startAt: "2026-06-02T00:00:00Z", endAt: "2026-06-01T00:00:00Z",
    })),
    (err) => err.code === "invalid_rule_schedule",
  );
  // Another org's product / another store's collection.
  await assert.rejects(
    runAsOrg(orgId, (c) => createRule(c, orgId, { storeId: store.id, scope: "listing", action: "boost", productId: otherProduct.id })),
    (err) => err.code === "product_not_found",
  );
  const otherCollection = await seedCollection(orgOther, storeOther, "valid-other-coll");
  await assert.rejects(
    runAsOrg(orgId, (c) => createRule(c, orgId, { storeId: store.id, scope: "collection", action: "boost", productId: product.id, collectionId: otherCollection.id })),
    (err) => err.code === "collection_not_found",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createRule(c, orgId, { storeId: storeOther.id, scope: "listing", action: "boost", productId: product.id })),
    (err) => err.code === "store_not_found",
  );
});

test("collection scope: only rules for that collection apply; listing rules do not leak in", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "scope");
  const collA = await seedCollection(orgId, store, "scope-a");
  const collB = await seedCollection(orgId, store, "scope-b");
  const p1 = await seedProduct(orgId, store, "scope-1", { collectionId: collA.id, position: 0 });
  const p2 = await seedProduct(orgId, store, "scope-2", { collectionId: collA.id, position: 1 });
  await seedRule(orgId, { storeId: store.id, scope: "collection", collectionId: collA.id, action: "boost", productId: p2.id, priority: 1 });
  await seedRule(orgId, { storeId: store.id, scope: "collection", collectionId: collB.id, action: "boost", productId: p1.id, priority: 1 });
  await seedRule(orgId, { storeId: store.id, scope: "listing", action: "bury", productId: p2.id, priority: 1 });
  const inA = await runAsOrg(orgId, (c) => evaluateListing(c, orgId, {
    storeId: store.id, scope: "collection", collectionId: collA.id, productIds: [p1.id, p2.id],
  }));
  assert.deepEqual(inA.orderedProductIds, [p2.id, p1.id]);
  assert.deepEqual(Object.keys(inA.matchedRules), [p2.id]);
  const inB = await runAsOrg(orgId, (c) => evaluateListing(c, orgId, {
    storeId: store.id, scope: "collection", collectionId: collB.id, productIds: [p1.id, p2.id],
  }));
  assert.deepEqual(inB.orderedProductIds, [p1.id, p2.id]);
  assert.deepEqual(Object.keys(inB.matchedRules), [p1.id]);
  const listing = await runAsOrg(orgId, (c) => evaluateListing(c, orgId, {
    storeId: store.id, scope: "listing", productIds: [p1.id, p2.id],
  }));
  assert.deepEqual(listing.orderedProductIds, [p1.id, p2.id]);
  assert.deepEqual(Object.keys(listing.matchedRules), [p2.id]);
});

test("evaluateListing refuses unknown product ids by name; cross-org products are invisible", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const orgOther = randomUUID();
  const { store } = await seedOrg(orgId, "unknown");
  const { store: storeOther } = await seedOrg(orgOther, "unknown-other");
  const product = await seedProduct(orgId, store, "unknown-1");
  const otherProduct = await seedProduct(orgOther, storeOther, "unknown-other-1");
  const ghost = randomUUID();
  await assert.rejects(
    runAsOrg(orgId, (c) => evaluateListing(c, orgId, {
      storeId: store.id, scope: "listing", productIds: [product.id, ghost],
    })),
    (err) => err.code === "unknown_product" && err.message.includes(ghost),
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => evaluateListing(c, orgId, {
      storeId: store.id, scope: "listing", productIds: [otherProduct.id],
    })),
    (err) => err.code === "unknown_product" && err.message.includes(otherProduct.id),
  );
  // listRules / getRule are org-scoped too.
  const rule = await seedRule(orgId, { storeId: store.id, scope: "listing", action: "boost", productId: product.id });
  assert.equal(await runAsOrg(orgOther, (c) => getRule(c, orgOther, rule.id)), null);
  await assert.rejects(
    runAsOrg(orgOther, (c) => listRules(c, orgOther, store.id)),
    (err) => err.code === "store_not_found",
  );
  await assert.rejects(
    runAsOrg(orgOther, (c) => transitionRule(c, orgOther, rule.id, "active")),
    (err) => err.code === "merch_rules_not_found",
  );
});

test("listRules filters by scope and status", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "list");
  const p1 = await seedProduct(orgId, store, "list-1");
  const p2 = await seedProduct(orgId, store, "list-2");
  await seedRule(orgId, { storeId: store.id, scope: "listing", action: "boost", productId: p1.id });
  await seedRule(orgId, { storeId: store.id, scope: "search", action: "bury", productId: p2.id }, { activate: false });
  const all = await runAsOrg(orgId, (c) => listRules(c, orgId, store.id));
  assert.equal(all.length, 2);
  const active = await runAsOrg(orgId, (c) => listRules(c, orgId, store.id, { status: "active" }));
  assert.equal(active.length, 1);
  assert.equal(active[0].action, "boost");
  const search = await runAsOrg(orgId, (c) => listRules(c, orgId, store.id, { scope: "search" }));
  assert.equal(search.length, 1);
  assert.equal(search[0].status, "draft");
  await assert.rejects(
    runAsOrg(orgId, (c) => listRules(c, orgId, store.id, { scope: "nope" })),
    (err) => err.code === "invalid_rule_scope",
  );
});

test("featured collections: set/list/unset with position order; wrong-store collection refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const orgOther = randomUUID();
  const { store } = await seedOrg(orgId, "feat");
  const { store: storeOther } = await seedOrg(orgOther, "feat-other");
  const collA = await seedCollection(orgId, store, "feat-a");
  const collB = await seedCollection(orgId, store, "feat-b");
  const otherColl = await seedCollection(orgOther, storeOther, "feat-other-coll");
  const first = await runAsOrg(orgId, (c) => setFeaturedCollection(c, orgId, { storeId: store.id, collectionId: collB.id, position: 1 }));
  assert.equal(first.position, 1);
  assert.equal(first.collectionSlug, "feat-b");
  await runAsOrg(orgId, (c) => setFeaturedCollection(c, orgId, { storeId: store.id, collectionId: collA.id, position: 0 }));
  // Upsert: re-featuring the same collection moves it, never duplicates.
  const moved = await runAsOrg(orgId, (c) => setFeaturedCollection(c, orgId, { storeId: store.id, collectionId: collB.id, position: 5 }));
  assert.equal(moved.id, first.id);
  assert.equal(moved.position, 5);
  const listed = await runAsOrg(orgId, (c) => listFeaturedCollections(c, orgId, store.id));
  assert.deepEqual(listed.map((r) => r.collectionId), [collA.id, collB.id]);
  assert.deepEqual(listed.map((r) => r.position), [0, 5]);
  assert.equal(await runAsOrg(orgId, (c) => unsetFeaturedCollection(c, orgId, { storeId: store.id, collectionId: collA.id })), true);
  assert.equal(await runAsOrg(orgId, (c) => unsetFeaturedCollection(c, orgId, { storeId: store.id, collectionId: collA.id })), false);
  const after = await runAsOrg(orgId, (c) => listFeaturedCollections(c, orgId, store.id));
  assert.deepEqual(after.map((r) => r.collectionId), [collB.id]);
  await assert.rejects(
    runAsOrg(orgId, (c) => setFeaturedCollection(c, orgId, { storeId: store.id, collectionId: otherColl.id, position: 0 })),
    (err) => err.code === "collection_not_found",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => setFeaturedCollection(c, orgId, { storeId: store.id, collectionId: collA.id, position: -1 })),
    (err) => err.code === "invalid_featured_position",
  );
});

test("setCollectionPosition updates the member position; non-members are refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "pos");
  const collection = await seedCollection(orgId, store, "pos-coll");
  const p1 = await seedProduct(orgId, store, "pos-1", { collectionId: collection.id, position: 0 });
  const p2 = await seedProduct(orgId, store, "pos-2", { collectionId: collection.id, position: 1 });
  const outsider = await seedProduct(orgId, store, "pos-out");
  const updated = await runAsOrg(orgId, (c) => setCollectionPosition(c, orgId, {
    storeId: store.id, collectionId: collection.id, productId: p2.id, position: 0,
  }));
  assert.deepEqual(updated, { collectionId: collection.id, productId: p2.id, position: 0 });
  const { rows } = await runAsOrg(orgId, (c) => c.query(
    "SELECT position FROM collection_products WHERE collection_id = $1 AND product_id = $2",
    [collection.id, p2.id],
  ));
  assert.equal(rows[0].position, 0);
  await assert.rejects(
    runAsOrg(orgId, (c) => setCollectionPosition(c, orgId, {
      storeId: store.id, collectionId: collection.id, productId: outsider.id, position: 0,
    })),
    (err) => err.code === "collection_product_not_found",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => setCollectionPosition(c, orgId, {
      storeId: store.id, collectionId: collection.id, productId: p1.id, position: -1,
    })),
    (err) => err.code === "invalid_collection_position",
  );
});

test("merchandising A/B: create with rule sets, record outcomes, conclude — no winner below 100/variant, winner above", { skip: !hasDb && skipReason }, async () => {
  assert.equal(MIN_SAMPLES_PER_VARIANT, 100);
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "ab");
  const p1 = await seedProduct(orgId, store, "ab-1");
  const p2 = await seedProduct(orgId, store, "ab-2");
  const ruleA = await seedRule(orgId, { storeId: store.id, scope: "listing", action: "boost", productId: p1.id, priority: 1 });
  const ruleB = await seedRule(orgId, { storeId: store.id, scope: "listing", action: "boost", productId: p2.id, priority: 1 });
  // An unknown rule id is refused by name.
  await assert.rejects(
    runAsOrg(orgId, (c) => createMerchandisingExperiment(c, orgId, {
      storeId: store.id, name: "Boost test", hypothesis: "Boosting converts better.",
      ruleSetA: [ruleA.id], ruleSetB: [randomUUID()], trafficSplitB: 50, metric: "conversion",
    })),
    (err) => err.code === "merch_rules_not_found",
  );
  // Too few samples: rates shown, no winner named.
  const small = await runAsOrg(orgId, (c) => createMerchandisingExperiment(c, orgId, {
    storeId: store.id, name: "Boost test small", hypothesis: "Boosting converts better.",
    ruleSetA: [ruleA.id], ruleSetB: [ruleB.id], trafficSplitB: 50, metric: "conversion",
  }));
  assert.equal(small.status, "draft");
  assert.deepEqual(small.ruleSetA.map((r) => r.id), [ruleA.id]);
  assert.deepEqual(small.ruleSetB.map((r) => r.id), [ruleB.id]);
  assert.deepEqual(small.variant_a, { ruleIds: [ruleA.id] });
  assert.deepEqual(small.variant_b, { ruleIds: [ruleB.id] });
  await runAsOrg(orgId, (c) => transitionExperiment(c, orgId, small.id, "running"));
  await runAsOrg(orgId, (c) => recordOutcome(c, orgId, small.id, { variant: "a", visitors: 40, conversions: 8 }));
  await runAsOrg(orgId, (c) => recordOutcome(c, orgId, small.id, { variant: "b", visitors: 30, conversions: 9 }));
  const smallResult = await runAsOrg(orgId, (c) => concludeExperiment(c, orgId, small.id));
  assert.equal(smallResult.status, "concluded");
  assert.equal(smallResult.result.enoughSamples, false);
  assert.equal(smallResult.result.winner, null);
  assert.equal(smallResult.result.variantA.visitors, 40);
  assert.equal(smallResult.result.variantB.visitors, 30);
  // A concluded experiment refuses new outcomes.
  await assert.rejects(
    runAsOrg(orgId, (c) => recordOutcome(c, orgId, small.id, { variant: "a", visitors: 1, conversions: 0 })),
    (err) => err.code === "experiment_not_running",
  );
  // Enough samples: the higher rate wins.
  const big = await runAsOrg(orgId, (c) => createMerchandisingExperiment(c, orgId, {
    storeId: store.id, name: "Boost test big", hypothesis: "Boosting converts better.",
    ruleSetA: [ruleA.id], ruleSetB: [ruleB.id], trafficSplitB: 50, metric: "conversion",
  }));
  await runAsOrg(orgId, (c) => transitionExperiment(c, orgId, big.id, "running"));
  await runAsOrg(orgId, (c) => recordOutcome(c, orgId, big.id, { variant: "a", visitors: 120, conversions: 12 }));
  await runAsOrg(orgId, (c) => recordOutcome(c, orgId, big.id, { variant: "b", visitors: 150, conversions: 30 }));
  const bigResult = await runAsOrg(orgId, (c) => concludeExperiment(c, orgId, big.id));
  assert.equal(bigResult.result.enoughSamples, true);
  assert.equal(bigResult.result.winner, "b");
  // getMerchandisingExperiment resolves the rule ids to rule rows.
  const fetched = await runAsOrg(orgId, (c) => getMerchandisingExperiment(c, orgId, big.id));
  assert.equal(fetched.id, big.id);
  assert.equal(fetched.status, "concluded");
  assert.deepEqual(fetched.ruleSetA.map((r) => r.id), [ruleA.id]);
  assert.deepEqual(fetched.ruleSetB.map((r) => r.id), [ruleB.id]);
  assert.equal(fetched.ruleSetA[0].action, "boost");
  await assert.rejects(
    runAsOrg(orgId, (c) => getMerchandisingExperiment(c, orgId, randomUUID())),
    (err) => err.code === "experiment_not_found",
  );
  // createExperiment itself still works standalone (the lab is reused, not replaced).
  const plain = await runAsOrg(orgId, (c) => createExperiment(c, orgId, {
    storeId: store.id, name: "Headline", hypothesis: "Shorter wins.", variantA: { headline: "A" }, variantB: { headline: "B" },
  }));
  assert.equal(plain.status, "draft");
});

test("storefront listing: rule ordering end-to-end via listProducts, explicit sort wins, no-rule order unchanged", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "e2e");
  const collection = await seedCollection(orgId, store, "e2e-coll");
  const p1 = await seedProduct(orgId, store, "e2e-1", { priceMinor: 100, collectionId: collection.id, position: 0 });
  const p2 = await seedProduct(orgId, store, "e2e-2", { priceMinor: 200, collectionId: collection.id, position: 1 });
  const p3 = await seedProduct(orgId, store, "e2e-3", { priceMinor: 300, collectionId: collection.id, position: 2 });
  const p4 = await seedProduct(orgId, store, "e2e-4", { priceMinor: 400, collectionId: collection.id, position: 3 });
  const base = await runAsOrg(orgId, (c) => listProducts(c, store.id, { collectionId: collection.id }));
  assert.deepEqual(base.items.map((r) => r.id), [p1.id, p2.id, p3.id, p4.id]);
  assert.equal(base.matchedRules, undefined, "no rules: no matchedRules key, order exactly as before");
  const boost = await seedRule(orgId, {
    storeId: store.id, scope: "collection", collectionId: collection.id,
    action: "boost", productId: p4.id, priority: 1,
  });
  const pin = await seedRule(orgId, {
    storeId: store.id, scope: "collection", collectionId: collection.id,
    action: "pin", productId: p2.id, pinPosition: 0, priority: 2,
  });
  const ruled = await runAsOrg(orgId, (c) => listProducts(c, store.id, { collectionId: collection.id }));
  assert.deepEqual(ruled.items.map((r) => r.id), [p2.id, p4.id, p1.id, p3.id]);
  assert.equal(ruled.total, 4);
  assert.equal(ruled.matchedRules[p4.id].ruleId, boost.id);
  assert.equal(ruled.matchedRules[p4.id].action, "boost");
  assert.equal(ruled.matchedRules[p2.id].ruleId, pin.id);
  assert.equal(ruled.matchedRules[p2.id].action, "pin");
  // An explicit sort wins over the rules.
  const priced = await runAsOrg(orgId, (c) => listProducts(c, store.id, { collectionId: collection.id, sort: "price_asc" }));
  assert.deepEqual(priced.items.map((r) => r.id), [p1.id, p2.id, p3.id, p4.id]);
  assert.equal(priced.matchedRules, undefined);
  // Pagination still works under rules: page 2 of 2 per page holds the tail.
  const page2 = await runAsOrg(orgId, (c) => listProducts(c, store.id, { collectionId: collection.id, perPage: 2, page: 2 }));
  assert.deepEqual(page2.items.map((r) => r.id), [p1.id, p3.id]);
  assert.equal(page2.totalPages, 2);
});

test("storefront search: search-scope rules reorder searchProducts; listing-scope rules do not", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedOrg(orgId, "search");
  const p1 = await seedProduct(orgId, store, "search-alpha");
  const p2 = await seedProduct(orgId, store, "search-beta");
  const p3 = await seedProduct(orgId, store, "search-gamma");
  const base = await runAsOrg(orgId, (c) => searchProducts(c, store.id, "search"));
  assert.deepEqual(base.map((r) => r.id), [p1.id, p2.id, p3.id]);
  // A listing-scope rule must not move search results.
  await seedRule(orgId, { storeId: store.id, scope: "listing", action: "boost", productId: p3.id, priority: 1 });
  const stillBase = await runAsOrg(orgId, (c) => searchProducts(c, store.id, "search"));
  assert.deepEqual(stillBase.map((r) => r.id), [p1.id, p2.id, p3.id]);
  await seedRule(orgId, { storeId: store.id, scope: "search", action: "boost", productId: p3.id, priority: 1 });
  const ruled = await runAsOrg(orgId, (c) => searchProducts(c, store.id, "search"));
  assert.deepEqual(ruled.map((r) => r.id), [p3.id, p1.id, p2.id]);
});
