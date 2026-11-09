// @botsteam-commerce/commerce-core — No-API Supplier Fallback Kit
// tests (Wave 0073).
// Real-Postgres tests. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=<redacted>
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { registerSupplier } from "./supplier-capabilities.mjs";
import { decideApproval } from "./ai-manager.mjs";
import { SCHEDULER_JOBS, listSchedulerJobs, runScheduler } from "./scheduler.mjs";
import * as fallbacksModule from "./supplier-fallbacks.mjs";
import {
  FALLBACK_KINDS,
  FALLBACK_STATUSES,
  registerFallback,
  setFallbackStatus,
  getFallbacksForSupplier,
  validateCsvImport,
  commitCsvImport,
  exportSupplierOrders,
  registerSupplierFeed,
  listSupplierFeeds,
  refreshSupplierFeed,
  runSupplierFeedRefresh,
  parseSupplierFeed,
  registerWebhookConfig,
  receiveSupplierWebhook,
  prepareBrowserTask,
  approveBrowserTask,
  markBrowserTaskExecuted,
  confirmBrowserTask,
  failBrowserTask,
  recordInternalEndpoint,
  executeInternalEndpoint,
  createApiRequest,
  sendApiRequest,
  resolveApiRequest,
} from "./supplier-fallbacks.mjs";

const TABLES = [
  "supplier_fallbacks", "supplier_csv_imports", "supplier_order_exports",
  "supplier_feeds", "supplier_feed_runs", "supplier_webhook_configs",
  "supplier_webhook_events", "supplier_browser_tasks",
  "supplier_internal_endpoints", "partner_api_requests",
];
const EXPECTED_COLUMNS = {
  supplier_fallbacks: ["id", "org_id", "supplier_id", "kind", "status", "config", "verified_at", "verified_by", "notes", "created_at", "updated_at"],
  supplier_csv_imports: ["id", "org_id", "supplier_id", "status", "total_rows", "valid_rows", "error_rows", "error_report", "created_at", "updated_at"],
  supplier_order_exports: ["id", "org_id", "supplier_id", "format", "row_count", "content_hash", "created_at"],
  supplier_feeds: ["id", "org_id", "supplier_id", "feed_url", "kind", "status", "last_fetched_at", "last_status", "last_error", "created_at", "updated_at"],
  supplier_feed_runs: ["id", "org_id", "feed_id", "status", "fetched", "upserted", "stale", "failed", "error", "created_at"],
  supplier_webhook_configs: ["id", "org_id", "supplier_id", "slug", "secret_ref", "signature_scheme", "status", "created_at", "updated_at"],
  supplier_webhook_events: ["id", "org_id", "config_id", "event_type", "payload_hash", "status", "reason", "created_at"],
  supplier_browser_tasks: ["id", "org_id", "supplier_id", "purchase_id", "payload", "status", "approval_id", "actor_ref", "reason", "note", "created_at", "updated_at"],
  supplier_internal_endpoints: ["id", "org_id", "supplier_id", "method", "url_pattern", "observed_at", "verification_status", "notes", "created_at"],
  partner_api_requests: ["id", "org_id", "supplier_id", "contact", "status", "draft_email", "sent_at", "reply_notes", "vault_ref", "created_at", "updated_at"],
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

async function seedOrg(orgId, slug) {
  return asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, `${slug}-product`, `${slug} Product`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-SKU`],
    );
    const supplier = await registerSupplier(c, orgId, { name: `${slug} Supplier`, adapter: "test" });
    return { store, variant, supplier };
  });
}

async function seedPurchase(orgId, store, supplierId, { slug, status = "draft", costMinor = 2500 } = {}) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, tokenHash(`${slug}-cart`)],
    );
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
      [cart.id],
    );
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, total_minor) VALUES ($1, $2, $3, 'placed', 'USD', 1999) RETURNING id",
      [store.id, checkout.id, `ORD-${slug}`],
    );
    const { rows: [purchase] } = await c.query(
      "INSERT INTO supplier_purchases (order_id, supplier_id, status, cost_minor, currency) VALUES ($1, $2, 'draft', $3, 'USD') RETURNING *",
      [order.id, supplierId, costMinor],
    );
    // supplier_purchases starts at 'draft' (enforce_state_transition
    // trigger) — walk the legal edges to the requested status.
    if (status === "placed" || status === "confirmed") {
      await c.query("UPDATE supplier_purchases SET status = 'placed' WHERE id = $1", [purchase.id]);
    }
    if (status === "confirmed") {
      await c.query("UPDATE supplier_purchases SET status = 'confirmed' WHERE id = $1", [purchase.id]);
    }
    purchase.status = status;
    return { order, purchase };
  });
}

async function countSupplierProducts(orgId, supplierId) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query(
      "SELECT COUNT(*)::int AS n FROM supplier_products WHERE supplier_id = $1",
      [supplierId],
    );
    return row.n;
  });
}

async function countRows(table, orgId, extraWhere = "", params = []) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query(
      `SELECT COUNT(*)::int AS n FROM ${table} WHERE org_id = $1 ${extraWhere}`,
      [orgId, ...params],
    );
    return row.n;
  });
}

test("supplier-fallbacks: migration 0073 creates all 10 tables with the expected columns, RLS forced, state total 841", { skip: !hasDb && skipReason }, async () => {
  for (const table of TABLES) {
    const { rows } = await ctx.app.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position",
      [table],
    );
    assert.deepEqual(rows.map((r) => r.column_name), EXPECTED_COLUMNS[table], `${table} columns`);
    const { rows: [rls] } = await ctx.app.query(
      "SELECT relforcerowsecurity AS forced FROM pg_class WHERE relname = $1",
      [table],
    );
    assert.equal(rls.forced, true, `${table} has RLS FORCED`);
    const { rows: policies } = await ctx.app.query(
      "SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = $1",
      [table],
    );
    assert.deepEqual(policies.map((p) => p.policyname), ["org_isolation"], `${table} has the org_isolation policy`);
  }
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "771 (through 0072) + 35 (0073: 11 supplier_fallbacks + 3 supplier_csv_imports + 7 supplier_browser_tasks + 4 supplier_feeds + 3 supplier_webhook_events + 7 partner_api_requests) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases) + 16 (0075: 5 telegram_bots + 5 telegram_monitored_channels + 3 telegram_chats + 3 telegram_listings)");
  const { rows } = await ctx.app.query(
    "SELECT entity, COUNT(*)::int AS n FROM state_transitions WHERE entity IN ('supplier_fallbacks', 'supplier_csv_imports', 'supplier_browser_tasks', 'supplier_feeds', 'supplier_webhook_events', 'partner_api_requests') GROUP BY entity ORDER BY entity",
  );
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.entity, r.n])), {
    partner_api_requests: 7,
    supplier_browser_tasks: 7,
    supplier_csv_imports: 3,
    supplier_fallbacks: 11,
    supplier_feeds: 4,
    supplier_webhook_events: 3,
  });
});

// ---- 1. Registry ----

test("supplier-fallbacks: registry kinds, defaults, status machine, internal_api never above experimental", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { supplier } = await seedOrg(orgId, "reg");
  assert.deepEqual(FALLBACK_KINDS, ["csv", "feed", "webhook", "browser_assisted", "internal_api", "api_request"]);
  assert.deepEqual(FALLBACK_STATUSES, ["ready", "configured", "experimental", "not_available", "blocked"]);
  const csv = await asOrg(ctx.app, orgId, (c) => registerFallback(c, orgId, supplier.id, "csv", { source: "manual" }));
  assert.equal(csv.status, "configured");
  const internal = await asOrg(ctx.app, orgId, (c) => registerFallback(c, orgId, supplier.id, "internal_api", { base_url: "https://supplier.example.test" }));
  assert.equal(internal.status, "experimental");
  // internal_api can never move above experimental.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => setFallbackStatus(c, orgId, internal.id, "ready", "owner")),
    (err) => err.code === "internal_api_never_ready",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => setFallbackStatus(c, orgId, internal.id, "configured", "owner")),
    (err) => err.code === "internal_api_never_ready",
  );
  // ...but it may be blocked, and a normal kind may walk configured -> ready.
  const blocked = await asOrg(ctx.app, orgId, (c) => setFallbackStatus(c, orgId, internal.id, "blocked", "owner"));
  assert.equal(blocked.status, "blocked");
  const ready = await asOrg(ctx.app, orgId, (c) => setFallbackStatus(c, orgId, csv.id, "ready", "owner"));
  assert.equal(ready.status, "ready");
  assert.ok(ready.verified_at, "ready stamps verified_at");
  assert.equal(ready.verified_by, "owner");
  // An illegal edge is refused by the machine, not silently applied.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => setFallbackStatus(c, orgId, csv.id, "experimental", "owner")),
    (err) => err.code === "invalid_transition",
  );
  const rows = await asOrg(ctx.app, orgId, (c) => getFallbacksForSupplier(c, orgId, supplier.id));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.kind), ["csv", "internal_api"]);
  // Unknown kind / unknown supplier are refused.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => registerFallback(c, orgId, supplier.id, "pigeon", {})),
    (err) => err instanceof Error,
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => registerFallback(c, orgId, randomUUID(), "csv", {})),
    (err) => err.code === "supplier_not_found",
  );
});

test("supplier-fallbacks: plaintext secrets in fallback config are refused, vault:// refs are allowed", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { supplier } = await seedOrg(orgId, "sec");
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => registerFallback(c, orgId, supplier.id, "webhook", { webhook_secret: "plain-secret-value" })),
    (err) => err.code === "fallback_plaintext_secret_refused",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => registerFallback(c, orgId, supplier.id, "feed", { auth: { api_key: "abc123" } })),
    (err) => err.code === "fallback_plaintext_secret_refused",
  );
  const ok = await asOrg(ctx.app, orgId, (c) => registerFallback(c, orgId, supplier.id, "webhook", { webhook_secret: "vault://supplier/webhook-secret" }));
  assert.equal(ok.config.webhook_secret, "vault://supplier/webhook-secret");
  assert.equal(await countRows("supplier_fallbacks", orgId, "AND kind = 'webhook'"), 1, "only the vault-ref row was stored");
});

// ---- 2. CSV ----

test("supplier-fallbacks: CSV validation is a dry-run — duplicates, bad rows, unknown variants named, nothing written", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { variant, supplier } = await seedOrg(orgId, "csvval");
  const good = [
    { supplier_sku: "CSV-001", title: "Widget One", cost_minor: 1200, currency: "USD", variant_sku: `${"csvval"}-SKU`, is_primary: true },
    { supplier_sku: "CSV-002", title: "Widget Two" },
  ];
  const result = await asOrg(ctx.app, orgId, (c) => validateCsvImport(c, orgId, supplier.id, good));
  assert.equal(result.valid, true);
  assert.equal(result.validCount, 2);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.planned.map((p) => p.action), ["create", "create"]);
  assert.equal(await countSupplierProducts(orgId, supplier.id), 0, "dry-run validation writes nothing");

  const bad = [
    { supplier_sku: "CSV-001", title: "Widget One" },
    { supplier_sku: "CSV-001", title: "Widget One Again" },
    { title: "No SKU At All" },
    { supplier_sku: "CSV-003", title: "Bad Variant", variant_sku: "NOPE-1", cost_minor: 100, currency: "USD" },
    { supplier_sku: "CSV-004", title: "Cost Without Variant", cost_minor: 100, currency: "USD" },
    { supplier_sku: "CSV-005", title: "Negative Cost", variant_sku: `${"csvval"}-SKU`, cost_minor: -5, currency: "USD" },
  ];
  const badResult = await asOrg(ctx.app, orgId, (c) => validateCsvImport(c, orgId, supplier.id, bad));
  assert.equal(badResult.valid, false);
  assert.deepEqual(badResult.errors.map((e) => e.row), [2, 3, 4, 5, 6], "every bad row is named by its 1-based row number");
  assert.match(badResult.errors[0].reason, /appears twice/);
  assert.match(badResult.errors[1].reason, /supplier_sku is required/);
  assert.match(badResult.errors[2].reason, /matches no variant/);
  assert.match(badResult.errors[3].reason, /needs variant_sku/);
  assert.match(badResult.errors[4].reason, />= 0/);
  assert.equal(await countSupplierProducts(orgId, supplier.id), 0, "dry-run validation still writes nothing");
  void variant;
});

test("supplier-fallbacks: CSV commit creates + updates products and offers, primary flips, failed commit records the error report", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { variant, supplier } = await seedOrg(orgId, "csvcom");
  const sku = "csvcom-SKU";
  // First commit: two offers for the same variant, first one primary.
  const first = await asOrg(ctx.app, orgId, (c) => commitCsvImport(c, orgId, supplier.id, [
    { supplier_sku: "SUP-A", title: "Alpha", cost_minor: 1200, currency: "USD", variant_sku: sku, is_primary: true },
    { supplier_sku: "SUP-B", title: "Beta", cost_minor: 1100, currency: "USD", variant_sku: sku },
  ]));
  assert.equal(first.status, "committed");
  assert.deepEqual([first.created, first.updated, first.skipped], [2, 0, 0]);
  const committed = await asOrg(ctx.app, orgId, (c) => c.query(
    "SELECT id, status FROM supplier_csv_imports WHERE id = $1", [first.importId],
  ));
  assert.equal(committed.rows[0].status, "committed");
  // Second commit: SUP-A repriced (update, not create) and SUP-C
  // takes over as primary — the old primary must flip off.
  const second = await asOrg(ctx.app, orgId, (c) => commitCsvImport(c, orgId, supplier.id, [
    { supplier_sku: "SUP-A", title: "Alpha v2", cost_minor: 1250, currency: "USD", variant_sku: sku },
    { supplier_sku: "SUP-C", title: "Gamma", cost_minor: 1000, currency: "USD", variant_sku: sku, is_primary: true },
  ]));
  assert.deepEqual([second.created, second.updated], [1, 1]);
  const offers = await asOrg(ctx.app, orgId, (c) => c.query(
    `SELECT sp.supplier_sku, o.cost_minor, o.is_primary FROM supplier_offers o
      JOIN supplier_products sp ON sp.id = o.supplier_product_id
     WHERE o.variant_id = $1 ORDER BY sp.supplier_sku`,
    [variant.id],
  ));
  assert.deepEqual(offers.rows, [
    { supplier_sku: "SUP-A", cost_minor: 1250, is_primary: false },
    { supplier_sku: "SUP-B", cost_minor: 1100, is_primary: false },
    { supplier_sku: "SUP-C", cost_minor: 1000, is_primary: true },
  ]);
  // Validate-then-commit: an existing sku plans as 'update'.
  const planned = await asOrg(ctx.app, orgId, (c) => validateCsvImport(c, orgId, supplier.id, [
    { supplier_sku: "SUP-A", title: "Alpha v3" },
  ]));
  assert.equal(planned.planned[0].action, "update");
  // A failed commit writes NOTHING and records the error report.
  const failed = await asOrg(ctx.app, orgId, (c) => commitCsvImport(c, orgId, supplier.id, [
    { supplier_sku: "SUP-D", title: "Delta" },
    { supplier_sku: "SUP-E" },
  ]));
  assert.equal(failed.status, "failed");
  assert.equal(failed.skipped, 1);
  assert.equal(failed.errors[0].row, 2);
  const failedRow = await asOrg(ctx.app, orgId, (c) => c.query(
    "SELECT status, total_rows, error_rows, error_report FROM supplier_csv_imports WHERE id = $1", [failed.importId],
  ));
  assert.equal(failedRow.rows[0].status, "failed");
  assert.equal(failedRow.rows[0].total_rows, 2);
  assert.equal(failedRow.rows[0].error_rows, 1);
  assert.equal(failedRow.rows[0].error_report.errors[0].row, 2);
  assert.match(failedRow.rows[0].error_report.errors[0].reason, /title is required/);
  const productCount = await asOrg(ctx.app, orgId, (c) => c.query(
    "SELECT COUNT(*)::int AS n FROM supplier_products WHERE supplier_id = $1", [supplier.id],
  ));
  assert.equal(productCount.rows[0].n, 3, "the failed commit created nothing (SUP-D included)");
  // An unknown importId is refused, never silently re-created.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => commitCsvImport(c, orgId, supplier.id, [{ supplier_sku: "SUP-Z", title: "Zed" }], randomUUID())),
    (err) => err.code === "csv_import_not_found",
  );
  // An existing draft import row is updated in place.
  const draftId = await asOrg(ctx.app, orgId, (c) => c.query(
    "INSERT INTO supplier_csv_imports (org_id, supplier_id, status) VALUES ($1, $2, 'draft') RETURNING id",
    [orgId, supplier.id],
  )).then((r) => r.rows[0].id);
  const viaDraft = await asOrg(ctx.app, orgId, (c) => commitCsvImport(c, orgId, supplier.id, [
    { supplier_sku: "SUP-F", title: "Foxtrot" },
  ], draftId));
  assert.equal(viaDraft.importId, draftId);
  assert.equal(viaDraft.status, "committed");
});

test("supplier-fallbacks: order export is built from real pending purchases only, hash matches, audit row recorded", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, supplier } = await seedOrg(orgId, "exp");
  const draft = await seedPurchase(orgId, store, supplier.id, { slug: "exp-draft", status: "draft", costMinor: 2500 });
  const placed = await seedPurchase(orgId, store, supplier.id, { slug: "exp-placed", status: "placed", costMinor: 3100 });
  const confirmed = await seedPurchase(orgId, store, supplier.id, { slug: "exp-conf", status: "confirmed", costMinor: 9999 });
  const exported = await asOrg(ctx.app, orgId, (c) => exportSupplierOrders(c, orgId, supplier.id));
  assert.equal(exported.count, 2);
  assert.equal(exported.hash, createHash("sha256").update(exported.csv, "utf8").digest("hex"));
  assert.match(exported.csv, /purchase_id,order_id,order_number/);
  assert.ok(exported.csv.includes(draft.purchase.id), "draft purchase exported");
  assert.ok(exported.csv.includes(placed.purchase.id), "placed purchase exported");
  assert.ok(!exported.csv.includes(confirmed.purchase.id), "confirmed purchase is NOT re-exported");
  assert.ok(exported.csv.includes("2500") && exported.csv.includes("3100"), "real cost_minor values, integer minor units");
  assert.ok(!exported.csv.includes("9999"), "confirmed cost never appears");
  const audit = await asOrg(ctx.app, orgId, (c) => c.query(
    "SELECT format, row_count, content_hash FROM supplier_order_exports WHERE id = $1", [exported.exportId],
  ));
  assert.deepEqual(audit.rows[0], { format: "csv", row_count: 2, content_hash: exported.hash });
  // Re-export regenerates the same content (nothing stored to go stale).
  const again = await asOrg(ctx.app, orgId, (c) => exportSupplierOrders(c, orgId, supplier.id));
  assert.equal(again.hash, exported.hash, "content regenerated on demand is identical");
});

// ---- 3. Feeds ----

const RSS_STUB = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Supplier Feed</title>
<item><title>Feed Widget One</title><link>https://supplier.example.test/p/FEED-001</link><guid>FEED-001</guid></item>
<item><title>Feed Widget Two</title><link>https://supplier.example.test/p/FEED-002</link><guid>FEED-002</guid></item>
</channel></rss>`;

test("supplier-fallbacks: feed refresh diff-upserts, counts stale, failed fetch deletes nothing and records the run", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { supplier } = await seedOrg(orgId, "feed");
  const feed = await asOrg(ctx.app, orgId, (c) => registerSupplierFeed(c, orgId, supplier.id, "https://supplier.example.test/feed.xml", "rss"));
  assert.equal(feed.status, "active");
  // One pre-existing product the feed will NOT list (goes stale),
  // one the feed WILL list (gets its title updated).
  await asOrg(ctx.app, orgId, (c) => c.query(
    "INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'FEED-001', 'Old Title'), ($1, 'FEED-OLD', 'Gone From Feed')",
    [supplier.id],
  ));
  const stubFetch = async () => ({ ok: true, status: 200, body: RSS_STUB, contentType: "application/rss+xml" });
  const result = await asOrg(ctx.app, orgId, (c) => refreshSupplierFeed(c, orgId, feed.id, stubFetch));
  assert.deepEqual(
    { fetched: result.fetched, upserted: result.upserted, stale: result.stale, failed: result.failed, status: result.status },
    { fetched: 2, upserted: 2, stale: 1, failed: 0, status: "succeeded" },
  );
  const titles = await asOrg(ctx.app, orgId, (c) => c.query(
    "SELECT supplier_sku, title FROM supplier_products WHERE supplier_id = $1 ORDER BY supplier_sku", [supplier.id],
  ));
  assert.deepEqual(titles.rows, [
    { supplier_sku: "FEED-001", title: "Feed Widget One" },
    { supplier_sku: "FEED-002", title: "Feed Widget Two" },
    { supplier_sku: "FEED-OLD", title: "Gone From Feed" },
  ]);
  const run = await asOrg(ctx.app, orgId, (c) => c.query(
    "SELECT status, fetched, upserted, stale FROM supplier_feed_runs WHERE id = $1", [result.runId],
  ));
  assert.deepEqual(run.rows[0], { status: "succeeded", fetched: 2, upserted: 2, stale: 1 });
  // A failed fetch records a failed run and NEVER deletes anything.
  const beforeCount = await asOrg(ctx.app, orgId, (c) => c.query(
    "SELECT COUNT(*)::int AS n FROM supplier_products WHERE supplier_id = $1", [supplier.id],
  ));
  const failingFetch = async () => { throw new Error("connection reset"); };
  const failedResult = await asOrg(ctx.app, orgId, (c) => refreshSupplierFeed(c, orgId, feed.id, failingFetch));
  assert.equal(failedResult.status, "failed");
  assert.deepEqual([failedResult.fetched, failedResult.upserted, failedResult.failed], [0, 0, 1]);
  const afterCount = await asOrg(ctx.app, orgId, (c) => c.query(
    "SELECT COUNT(*)::int AS n FROM supplier_products WHERE supplier_id = $1", [supplier.id],
  ));
  assert.equal(afterCount.rows[0].n, beforeCount.rows[0].n, "failed fetch deleted nothing");
  const feedRow = await asOrg(ctx.app, orgId, (c) => c.query(
    "SELECT status, last_status FROM supplier_feeds WHERE id = $1", [feed.id],
  ));
  assert.deepEqual(feedRow.rows[0], { status: "failed", last_status: "failed" });
  const failedRun = await asOrg(ctx.app, orgId, (c) => c.query(
    "SELECT status, error FROM supplier_feed_runs WHERE id = $1", [failedResult.runId],
  ));
  assert.equal(failedRun.rows[0].status, "failed");
  assert.match(failedRun.rows[0].error, /feed_fetch_failed/);
  // A good refresh again walks the feed failed -> active.
  const recovered = await asOrg(ctx.app, orgId, (c) => refreshSupplierFeed(c, orgId, feed.id, stubFetch));
  assert.equal(recovered.status, "succeeded");
  const recoveredFeed = await asOrg(ctx.app, orgId, (c) => c.query(
    "SELECT status FROM supplier_feeds WHERE id = $1", [feed.id],
  ));
  assert.equal(recoveredFeed.rows[0].status, "active");
  // A non-200 fetch is a failed run too.
  const httpFail = await asOrg(ctx.app, orgId, (c) => refreshSupplierFeed(c, orgId, feed.id, async () => ({ ok: false, status: 500, body: "boom", contentType: "text/plain" })));
  assert.equal(httpFail.status, "failed");
});

test("supplier-fallbacks: feed parsing covers JSON + sitemap, and the scheduler sweep refreshes all active feeds", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { supplier } = await seedOrg(orgId, "feed2");
  const jsonItems = parseSupplierFeed("json", JSON.stringify({
    items: [
      { sku: "JSON-001", title: "JSON Widget", url: "https://supplier.example.test/p/JSON-001" },
      { id: "JSON-002", title: "JSON Widget Two" },
    ],
  }));
  assert.deepEqual(jsonItems, [
    { sku: "JSON-001", title: "JSON Widget", url: "https://supplier.example.test/p/JSON-001" },
    { sku: "JSON-002", title: "JSON Widget Two", url: null },
  ]);
  assert.throws(() => parseSupplierFeed("json", "{not json"), (err) => err.code === "feed_parse_failed");
  const sitemapItems = parseSupplierFeed("sitemap", `<?xml version="1.0"?><urlset><url><loc>https://supplier.example.test/p/MAP-001</loc></url><url><loc>https://supplier.example.test/p/MAP-002?x=1</loc></url></urlset>`);
  assert.deepEqual(sitemapItems, [
    { sku: "MAP-001", title: "MAP-001", url: "https://supplier.example.test/p/MAP-001" },
    { sku: "MAP-002", title: "MAP-002", url: "https://supplier.example.test/p/MAP-002?x=1" },
  ]);
  const feed = await asOrg(ctx.app, orgId, (c) => registerSupplierFeed(c, orgId, supplier.id, "https://supplier.example.test/feed.json", "json"));
  const stubFetch = async () => ({
    ok: true, status: 200,
    body: JSON.stringify({ items: [{ sku: "JSON-001", title: "JSON Widget" }] }),
    contentType: "application/json",
  });
  const sweep = await asOrg(ctx.app, orgId, (c) => runSupplierFeedRefresh(c, orgId, { fetchFn: stubFetch }));
  assert.equal(sweep.feeds, 1);
  assert.equal(sweep.refreshed.length, 1);
  assert.equal(sweep.refreshed[0].upserted, 1);
  assert.deepEqual(sweep.failed, []);
  const feeds = await asOrg(ctx.app, orgId, (c) => listSupplierFeeds(c, orgId, supplier.id));
  assert.equal(feeds.length, 1);
  assert.equal(feeds[0].id, feed.id);
  // The sweep with no feeds is an empty success, never a failure.
  const orgId2 = randomUUID();
  await seedOrg(orgId2, "feed3");
  const empty = await asOrg(ctx.app, orgId2, (c) => runSupplierFeedRefresh(c, orgId2, { fetchFn: stubFetch }));
  assert.deepEqual(empty, { feeds: 0, refreshed: [], failed: [] });
});

// ---- 3b. Webhooks ----

test("supplier-fallbacks: webhooks fail closed without a config, verify HMAC, and store only the payload hash", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { supplier } = await seedOrg(orgId, "hook");
  const rawBody = JSON.stringify({ event: "order_shipped", order_ref: "ORD-1", buyer_email: "buyer@example.test" });
  const noConfig = await asOrg(ctx.app, orgId, (c) => receiveSupplierWebhook(c, orgId, "missing-slug", {}, rawBody));
  assert.deepEqual(noConfig, { accepted: false, status: "rejected", reason: "webhook_not_configured", eventId: null });
  // Plaintext webhook secrets are refused at registration.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => registerWebhookConfig(c, orgId, supplier.id, { slug: "bad", secretRef: "plain-secret" })),
    (err) => err.code === "webhook_plaintext_secret_refused",
  );
  const config = await asOrg(ctx.app, orgId, (c) => registerWebhookConfig(c, orgId, supplier.id, {
    slug: "supplier-events", secretRef: "vault://supplier/webhook-secret", signatureScheme: "hmac-sha256",
  }));
  const secret = "test-webhook-secret";
  const resolveSecret = async (ref) => (ref === "vault://supplier/webhook-secret" ? secret : null);
  const goodSig = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  // A secret-bearing config with no resolver fails closed.
  const unresolvable = await asOrg(ctx.app, orgId, (c) => receiveSupplierWebhook(c, orgId, config.id, { "x-supplier-signature": goodSig }, rawBody));
  assert.equal(unresolvable.accepted, false);
  assert.equal(unresolvable.reason, "webhook_secret_unresolvable");
  // Missing signature / wrong signature are rejected and logged.
  const missing = await asOrg(ctx.app, orgId, (c) => receiveSupplierWebhook(c, orgId, config.id, {}, rawBody, { resolveSecret }));
  assert.deepEqual([missing.accepted, missing.reason], [false, "webhook_signature_missing"]);
  const wrong = await asOrg(ctx.app, orgId, (c) => receiveSupplierWebhook(c, orgId, config.id, { "x-supplier-signature": "0".repeat(64) }, rawBody, { resolveSecret }));
  assert.deepEqual([wrong.accepted, wrong.reason], [false, "webhook_signature_invalid"]);
  // A valid signature is accepted; only the hash is stored.
  const accepted = await asOrg(ctx.app, orgId, (c) => receiveSupplierWebhook(
    c, orgId, config.id,
    { "x-supplier-signature": `sha256=${goodSig}`, "x-event-type": "order_shipped" },
    rawBody, { resolveSecret },
  ));
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.reason, "signature_verified");
  const event = await asOrg(ctx.app, orgId, (c) => c.query(
    "SELECT event_type, payload_hash, status FROM supplier_webhook_events WHERE id = $1", [accepted.eventId],
  ));
  assert.deepEqual(event.rows[0], {
    event_type: "order_shipped",
    payload_hash: createHash("sha256").update(rawBody, "utf8").digest("hex"),
    status: "received",
  });
  const rejectedEvent = await asOrg(ctx.app, orgId, (c) => c.query(
    "SELECT status, reason FROM supplier_webhook_events WHERE id = $1", [wrong.eventId],
  ));
  assert.deepEqual(rejectedEvent.rows[0], { status: "rejected", reason: "webhook_signature_invalid" });
  const allEvents = await asOrg(ctx.app, orgId, (c) => c.query(
    "SELECT COUNT(*)::int AS n FROM supplier_webhook_events WHERE org_id = $1", [orgId],
  ));
  assert.equal(allEvents.rows[0].n, 4, "every event with a config is logged, accepted or rejected");
  // A config with no secret accepts without verification.
  const open = await asOrg(ctx.app, orgId, (c) => registerWebhookConfig(c, orgId, supplier.id, { slug: "open-events", signatureScheme: "none" }));
  const openResult = await asOrg(ctx.app, orgId, (c) => receiveSupplierWebhook(c, orgId, open.id, {}, rawBody));
  assert.equal(openResult.accepted, true);
  assert.equal(openResult.reason, "no_signature_configured");
});

// ---- 4. Browser-assisted tasks ----

test("supplier-fallbacks: browser task machine needs approval, records manual execution, human-only confirm, CAPTCHA stop", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, supplier } = await seedOrg(orgId, "brow");
  const { purchase } = await seedPurchase(orgId, store, supplier.id, { slug: "brow-1", status: "placed", costMinor: 2500 });
  // The module exports NO auto-execution path at all.
  assert.equal(typeof fallbacksModule.executeBrowserTask, "undefined");
  assert.equal(typeof fallbacksModule.runBrowserTask, "undefined");
  assert.equal(typeof fallbacksModule.autoExecuteBrowserTask, "undefined");
  const task = await asOrg(ctx.app, orgId, (c) => prepareBrowserTask(c, orgId, supplier.id, purchase.id, { note: "place this order in the supplier portal" }));
  assert.equal(task.status, "prepared");
  assert.equal(task.payload.purchase_id, purchase.id);
  assert.equal(task.payload.cost_minor, 2500);
  assert.equal(task.payload.currency, "USD");
  assert.equal(task.payload.supplier_name, "brow Supplier");
  assert.equal(task.payload.note, "place this order in the supplier portal");
  // Approving creates the approval and reports that it is needed —
  // the first call returns (it must NOT throw: throwing would roll
  // back the approval it just created under a transactional caller).
  const first = await asOrg(ctx.app, orgId, (c) => approveBrowserTask(c, orgId, task.id, "owner"));
  assert.equal(first.needsApproval, true);
  assert.ok(first.approvalId, "the first call carries the approval to decide");
  assert.equal(first.task.status, "prepared", "still prepared until the approval is approved");
  const approvalId = first.approvalId;
  // A second call with the linked approval still pending throws
  // browser_task_needs_approval (the approval row persists — it
  // was created in the earlier, committed call).
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => approveBrowserTask(c, orgId, task.id, "owner")),
    (err) => err.code === "browser_task_needs_approval" && err.approvalId === approvalId,
  );
  // A rejected approval is not an approval either — including
  // when it is passed in explicitly.
  await asOrg(ctx.app, orgId, (c) => decideApproval(c, orgId, approvalId, "rejected", "owner"));
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => approveBrowserTask(c, orgId, task.id, "owner", approvalId)),
    (err) => err.code === "browser_task_needs_approval",
  );
  // Fresh task + approved approval walks prepared -> approved.
  const task2 = await asOrg(ctx.app, orgId, (c) => prepareBrowserTask(c, orgId, supplier.id, purchase.id, {}));
  const first2 = await asOrg(ctx.app, orgId, (c) => approveBrowserTask(c, orgId, task2.id, "owner"));
  assert.equal(first2.needsApproval, true);
  const approvalId2 = first2.approvalId;
  await asOrg(ctx.app, orgId, (c) => decideApproval(c, orgId, approvalId2, "approved", "owner"));
  const approvedResult = await asOrg(ctx.app, orgId, (c) => approveBrowserTask(c, orgId, task2.id, "owner"));
  assert.equal(approvedResult.needsApproval, false);
  const approved = approvedResult.task;
  assert.equal(approved.status, "approved");
  assert.equal(approved.approval_id, approvalId2);
  // Confirming before execution is refused; execution is recorded as manual only.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => confirmBrowserTask(c, orgId, task2.id, "owner", "done")),
    (err) => err.code === "browser_task_not_executed",
  );
  const executed = await asOrg(ctx.app, orgId, (c) => markBrowserTaskExecuted(c, orgId, task2.id, "owner"));
  assert.equal(executed.status, "executed_manually");
  // 'system' cannot confirm — confirmation is human-only.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => confirmBrowserTask(c, orgId, task2.id, "system", "done")),
    (err) => err.code === "browser_task_confirm_needs_human",
  );
  const confirmed = await asOrg(ctx.app, orgId, (c) => confirmBrowserTask(c, orgId, task2.id, "owner", "order placed, ref SUP-123"));
  assert.equal(confirmed.status, "confirmed");
  assert.equal(confirmed.note, "order placed, ref SUP-123");
  // CAPTCHA stop: a prepared task fails with the named reason.
  const task3 = await asOrg(ctx.app, orgId, (c) => prepareBrowserTask(c, orgId, supplier.id, purchase.id, {}));
  const failed = await asOrg(ctx.app, orgId, (c) => failBrowserTask(c, orgId, task3.id, "owner", "captcha_blocked"));
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason, "captcha_blocked");
  // Unknown failure reasons are refused.
  const task4 = await asOrg(ctx.app, orgId, (c) => prepareBrowserTask(c, orgId, supplier.id, purchase.id, {}));
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => failBrowserTask(c, orgId, task4.id, "owner", "gave_up")),
    (err) => err instanceof Error,
  );
  // Preparing a task for another supplier's purchase is refused.
  const orgId2 = randomUUID();
  const seeded2 = await seedOrg(orgId2, "brow2");
  await assert.rejects(
    asOrg(ctx.app, orgId2, (c) => prepareBrowserTask(c, orgId2, seeded2.supplier.id, purchase.id, {})),
    (err) => err.code === "supplier_purchase_not_found",
  );
});

// ---- 5. Internal API ----

test("supplier-fallbacks: internal endpoints are observed only — execution always throws", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { supplier } = await seedOrg(orgId, "intapi");
  const observed = await asOrg(ctx.app, orgId, (c) => recordInternalEndpoint(
    c, orgId, supplier.id, "POST", "https://supplier.example.test/internal/order", "seen in the supplier dashboard network tab",
  ));
  assert.equal(observed.method, "POST");
  assert.equal(observed.verification_status, "unverified");
  assert.equal(observed.url_pattern, "https://supplier.example.test/internal/order");
  assert.throws(
    () => executeInternalEndpoint(),
    (err) => err.code === "internal_api_execution_refused",
  );
  assert.throws(
    () => executeInternalEndpoint(null, orgId, observed.id),
    (err) => err.code === "internal_api_execution_refused",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => recordInternalEndpoint(c, orgId, supplier.id, "PATCH", "https://x.example.test/", null)),
    (err) => err instanceof Error,
  );
});

// ---- 6. Partner API requests ----

test("supplier-fallbacks: API request lifecycle draft -> sent -> granted needs a vault ref; denied path works", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { supplier } = await seedOrg(orgId, "apireq");
  const { request, draftEmail } = await asOrg(ctx.app, orgId, (c) => createApiRequest(c, orgId, supplier.id, "partners@example.test"));
  assert.equal(request.status, "draft");
  assert.equal(draftEmail, request.draft_email);
  assert.ok(draftEmail.includes("apireq Supplier"), "draft names the real supplier");
  assert.ok(draftEmail.includes("test"), "draft names the real adapter");
  assert.ok(draftEmail.includes("partners@example.test"), "draft names the contact");
  assert.match(draftEmail, /official API/i);
  // Resolving a draft is refused — it must be sent first.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => resolveApiRequest(c, orgId, request.id, "denied", null, "too early")),
    (err) => err.code === "api_request_not_resolvable",
  );
  const sent = await asOrg(ctx.app, orgId, (c) => sendApiRequest(c, orgId, request.id, "owner"));
  assert.equal(sent.status, "sent");
  assert.ok(sent.sent_at, "sent_at stamped");
  // Granted without a vault ref throws; the value is never stored.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => resolveApiRequest(c, orgId, request.id, "granted", null, "they said yes")),
    (err) => err.code === "api_request_granted_needs_vault_ref",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => resolveApiRequest(c, orgId, request.id, "granted", "AKIA-plaintext-key", "they said yes")),
    (err) => err.code === "api_request_granted_needs_vault_ref",
  );
  const granted = await asOrg(ctx.app, orgId, (c) => resolveApiRequest(c, orgId, request.id, "granted", "vault://supplier/api-credentials", "approved by partner team"));
  assert.equal(granted.status, "granted");
  assert.equal(granted.vault_ref, "vault://supplier/api-credentials");
  assert.equal(granted.reply_notes, "approved by partner team");
  // Denied path from sent.
  const { request: request2 } = await asOrg(ctx.app, orgId, (c) => createApiRequest(c, orgId, supplier.id, "partners@example.test"));
  await asOrg(ctx.app, orgId, (c) => sendApiRequest(c, orgId, request2.id, "owner"));
  const denied = await asOrg(ctx.app, orgId, (c) => resolveApiRequest(c, orgId, request2.id, "denied", null, "no public API planned"));
  assert.equal(denied.status, "denied");
  assert.equal(denied.vault_ref, null);
  assert.equal(denied.reply_notes, "no public API planned");
});

// ---- 7. Scheduler ----

test("supplier-fallbacks: scheduler runs supplier_feed_refresh and lists it among the thirty-five jobs", { skip: !hasDb && skipReason }, async () => {
  assert.ok(SCHEDULER_JOBS.includes("supplier_feed_refresh"));
  assert.equal(SCHEDULER_JOBS.length, 35);
  const orgId = randomUUID();
  await seedOrg(orgId, "sched");
  const jobs = await asOrg(ctx.app, orgId, (c) => listSchedulerJobs(c, orgId));
  assert.equal(jobs.length, 35);
  assert.ok(jobs.some((j) => j.job === "supplier_feed_refresh" && j.enabled === true));
  const result = await asOrg(ctx.app, orgId, (c) => runScheduler(c, orgId, { job: "supplier_feed_refresh" }));
  assert.equal(result.job, "supplier_feed_refresh");
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.outcome, { feeds: 0, refreshed: [], failed: [] });
});
