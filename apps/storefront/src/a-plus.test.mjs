import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-Postgres + real-HTTP tests for Phase 6 workstream D (A+
// content). An A+ module set is an ai_content (kind a_plus, subject
// a product): born draft, owner-approved, only a published set ever
// renders on the PDP. Every claim traces to a product field — the
// banner headline is the product name, the comparison rows are the
// real price / brand / category / SKU, and the AI only writes the
// brand-story prose. Test files run serially (--test-concurrency=1)
// because every file resets the same disposable database.

let ctx;
let storefront;
let port;
process.env.CSRF_SECRET = "test-csrf-secret";

const HOST = "aplus.example.test";
let orgId;
let orgBId;
let storeId;
let ownerToken;
let ownerBToken;
let contentId;

const jar = {};
function request({ method = "GET", path, extraCookie, body }) {
  const cookies = { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (method === "POST" && cookies.owner_token) {
    // P8-02: admin POSTs carry the session-bound CSRF token.
    const params = new URLSearchParams(body ?? "");
    params.set("csrf_token", createCsrfToken(cookies.owner_token, process.env.CSRF_SECRET));
    payload = params.toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  } else if (body) {
    payload = new URLSearchParams(body).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        for (const set of res.headers["set-cookie"] ?? []) {
          const [pair] = set.split(";");
          const [k, v] = pair.split("=", 2);
          jar[k] = v;
        }
        resolve({ status: res.statusCode, body: data, headers: res.headers, location: res.headers.location });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const asAdminPath = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${ownerToken}` });
const asAdminBPath = (path) => request({ path, extraCookie: `owner_token=${ownerBToken}` });
const pdp = (slug) => request({ path: `/products/${slug}` });

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  orgBId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "aplus-org", "Aplus Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "alpha-brand", "Alpha Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "aplus-store", "Aplus Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, slug, name, description, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, "alpha", "Alpha", "A sturdy alpha widget"],
    );
    await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'INR', 'active')", [product.id, "ALPHA-1"]);
    const { rows: [cat] } = await c.query(
      "INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, 'category', 'widgets', 'Widgets', 'published') RETURNING id",
      [orgId, store.id],
    );
    await c.query("INSERT INTO collection_products (collection_id, product_id, position) VALUES ($1, $2, 0)", [cat.id, product.id]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
  });
  await asOrg(ctx.app, orgBId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgBId, "aplus-other", "Aplus Other"]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgBId, randomUUID()]);
    ownerBToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgBId, member.id, sha256Hex(ownerBToken)]);
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("a-plus: drafting with AI creates a draft whose claims trace to real product fields", { skip: !hasDb && skipReason }, async () => {
  const created = await asAdminPath("/admin/a-plus", "POST", { store_id: storeId, product_slug: "alpha" });
  assert.equal(created.status, 303);
  assert.match(created.location, /^\/admin\/a-plus\/[0-9a-f-]{36}$/);
  contentId = created.location.split("/").pop();
  const detail = await asAdminPath(`/admin/a-plus/${contentId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /Status: draft/);
  // Banner headline is the product name; comparison rows are real fields.
  assert.match(detail.body, /<h2>Alpha<\/h2>/);
  assert.match(detail.body, /At a glance/);
  assert.match(detail.body, /₹19\.99/);
  assert.match(detail.body, /ALPHA-1/);
  assert.match(detail.body, /Alpha Brand/);
  assert.match(detail.body, /Widgets/);
  // The AI wrote only the brand-story prose — test-tagged, never live yet.
  assert.match(detail.body, /\[TEST\]/);
  // The generation job walked queued -> running -> succeeded.
  let jobStatus;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT j.status FROM ai_contents ac JOIN ai_jobs j ON j.id = ac.job_id WHERE ac.id = $1", [contentId]);
    jobStatus = row?.status;
  });
  assert.equal(jobStatus, "succeeded");
});

test("a-plus: a draft never renders on the PDP; approve -> publish does", { skip: !hasDb && skipReason }, async () => {
  const before = await pdp("alpha");
  assert.equal(before.status, 200);
  assert.doesNotMatch(before.body, /a-plus-content/);
  const approved = await asAdminPath(`/admin/a-plus/${contentId}/approve`, "POST");
  assert.equal(approved.status, 303);
  const published = await asAdminPath(`/admin/a-plus/${contentId}/publish`, "POST");
  assert.equal(published.status, 303);
  const after = await pdp("alpha");
  assert.equal(after.status, 200);
  assert.match(after.body, /a-plus-content/);
  assert.match(after.body, /<h2>Alpha<\/h2>/);
  assert.match(after.body, /At a glance/);
  assert.match(after.body, /₹19\.99/);
  assert.match(after.body, /ALPHA-1/);
  assert.match(after.body, /\[TEST\]/);
});

test("a-plus: publishing from draft is a 404 (no such edge)", { skip: !hasDb && skipReason }, async () => {
  const created = await asAdminPath("/admin/a-plus", "POST", { store_id: storeId, product_slug: "alpha" });
  assert.equal(created.status, 303);
  const secondId = created.location.split("/").pop();
  const jumped = await asAdminPath(`/admin/a-plus/${secondId}/publish`, "POST");
  assert.equal(jumped.status, 404);
});

test("a-plus: another org's admin gets a 404; a missing product slug re-renders the form with a plain error", { skip: !hasDb && skipReason }, async () => {
  const other = await asAdminBPath(`/admin/a-plus/${contentId}`);
  assert.equal(other.status, 404);
  const missing = await asAdminPath("/admin/a-plus", "POST", { store_id: storeId, product_slug: "nope" });
  assert.equal(missing.status, 200);
  assert.match(missing.body, /No product with that slug in this store/);
});
