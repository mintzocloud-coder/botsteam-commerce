import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-Postgres + real-HTTP tests for Phase 6 workstream E
// (translations). A store enables languages (store_locales); an AI
// translation job drafts a translation (born draft, owner-approved,
// only a published one ever renders). Machine translation is a
// draft until a human approves it — a wrong translation on a PDP is
// a wrong product. Test files run serially (--test-concurrency=1)
// because every file resets the same disposable database.

let ctx;
let storefront;
let port;
process.env.CSRF_SECRET = "test-csrf-secret";

const HOST = "translations.example.test";
let orgId;
let orgBId;
let storeId;
let ownerToken;
let ownerBToken;
let translationId;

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
const pdp = (path) => request({ path });

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  orgBId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "trans-org", "Trans Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "trans-brand", "Trans Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "trans-store", "Trans Store"],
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
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgBId, "trans-other", "Trans Other"]);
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

test("translations: enabling Hindi and drafting translates the name, test-tagged", { skip: !hasDb && skipReason }, async () => {
  const enabled = await asAdminPath("/admin/locales", "POST", { store_id: storeId, locale: "hi" });
  assert.equal(enabled.status, 303);
  const created = await asAdminPath("/admin/translations", "POST", { store_id: storeId, subject_type: "product", subject_slug: "alpha", field: "name", locale: "hi" });
  assert.equal(created.status, 303);
  assert.match(created.location, /^\/admin\/translations\/[0-9a-f-]{36}$/);
  translationId = created.location.split("/").pop();
  const detail = await asAdminPath(`/admin/translations/${translationId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /Status: draft/);
  assert.match(detail.body, /Source:<\/strong> Alpha/);
  assert.match(detail.body, /Translation:<\/strong> \[TEST:hi\] Alpha/);
  let jobStatus;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT j.status FROM translations t JOIN ai_jobs j ON j.id = t.ai_job_id WHERE t.id = $1", [translationId]);
    jobStatus = row?.status;
  });
  assert.equal(jobStatus, "succeeded");
});

test("translations: a draft never renders; approve -> publish renders Hindi on the PDP", { skip: !hasDb && skipReason }, async () => {
  const before = await pdp("/products/alpha?lang=hi");
  assert.equal(before.status, 200);
  assert.match(before.body, /<h1>Alpha<\/h1>/);
  assert.doesNotMatch(before.body, /\[TEST:hi\]/);
  const approved = await asAdminPath(`/admin/translations/${translationId}/approve`, "POST");
  assert.equal(approved.status, 303);
  const published = await asAdminPath(`/admin/translations/${translationId}/publish`, "POST");
  assert.equal(published.status, 303);
  const after = await pdp("/products/alpha?lang=hi");
  assert.equal(after.status, 200);
  assert.match(after.body, /<h1>\[TEST:hi\] Alpha<\/h1>/);
  assert.match(after.body, /Read in:/);
  assert.match(after.body, /Hindi/);
  // A language the store never enabled falls back to English.
  const gujarati = await pdp("/products/alpha?lang=gu");
  assert.match(gujarati.body, /<h1>Alpha<\/h1>/);
  // And without a language the store stays English by default.
  const plain = await pdp("/products/alpha");
  assert.match(plain.body, /<h1>Alpha<\/h1>/);
});

test("translations: a second draft for the same field and language is refused", { skip: !hasDb && skipReason }, async () => {
  const again = await asAdminPath("/admin/translations", "POST", { store_id: storeId, subject_type: "product", subject_slug: "alpha", field: "name", locale: "hi" });
  assert.equal(again.status, 200);
  assert.match(again.body, /already exists/);
});

test("translations: publishing from draft is a 404; another org's admin gets a 404", { skip: !hasDb && skipReason }, async () => {
  const created = await asAdminPath("/admin/translations", "POST", { store_id: storeId, subject_type: "product", subject_slug: "alpha", field: "description", locale: "hi" });
  assert.equal(created.status, 303);
  const secondId = created.location.split("/").pop();
  const jumped = await asAdminPath(`/admin/translations/${secondId}/publish`, "POST");
  assert.equal(jumped.status, 404);
  const other = await asAdminBPath(`/admin/translations/${translationId}`);
  assert.equal(other.status, 404);
});

test("translations: enabling the same language twice is idempotent", { skip: !hasDb && skipReason }, async () => {
  const again = await asAdminPath("/admin/locales", "POST", { store_id: storeId, locale: "hi" });
  assert.equal(again.status, 303);
  const page = await asAdminPath(`/admin/locales?store=${storeId}`);
  assert.equal(page.status, 200);
  assert.equal((page.body.match(/Hindi \(hi\)/g) ?? []).length, 1);
});
