import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-Postgres + real-HTTP tests for Phase 6 workstream F
// (competitor research). Manual entry + the test adapter only: a
// named competitor, recorded price observations, entered
// assortment, and AI-drafted reports (born draft, owner-approved).
// Every number in a report comes from stored rows — the AI writes
// only the summary prose, and the price change is computed. Test
// files run serially (--test-concurrency=1) because every file
// resets the same disposable database.

let ctx;
let storefront;
let port;
process.env.CSRF_SECRET = "test-csrf-secret";

const HOST = "competitors.example.test";
let orgId;
let orgBId;
let storeId;
let ownerToken;
let ownerBToken;
let competitorId;
let priceReportId;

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

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  orgBId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "comp-org", "Comp Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "comp-brand", "Comp Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "comp-store", "Comp Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, slug, name, description, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, "alpha", "Alpha", "A sturdy alpha widget"],
    );
    await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'INR', 'active')", [product.id, "ALPHA-1"]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
  });
  await asOrg(ctx.app, orgBId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgBId, "comp-other", "Comp Other"]);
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

test("competitor research: a price report compares real recorded prices", { skip: !hasDb && skipReason }, async () => {
  const added = await asAdminPath("/admin/competitors", "POST", { store_id: storeId, name: "Rival Mart", website_url: "https://rival.example" });
  assert.equal(added.status, 303);
  competitorId = added.location.split("/").pop();
  const recorded = await asAdminPath(`/admin/competitors/${competitorId}/prices`, "POST", { product_slug: "alpha", price_minor: 1799, currency: "INR" });
  assert.equal(recorded.status, 303);
  const drafted = await asAdminPath(`/admin/competitors/${competitorId}/reports`, "POST", { kind: "price_check", product_slug: "alpha" });
  assert.equal(drafted.status, 303);
  priceReportId = drafted.location.split("/").pop();
  const detail = await asAdminPath(`/admin/competitor-reports/${priceReportId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /Status: draft/);
  // Every number is a stored row: ours ₹19.99, theirs ₹17.99.
  assert.match(detail.body, /Our price/);
  assert.match(detail.body, /₹19\.99/);
  assert.match(detail.body, /₹17\.99/);
  assert.match(detail.body, /Change/);
  // The AI wrote only the summary prose — test-tagged.
  assert.match(detail.body, /\[TEST\]/);
  let jobStatus;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT j.status FROM competitor_reports r JOIN ai_jobs j ON j.id = r.ai_job_id WHERE r.id = $1", [priceReportId]);
    jobStatus = row?.status;
  });
  assert.equal(jobStatus, "succeeded");
});

test("competitor research: a gap report lists unmatched products; linking one closes the gap", { skip: !hasDb && skipReason }, async () => {
  const added = await asAdminPath(`/admin/competitors/${competitorId}/products`, "POST", { name: "Beta Widget", price_minor: 1499, currency: "INR" });
  assert.equal(added.status, 303);
  const gap = await asAdminPath(`/admin/competitors/${competitorId}/reports`, "POST", { kind: "gap" });
  assert.equal(gap.status, 303);
  const gapDetail = await asAdminPath(gap.location);
  assert.match(gapDetail.body, /Beta Widget/);
  assert.match(gapDetail.body, /₹14\.99/);
  let cpId;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM competitor_products WHERE name = 'Beta Widget'");
    cpId = row?.id;
  });
  const linked = await asAdminPath(`/admin/competitor-products/${cpId}/link`, "POST", { product_slug: "alpha" });
  assert.equal(linked.status, 303);
  const gapAgain = await asAdminPath(`/admin/competitors/${competitorId}/reports`, "POST", { kind: "gap" });
  assert.equal(gapAgain.status, 303);
  const gapAgainDetail = await asAdminPath(gapAgain.location);
  assert.match(gapAgainDetail.body, /No unmatched products found/);
  assert.doesNotMatch(gapAgainDetail.body, /Beta Widget/);
});

test("competitor research: approve -> publish; publishing from draft is a 404", { skip: !hasDb && skipReason }, async () => {
  const approved = await asAdminPath(`/admin/competitor-reports/${priceReportId}/approve`, "POST");
  assert.equal(approved.status, 303);
  const published = await asAdminPath(`/admin/competitor-reports/${priceReportId}/publish`, "POST");
  assert.equal(published.status, 303);
  const detail = await asAdminPath(`/admin/competitor-reports/${priceReportId}`);
  assert.match(detail.body, /Status: published/);
  const drafted = await asAdminPath(`/admin/competitors/${competitorId}/reports`, "POST", { kind: "assortment" });
  assert.equal(drafted.status, 303);
  const secondId = drafted.location.split("/").pop();
  const jumped = await asAdminPath(`/admin/competitor-reports/${secondId}/publish`, "POST");
  assert.equal(jumped.status, 404);
});

test("competitor research: another org's admin gets a 404", { skip: !hasDb && skipReason }, async () => {
  const other = await asAdminBPath(`/admin/competitor-reports/${priceReportId}`);
  assert.equal(other.status, 404);
  const otherCompetitor = await asAdminBPath(`/admin/competitors/${competitorId}`);
  assert.equal(otherCompetitor.status, 404);
});

test("competitor research: recording a price for a missing product is a plain error", { skip: !hasDb && skipReason }, async () => {
  const bad = await asAdminPath(`/admin/competitors/${competitorId}/prices`, "POST", { product_slug: "nope", price_minor: 100, currency: "INR" });
  assert.equal(bad.status, 200);
  assert.match(bad.body, /No product with that slug/);
});
