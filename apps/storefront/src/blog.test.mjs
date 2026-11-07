import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";

// Real-Postgres + real-HTTP tests for Master Spec Phase 2 blog
// (migration 0024 posts). Only published posts are public; a draft
// or archived post is a 404, exactly like a draft product. Test
// files run serially (--test-concurrency=1) because every file
// resets the same disposable database.

let ctx;
let storefront;
let port;
const HOST = "blog.example.test";
let orgId;
let storeId;

function request({ path }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method: "GET", headers: { host: HOST } }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.end();
  });
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "blog-org", "Blog Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "blog-brand", "Blog Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "blog-store", "Blog Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    await c.query(
      "INSERT INTO posts (org_id, store_id, slug, title, body, status, published_at) VALUES ($1, $2, 'how-to-pick-a-tent', 'How to pick a tent', $3, 'published', now() - interval '1 day')",
      [orgId, store.id, "First paragraph.\n\nSecond paragraph with <script>alert(1)</script> in it."],
    );
    await c.query(
      "INSERT INTO posts (org_id, store_id, slug, title, body, status) VALUES ($1, $2, 'draft-guide', 'Draft guide', 'Not live yet.', 'draft')",
      [orgId, store.id],
    );
    await c.query(
      "INSERT INTO posts (org_id, store_id, slug, title, body, status) VALUES ($1, $2, 'old-guide', 'Old guide', 'Retired.', 'draft')",
      [orgId, store.id],
    );
    await c.query("UPDATE posts SET status = 'archived' WHERE slug = 'old-guide'");
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("blog: the list shows published posts only", { skip: !hasDb && skipReason }, async () => {
  const res = await request({ path: "/blog" });
  assert.equal(res.status, 200);
  assert.match(res.body, /How to pick a tent/);
  assert.match(res.body, /\/blog\/how-to-pick-a-tent/);
  assert.doesNotMatch(res.body, /Draft guide/);
  assert.doesNotMatch(res.body, /Old guide/);
});

test("blog: a published post renders its paragraphs, escaped", { skip: !hasDb && skipReason }, async () => {
  const res = await request({ path: "/blog/how-to-pick-a-tent" });
  assert.equal(res.status, 200);
  assert.match(res.body, /First paragraph\./);
  assert.match(res.body, /Second paragraph with/);
  assert.doesNotMatch(res.body, /<script>alert\(1\)<\/script>/);
  assert.match(res.body, /&lt;script&gt;/);
});

test("blog: a draft or archived post is a 404, like a draft product", { skip: !hasDb && skipReason }, async () => {
  const draft = await request({ path: "/blog/draft-guide" });
  assert.equal(draft.status, 404);
  const archived = await request({ path: "/blog/old-guide" });
  assert.equal(archived.status, 404);
  const missing = await request({ path: "/blog/no-such-post" });
  assert.equal(missing.status, 404);
});

test("blog: the sitemap lists published posts only", { skip: !hasDb && skipReason }, async () => {
  const res = await request({ path: "/sitemap.xml" });
  assert.equal(res.status, 200);
  assert.match(res.body, /\/blog\/how-to-pick-a-tent/);
  assert.doesNotMatch(res.body, /draft-guide/);
  assert.doesNotMatch(res.body, /old-guide/);
});
