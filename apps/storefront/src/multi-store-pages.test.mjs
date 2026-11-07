import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-HTTP tests for the Multi-Store Engine admin surface: the
// portfolio, niches, lifecycle transitions, brand kits, pages, and
// the theme library. Test files run serially
// (--test-concurrency=1) because every file resets the same
// disposable database.

process.env.CSRF_SECRET = "test-csrf-secret";

let ctx;
let storefront;
let port;
const HOST = "multi-store.example.test";
let orgId;
let ownerToken;
let storeId;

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
    body = Object.fromEntries(params.entries());
  }
  if (body) {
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

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}


test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "ms-pages-org", "MS Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "ms-pages-brand", "MS Pages Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "ms-pages-store", "MS Pages Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
  });
});
test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

const AI_SLUGS = ["command-center", "strategy", "opportunities", "product-lab", "launches", "simulations", "evaluations", "incidents", "truth", "suppliers", "pricing", "marketing", "store-optimizer", "seo", "finance", "customers", "workflows", "experiments", "decisions", "activity", "approvals", "memory", "reports", "voice", "connectors", "settings", "health"];


test("multi-store pages: the portfolio renders and a niche flows propose → accept → store", { skip: !hasDb && skipReason }, async () => {
  const portfolio = await asAdminPath("/admin/stores");
  assert.equal(portfolio.status, 200);
  assert.match(portfolio.body, /Portfolio/);
  assert.match(portfolio.body, /MS Pages Store/);
  const proposed = await asAdminPath("/admin/stores/niches", "POST", { name: "HTTP scarves", category: "Fashion", demand: "80", margin_bps: "1500", saturation: "30", competitors: "2" });
  assert.equal(proposed.status, 303);
  assert.equal(proposed.location, "/admin/stores");
  const afterPropose = await asAdminPath("/admin/stores");
  assert.match(afterPropose.body, /HTTP scarves/);
  assert.match(afterPropose.body, /83/);
  const nicheId = afterPropose.body.match(/\/admin\/stores\/niches\/([0-9a-f-]{36})\/accept/)[1];
  const accepted = await asAdminPath(`/admin/stores/niches/${nicheId}/accept`, "POST", { store_slug: "http-scarves", store_name: "HTTP Scarves" });
  assert.equal(accepted.status, 303);
  assert.match(accepted.location, /\/admin\/stores\/[0-9a-f-]{36}/);
  const newStoreId = accepted.location.split("/").pop();
  const detail = await asAdminPath(`/admin/stores/${newStoreId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /HTTP Scarves/);
  assert.match(detail.body, /draft/);
});

test("multi-store pages: lifecycle, brand kit, page, and theme library work over HTTP", { skip: !hasDb && skipReason }, async () => {
  const bad = await asAdminPath(`/admin/stores/${storeId}/transition`, "POST", { to: "live" });
  assert.equal(bad.status, 200, "an invalid transition re-renders the page with the error, not a 303");
  assert.match(bad.body, /invalid_transition|draft/);
  const moved = await asAdminPath(`/admin/stores/${storeId}/transition`, "POST", { to: "configured" });
  assert.equal(moved.status, 303);
  assert.equal(moved.location, `/admin/stores/${storeId}`);
  const kit = await asAdminPath(`/admin/stores/${storeId}/brand-kits`, "POST", { names: "HTTP Brand, Second Name", story: "Made over HTTP.", primary: "#7c3aed", accent: "#f59e0b", voice: "Warm." });
  assert.equal(kit.status, 303);
  const detail = await asAdminPath(`/admin/stores/${storeId}`);
  const kitId = detail.body.match(/\/admin\/stores\/[0-9a-f-]{36}\/brand-kits\/([0-9a-f-]{36})\/approve/)[1];
  const approved = await asAdminPath(`/admin/stores/${storeId}/brand-kits/${kitId}/approve`, "POST", {});
  assert.equal(approved.status, 303);
  const applied = await asAdminPath(`/admin/stores/${storeId}/brand-kits/${kitId}/apply`, "POST", {});
  assert.equal(applied.status, 303);
  const afterKit = await asAdminPath(`/admin/stores/${storeId}`);
  assert.match(afterKit.body, /applied/);
  assert.match(afterKit.body, /our-story/);
  const page = await asAdminPath(`/admin/stores/${storeId}/pages`, "POST", { slug: "home", title: "Home", sections: JSON.stringify([{ type: "hero", content: { heading: "HTTP Home", subheading: "Built over HTTP." } }]) });
  assert.equal(page.status, 303);
  const detail2 = await asAdminPath(`/admin/stores/${storeId}`);
  const pageId = detail2.body.match(/\/admin\/stores\/[0-9a-f-]{36}\/pages\/([0-9a-f-]{36})\/publish/)[1];
  const published = await asAdminPath(`/admin/stores/${storeId}/pages/${pageId}/publish`, "POST", {});
  assert.equal(published.status, 303);
  const theme = await asAdminPath("/admin/themes", "POST", { name: "HTTP Autumn", primary: "#92400e", accent: "#f59e0b" });
  assert.equal(theme.status, 303);
  const detail3 = await asAdminPath(`/admin/stores/${storeId}`);
  const themeId = detail3.body.match(/name="library_theme_id" value="([0-9a-f-]{36})"/)[1];
  const appliedTheme = await asAdminPath(`/admin/stores/${storeId}/theme`, "POST", { library_theme_id: themeId });
  assert.equal(appliedTheme.status, 303);
});
