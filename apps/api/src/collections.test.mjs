import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { createApiServer } from "./server.mjs";
import { createClient, ApiClientError } from "./sdk.mjs";
import { sha256Hex } from "./auth.mjs";

// Real-HTTP + real-Postgres tests for Master Spec Phase 1 slice 1
// (collections + categories). SKIP loudly when no database is
// configured. The server starts on an ephemeral port and the tests
// call it through the SDK — the SDK is the first consumer of the
// contract, so a broken shape fails here first.
//   TEST_DATABASE_URL=<redacted>

let ctx;
let api;
let client;
let orgA;
let orgB;
let storeA;
let storeB;
let productA1;
let productA2;
let productB1;
let ownerTokenA;
let ownerTokenB;
let customerTokenA;

async function rawToken() {
  return randomBytes(32).toString("hex");
}

async function expectError(promise, status, code) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof ApiClientError, `expected ApiClientError, got ${err}`);
    assert.equal(err.status, status, `status for ${code}`);
    assert.equal(err.code, code, `code for ${code}`);
    return true;
  });
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  api = createApiServer(ctx.app);
  const address = await api.listen(0);
  client = createClient(`http://127.0.0.1:${address.port}`);

  orgA = randomUUID();
  orgB = randomUUID();
  await asOrg(ctx.app, orgA, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgA, "coll-a", "Collections A Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgA, "coll-a-brand", "Collections A Brand"]);
    const { rows: [store] } = await c.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id", [orgA, brand.id, "coll-a-store", "Collections A Store"]);
    storeA = store.id;
    const { rows: [p1] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [storeA, "alpha", "Alpha"]);
    productA1 = p1.id;
    await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'INR', 'active')", [productA1, "ALPHA-1"]);
    const { rows: [p2] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [storeA, "beta", "Beta"]);
    productA2 = p2.id;
    await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 2999, 'INR', 'active')", [productA2, "BETA-1"]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgA, randomUUID()]);
    ownerTokenA = await rawToken();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgA, member.id, sha256Hex(ownerTokenA)],
    );
    const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgA, "carol@example.test", "Carol"]);
    customerTokenA = await rawToken();
    await c.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')",
      [orgA, customer.id, storeA, sha256Hex(customerTokenA)],
    );
  });
  await asOrg(ctx.app, orgB, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgB, "coll-b", "Collections B Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgB, "coll-b-brand", "Collections B Brand"]);
    const { rows: [store] } = await c.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id", [orgB, brand.id, "coll-b-store", "Collections B Store"]);
    storeB = store.id;
    const { rows: [p1] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [storeB, "gamma", "Gamma"]);
    productB1 = p1.id;
    await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 999, 'INR', 'active')", [productB1, "GAMMA-1"]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgB, randomUUID()]);
    ownerTokenB = await rawToken();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgB, member.id, sha256Hex(ownerTokenB)],
    );
  });
});

test.after(async () => {
  if (api) await new Promise((resolve) => api.close(resolve));
  if (ctx) await teardownTestDb(ctx);
});

test("ms-collections: migration 0021 — tables, RLS forced, org_isolation, machine rows, unique scope", { skip: !hasDb && skipReason }, async () => {
  const { rows: tables } = await ctx.app.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('collections', 'collection_products') ORDER BY table_name",
  );
  assert.deepEqual(tables.map((r) => r.table_name), ["collection_products", "collections"]);
  const { rows: rls } = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname IN ('collections', 'collection_products')",
  );
  for (const row of rls) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
  const { rows: policies } = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE schemaname = 'public' AND policyname = 'org_isolation' AND tablename IN ('collections', 'collection_products')",
  );
  assert.equal(policies.length, 2, "org_isolation on both tables");
  const { rows: machine } = await ctx.app.query(
    "SELECT from_status, to_status FROM state_transitions WHERE entity = 'collections' ORDER BY from_status NULLS FIRST, to_status",
  );
  assert.deepEqual(machine.map((r) => [r.from_status, r.to_status]), [
    [null, "draft"],
    ["draft", "archived"],
    ["draft", "published"],
    ["published", "archived"],
    ["published", "draft"],
  ]);
  const { rows: cols } = await ctx.app.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'collections' ORDER BY ordinal_position",
  );
  assert.deepEqual(
    cols.map((r) => r.column_name),
    ["id", "org_id", "store_id", "kind", "slug", "title", "description", "status", "sort_order", "created_at", "updated_at"],
  );
});

test("ms-collections: create/list — draft by default, duplicate (store, kind, slug) 409, same slug other kind OK, other store OK", { skip: !hasDb && skipReason }, async () => {
  const created = await client.createCollection(ownerTokenA, storeA, { kind: "collection", slug: "summer", title: "Summer", description: "Summer picks" });
  assert.equal(created.status, "draft");
  assert.equal(created.product_count, 0);
  await expectError(client.createCollection(ownerTokenA, storeA, { kind: "collection", slug: "summer", title: "Summer again" }), 409, "collection_exists");
  const asCategory = await client.createCollection(ownerTokenA, storeA, { kind: "category", slug: "summer", title: "Summer category" });
  assert.equal(asCategory.kind, "category");
  const otherStore = await client.createCollection(ownerTokenB, storeB, { kind: "collection", slug: "summer", title: "Summer B" });
  assert.equal(otherStore.store_id, storeB);
  const list = await client.listCollections(ownerTokenA, storeA);
  assert.ok(list.collections.some((c) => c.slug === "summer" && c.kind === "collection"));
  assert.ok(list.collections.some((c) => c.slug === "summer" && c.kind === "category"));
  const onlyCategories = await client.listCollections(ownerTokenA, storeA, { kind: "category" });
  assert.ok(onlyCategories.collections.length >= 1);
  assert.ok(onlyCategories.collections.every((c) => c.kind === "category"));
  await expectError(client.createCollection(ownerTokenA, storeA, { kind: "collection", slug: "Bad Slug!", title: "Bad" }), 400, "validation_error");
  await expectError(client.listCollections(customerTokenA, storeA), 403, "forbidden");
  await expectError(client.listCollections(ownerTokenB, storeA), 404, "not_found");
});

test("ms-collections: membership — add is idempotent, cross-store product 404, remove counts, store trigger refuses cross-store SQL", { skip: !hasDb && skipReason }, async () => {
  const collection = await client.createCollection(ownerTokenA, storeA, { kind: "collection", slug: "members", title: "Members" });
  const first = await client.addCollectionProduct(ownerTokenA, storeA, collection.id, { product_id: productA1, position: 2 });
  assert.equal(first.added, true);
  const again = await client.addCollectionProduct(ownerTokenA, storeA, collection.id, { product_id: productA1, position: 5 });
  assert.equal(again.added, false);
  await client.addCollectionProduct(ownerTokenA, storeA, collection.id, { product_id: productA2, position: 1 });
  await expectError(client.addCollectionProduct(ownerTokenA, storeA, collection.id, { product_id: productB1 }), 404, "not_found");
  const detail = await client.getCollection(ownerTokenA, storeA, collection.id);
  assert.equal(detail.product_count, 2);
  assert.deepEqual(detail.products.map((p) => p.slug), ["beta", "alpha"], "position order: beta (1) before alpha (2)");
  const removed = await client.removeCollectionProduct(ownerTokenA, storeA, collection.id, productA1);
  assert.equal(removed.removed, 1);
  const removedAgain = await client.removeCollectionProduct(ownerTokenA, storeA, collection.id, productA1);
  assert.equal(removedAgain.removed, 0);
  await expectError(client.getCollection(ownerTokenB, storeA, collection.id), 404, "not_found");
  await expectError(client.getCollection(ownerTokenA, storeA, randomUUID()), 404, "not_found");
  // The DB trigger refuses a cross-store membership even by raw SQL.
  await assert.rejects(
    asOrg(ctx.app, orgA, (c) => c.query("INSERT INTO collection_products (collection_id, product_id) VALUES ($1, $2)", [collection.id, productB1])),
    (err) => /does not belong to the collection's store/.test(err.message),
  );
});

test("ms-collections: publish/unpublish drive the machine; wrong state 409; cross-org 404; customer 403; audits written", { skip: !hasDb && skipReason }, async () => {
  const collection = await client.createCollection(ownerTokenA, storeA, { kind: "category", slug: "publish-test", title: "Publish Test" });
  const published = await client.publishCollection(ownerTokenA, storeA, collection.id);
  assert.equal(published.status, "published");
  await expectError(client.publishCollection(ownerTokenA, storeA, collection.id), 409, "collection_not_draft");
  const draft = await client.unpublishCollection(ownerTokenA, storeA, collection.id);
  assert.equal(draft.status, "draft");
  await expectError(client.unpublishCollection(ownerTokenA, storeA, collection.id), 409, "collection_not_published");
  await expectError(client.publishCollection(ownerTokenB, storeA, collection.id), 404, "not_found");
  await expectError(client.publishCollection(customerTokenA, storeA, collection.id), 403, "forbidden");
  await expectError(client.publishCollection(ownerTokenA, storeA, randomUUID()), 404, "not_found");
  const { rows: audits } = await asOrg(ctx.app, orgA, (c) =>
    c.query("SELECT action FROM audit_events WHERE org_id = $1 AND entity_id = $2 ORDER BY created_at ASC", [orgA, collection.id]),
  );
  assert.deepEqual(audits.map((r) => r.action), ["collection_created", "collection_published", "collection_unpublished"]);
});
