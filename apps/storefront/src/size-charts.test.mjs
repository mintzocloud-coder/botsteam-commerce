import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-Postgres + real-HTTP tests for Phase 6 workstream C (migration
// 0028). A size chart is the store's own measurements; the AI draft
// advises structure only — the numbers are always the owner's. Only
// a published chart ever shows on a PDP. Test files run serially
// (--test-concurrency=1) because every file resets the same
// disposable database.

let ctx;
let storefront;
let port;
process.env.CSRF_SECRET = "test-csrf-secret";

const HOST = "sizecharts.example.test";
let orgId;
let orgBId;
let storeId;
let categoryId;
let ownerToken;
let ownerBToken;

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
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "charts-org", "Charts Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "charts-brand", "Charts Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "charts-store", "Charts Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [store.id, "alpha", "Alpha"]);
    await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'INR', 'active')", [product.id, "ALPHA-1"]);
    const { rows: [cat] } = await c.query(
      "INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, 'category', 'shirts', 'Shirts', 'published') RETURNING id",
      [orgId, store.id],
    );
    categoryId = cat.id;
    await c.query("INSERT INTO collection_products (collection_id, product_id, position) VALUES ($1, $2, 0)", [cat.id, product.id]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
  });
  await asOrg(ctx.app, orgBId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgBId, "charts-other", "Charts Other"]);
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

let chartId;

test("size charts: a manual chart is born draft and stays off the PDP until published", { skip: !hasDb && skipReason }, async () => {
  const form = await asAdminPath("/admin/size-charts/new");
  assert.equal(form.status, 200);
  assert.match(form.body, /New size chart/);
  const created = await asAdminPath("/admin/size-charts", "POST", {
    store_id: storeId, name: "Shirts", category_id: categoryId,
    rows: "S | chest_cm=92, length_cm=66\nM | chest_cm=96, length_cm=68",
  });
  assert.equal(created.status, 303);
  chartId = created.location.split("/").pop();
  const detail = await asAdminPath(`/admin/size-charts/${chartId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /Shirts/);
  assert.match(detail.body, /draft/);
  assert.match(detail.body, /chest_cm=92/);
  assert.match(detail.body, /Approve/);
  // Drafts never render on the PDP.
  const before = await pdp("alpha");
  assert.equal(before.status, 200);
  assert.doesNotMatch(before.body, /Size chart/);
  // Draft cannot jump to published.
  const jump = await asAdminPath(`/admin/size-charts/${chartId}/publish`, "POST");
  assert.equal(jump.status, 404);
  const approved = await asAdminPath(`/admin/size-charts/${chartId}/approve`, "POST");
  assert.equal(approved.status, 303);
  const published = await asAdminPath(`/admin/size-charts/${chartId}/publish`, "POST");
  assert.equal(published.status, 303);
  const after = await pdp("alpha");
  assert.match(after.body, /Size chart — Shirts/);
  assert.match(after.body, /<td>M<\/td>/);
  assert.match(after.body, /<td>96<\/td>/);
  assert.match(after.body, /<td>68<\/td>/);
});

test("size charts: an AI draft advises structure and leaves an ai_job trail, numbers stay the owner's", { skip: !hasDb && skipReason }, async () => {
  const created = await asAdminPath("/admin/size-charts", "POST", {
    store_id: storeId, name: "AI Shirts", category_id: categoryId, ai_draft: "1",
    rows: "L | chest_cm=100, length_cm=70",
  });
  assert.equal(created.status, 303);
  const id = created.location.split("/").pop();
  const detail = await asAdminPath(`/admin/size-charts/${id}`);
  assert.match(detail.body, /ai_draft/);
  assert.match(detail.body, /\[TEST\]/);
  assert.match(detail.body, /chest_cm=100/);
  const { rows } = await asOrg(ctx.app, orgId, async (c) => {
    const r = await c.query("SELECT kind, provider, status FROM ai_jobs WHERE kind = 'text' AND provider = 'test' ORDER BY created_at DESC LIMIT 1");
    return r;
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "succeeded");
  // The AI-drafted chart is a draft too — it does not hijack the PDP.
  const page = await pdp("alpha");
  assert.match(page.body, /Size chart — Shirts/);
  assert.doesNotMatch(page.body, /AI Shirts/);
});

test("size charts: a product override wins over the category chart; bad rows are refused in plain words", { skip: !hasDb && skipReason }, async () => {
  const created = await asAdminPath("/admin/size-charts", "POST", {
    store_id: storeId, name: "Alpha fit",
    rows: "M | chest_cm=90, length_cm=64",
  });
  assert.equal(created.status, 303);
  const id = created.location.split("/").pop();
  const assigned = await asAdminPath(`/admin/size-charts/${id}/assign`, "POST", { product_slug: "alpha" });
  assert.equal(assigned.status, 303);
  await asAdminPath(`/admin/size-charts/${id}/approve`, "POST");
  await asAdminPath(`/admin/size-charts/${id}/publish`, "POST");
  const page = await pdp("alpha");
  assert.match(page.body, /Size chart — Alpha fit/);
  assert.match(page.body, /<td>90<\/td>/);
  assert.doesNotMatch(page.body, /Size chart — Shirts/);
  // A bad rows line is refused with the line named, and nothing is saved.
  const bad = await asAdminPath("/admin/size-charts", "POST", {
    store_id: storeId, name: "Broken", rows: "M chest_cm=96",
  });
  assert.equal(bad.status, 200);
  assert.match(bad.body, /Not saved/);
  assert.match(bad.body, /M chest_cm=96/);
  const { rows } = await asOrg(ctx.app, orgId, async (c) => {
    const r = await c.query("SELECT COUNT(*)::int AS n FROM size_charts WHERE name = 'Broken'");
    return r;
  });
  assert.equal(rows[0].n, 0);
  // Another org's admin sees nothing.
  const other = await asAdminBPath(`/admin/size-charts/${id}`);
  assert.equal(other.status, 404);
});
