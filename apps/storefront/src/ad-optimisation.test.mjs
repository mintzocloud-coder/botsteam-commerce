import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-Postgres + real-HTTP tests for Phase 6 workstream I (ad
// optimisation). The engine is COMPUTED from stored metrics the
// owner enters — it never spends, raises a budget, or launches
// anything. Ad copy is the one AI-written piece, drafted from the
// product's real facts. Live sync needs ad platform accounts,
// BLOCKED_EXTERNAL. Test files run serially (--test-concurrency=1)
// because every file resets the same disposable database.

let ctx;
let storefront;
let port;
process.env.CSRF_SECRET = "test-csrf-secret";

const HOST = "ads.example.test";
let orgId;
let orgBId;
let storeId;
let ownerToken;
let ownerBToken;
let campaignId;
let scaleCampaignId;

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

async function recIdByKind(kind) {
  let id;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM ad_recommendations WHERE kind = $1 ORDER BY created_at DESC LIMIT 1", [kind]);
    id = row?.id;
  });
  return id;
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  orgBId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "ads-org", "Ads Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "ads-brand", "Ads Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "ads-store", "Ads Store"],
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
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgBId, "ads-other", "Ads Other"]);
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

test("ads: a campaign with spend and no conversions flags underperforming", { skip: !hasDb && skipReason }, async () => {
  const added = await asAdminPath("/admin/ads", "POST", { store_id: storeId, platform: "meta", name: "Alpha launch", daily_budget_minor: 100000, currency: "INR" });
  assert.equal(added.status, 303);
  campaignId = added.location.split("/").pop();
  const recorded = await asAdminPath(`/admin/ads/${campaignId}/metrics`, "POST", { metric_date: "2026-11-06", spend_minor: 50000, impressions: 5000, clicks: 50, conversions: 0, revenue_minor: 0 });
  assert.equal(recorded.status, 303);
  const generated = await asAdminPath(`/admin/ads/${campaignId}/recommendations`, "POST");
  assert.equal(generated.status, 303);
  const detail = await asAdminPath(`/admin/ads/${campaignId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /Spending without conversions/);
  assert.match(detail.body, /underperforming/);
  assert.match(detail.body, /draft/);
  // Exactly one recommendation — the other rules do not fire here.
  assert.doesNotMatch(detail.body, /Low click-through rate/);
  assert.doesNotMatch(detail.body, /Strong return/);
});

test("ads: strong ROAS suggests a budget shift; low CTR suggests creative", { skip: !hasDb && skipReason }, async () => {
  const added = await asAdminPath("/admin/ads", "POST", { store_id: storeId, platform: "google", name: "Alpha scale", daily_budget_minor: 50000, currency: "INR" });
  assert.equal(added.status, 303);
  scaleCampaignId = added.location.split("/").pop();
  const recorded = await asAdminPath(`/admin/ads/${scaleCampaignId}/metrics`, "POST", { metric_date: "2026-11-06", spend_minor: 10000, impressions: 2000, clicks: 10, conversions: 5, revenue_minor: 50000 });
  assert.equal(recorded.status, 303);
  const generated = await asAdminPath(`/admin/ads/${scaleCampaignId}/recommendations`, "POST");
  assert.equal(generated.status, 303);
  const detail = await asAdminPath(`/admin/ads/${scaleCampaignId}`);
  assert.match(detail.body, /Strong return/);
  assert.match(detail.body, /budget_shift/);
  assert.match(detail.body, /Low click-through rate/);
  assert.match(detail.body, /creative/);
  assert.doesNotMatch(detail.body, /Spending without conversions/);
});

test("ads: drafted ad copy uses the product's real facts", { skip: !hasDb && skipReason }, async () => {
  const drafted = await asAdminPath(`/admin/ads/${campaignId}/ad-copy`, "POST", { product_slug: "alpha" });
  assert.equal(drafted.status, 303);
  const recId = drafted.location.split("/").pop();
  const detail = await asAdminPath(`/admin/ad-recommendations/${recId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /Ad copy for Alpha/);
  assert.match(detail.body, /₹19\.99/);
  assert.match(detail.body, /\[TEST\]/);
  let jobStatus;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT j.status FROM ad_recommendations r JOIN ai_jobs j ON j.id = r.ai_job_id WHERE r.id = $1", [recId]);
    jobStatus = row?.status;
  });
  assert.equal(jobStatus, "succeeded");
});

test("ads: approve -> apply; applying from draft is a 404; another org's admin gets a 404", { skip: !hasDb && skipReason }, async () => {
  const underId = await recIdByKind("underperforming");
  const approved = await asAdminPath(`/admin/ad-recommendations/${underId}/approve`, "POST");
  assert.equal(approved.status, 303);
  const applied = await asAdminPath(`/admin/ad-recommendations/${underId}/apply`, "POST");
  assert.equal(applied.status, 303);
  const detail = await asAdminPath(`/admin/ad-recommendations/${underId}`);
  assert.match(detail.body, /Status: applied/);
  const creativeId = await recIdByKind("creative");
  const jumped = await asAdminPath(`/admin/ad-recommendations/${creativeId}/apply`, "POST");
  assert.equal(jumped.status, 404);
  const other = await asAdminBPath(`/admin/ad-recommendations/${underId}`);
  assert.equal(other.status, 404);
});

test("ads: recording metrics for a missing campaign is a 404", { skip: !hasDb && skipReason }, async () => {
  const bad = await asAdminPath(`/admin/ads/${randomUUID()}/metrics`, "POST", { metric_date: "2026-11-06", spend_minor: 100, impressions: 10, clicks: 1, conversions: 0, revenue_minor: 0 });
  assert.equal(bad.status, 404);
});
