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
  const pageId = detail2.body.match(/<td>home<\/td><td>Home<\/td><td>draft<\/td><td><form method="post" action="\/admin\/stores\/[0-9a-f-]{36}\/pages\/([0-9a-f-]{36})\/publish"/)[1];
  const published = await asAdminPath(`/admin/stores/${storeId}/pages/${pageId}/publish`, "POST", {});
  assert.equal(published.status, 303);
  const theme = await asAdminPath("/admin/themes", "POST", { name: "HTTP Autumn", primary: "#92400e", accent: "#f59e0b" });
  assert.equal(theme.status, 303);
  const detail3 = await asAdminPath(`/admin/stores/${storeId}`);
  const themeId = detail3.body.match(/name="library_theme_id" value="([0-9a-f-]{36})"/)[1];
  const appliedTheme = await asAdminPath(`/admin/stores/${storeId}/theme`, "POST", { library_theme_id: themeId });
  assert.equal(appliedTheme.status, 303);
});

test("multi-store pages: a published store page serves at /pages/:slug and is listed in the sitemap", { skip: !hasDb && skipReason }, async () => {
  const publicPage = await request({ method: "GET", path: "/pages/home" });
  assert.equal(publicPage.status, 200, "a published store page serves publicly");
  assert.match(publicPage.body, /HTTP Home/);
  const sitemap = await request({ method: "GET", path: "/sitemap.xml" });
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.body, /\/pages\/home/, "the sitemap includes published store pages");
  const missing = await request({ method: "GET", path: "/pages/no-such-page" });
  assert.equal(missing.status, 404);
});

test("multi-store pages part 2: PSP, policies, SEO, QA, stage, publish, republish and rollback work over HTTP", { skip: !hasDb && skipReason }, async () => {
  // Seed the QA-ready bits for this store (products, offers,
  // policies, PSP) — the HTTP flow then drives the rest.
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, slug, name, description, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [storeId, "ms-pages-widget", "MS Pages Widget", "MS Pages widget, honestly made."],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, "ms-pages-SKU"],
    );
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, storeId]);
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, "MS Pages Supplier"]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, "ms-pages-SP", "MS Pages supply"]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1000, 'USD', true)", [variant.id, sp.id]);
    await c.query("INSERT INTO supplier_capabilities (org_id, supplier_id, capability, status) VALUES ($1, $2, 'create_order', 'verified_sandbox')", [orgId, supplier.id]);
  });
  // A plaintext key is refused over HTTP too.
  const badPsp = await asAdminPath(`/admin/stores/${storeId}/psp`, "POST", { provider: "test", mode: "test", vault_ref: "sk_live_123" });
  assert.equal(badPsp.status, 200);
  assert.match(badPsp.body, /vault/);
  const psp = await asAdminPath(`/admin/stores/${storeId}/psp`, "POST", { provider: "test", mode: "test", vault_ref: "vault://test/psp" });
  assert.equal(psp.status, 303);
  const detail0 = await asAdminPath(`/admin/stores/${storeId}`);
  const configId = detail0.body.match(/\/admin\/stores\/[0-9a-f-]{36}\/psp\/([0-9a-f-]{36})\/activate/)[1];
  const activated = await asAdminPath(`/admin/stores/${storeId}/psp/${configId}/activate`, "POST", {});
  assert.equal(activated.status, 303);
  // Live mode without the confirmation is refused.
  const liveNo = await asAdminPath(`/admin/stores/${storeId}/psp`, "POST", { provider: "test", mode: "live", vault_ref: "vault://test/psp" });
  assert.equal(liveNo.status, 200);
  assert.match(liveNo.body, /explicit yes/);
  const policy = await asAdminPath(`/admin/stores/${storeId}/policies`, "POST", { kind: "returns", contact_email: "owner@example.test", returns_window_days: "30", shipping_countries: "US, IN" });
  assert.equal(policy.status, 303);
  const detail1 = await asAdminPath(`/admin/stores/${storeId}`);
  const policyId = detail1.body.match(/\/admin\/stores\/[0-9a-f-]{36}\/policies\/([0-9a-f-]{36})\/approve/)[1];
  const approved = await asAdminPath(`/admin/stores/${storeId}/policies/${policyId}/approve`, "POST", {});
  assert.equal(approved.status, 303);
  const published = await asAdminPath(`/admin/stores/${storeId}/policies/${policyId}/publish`, "POST", {});
  assert.equal(published.status, 303);
  // The other three policies, seeded the same way, so QA passes.
  for (const kind of ["privacy", "shipping", "terms"]) {
    const p = await asAdminPath(`/admin/stores/${storeId}/policies`, "POST", { kind, contact_email: "owner@example.test", returns_window_days: "30", shipping_countries: "US, IN" });
    assert.equal(p.status, 303);
    const d = await asAdminPath(`/admin/stores/${storeId}`);
    const id = d.body.match(new RegExp(`/admin/stores/[0-9a-f-]{36}/policies/([0-9a-f-]{36})/approve`))[1];
    assert.equal((await asAdminPath(`/admin/stores/${storeId}/policies/${id}/approve`, "POST", {})).status, 303);
    assert.equal((await asAdminPath(`/admin/stores/${storeId}/policies/${id}/publish`, "POST", {})).status, 303);
  }
  const seo = await asAdminPath(`/admin/stores/${storeId}/seo`, "POST", {});
  assert.equal(seo.status, 303);
  const qa = await asAdminPath(`/admin/stores/${storeId}/qa`, "POST", {});
  assert.equal(qa.status, 303);
  const detail2 = await asAdminPath(`/admin/stores/${storeId}`);
  assert.match(detail2.body, /Per-store QA/);
  // The store is 'configured' (test 2 moved it there); the QA
  // gate runs on the move to tested and passes.
  const tested = await asAdminPath(`/admin/stores/${storeId}/transition`, "POST", { to: "tested" });
  assert.equal(tested.status, 303);
  const staged = await asAdminPath(`/admin/stores/${storeId}/stage`, "POST", {});
  assert.equal(staged.status, 303);
  const live = await asAdminPath(`/admin/stores/${storeId}/publish`, "POST", {});
  assert.equal(live.status, 303);
  const detail3 = await asAdminPath(`/admin/stores/${storeId}`);
  assert.match(detail3.body, /live/);
  const republished = await asAdminPath(`/admin/stores/${storeId}/publish`, "POST", {});
  assert.equal(republished.status, 303, "a live store can republish");
  const rolled = await asAdminPath(`/admin/stores/${storeId}/rollback`, "POST", {});
  assert.equal(rolled.status, 303);
  const detail4 = await asAdminPath(`/admin/stores/${storeId}`);
  assert.match(detail4.body, /rollback to revision/);
  // Domain verification over HTTP: a domain row for the loopback
  // host, probed at the test server itself.
  const domainId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [d] } = await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, '127.0.0.1', false, now()) RETURNING id", [storeId]);
    return d.id;
  });
  const verified = await asAdminPath(`/admin/stores/${storeId}/domains/${domainId}/verify`, "POST", { probe_url: `http://127.0.0.1:${port}/` });
  assert.equal(verified.status, 303);
  const detail5 = await asAdminPath(`/admin/stores/${storeId}`);
  assert.match(detail5.body, /127\.0\.0\.1/);
  assert.match(detail5.body, /unknown/, "http proves the mapping, never the certificate");
});

test("multi-store pages part 3: intelligence on the portfolio, finance + budgets + isolation on the detail, and the budget gate blocks a campaign launch", { skip: !hasDb && skipReason }, async () => {
  const portfolio = await asAdminPath("/admin/stores");
  assert.equal(portfolio.status, 200);
  assert.match(portfolio.body, /Cross-store intelligence/);
  assert.match(portfolio.body, /MS Pages Store/);
  const detail = await asAdminPath(`/admin/stores/${storeId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /Finances \(per store\)/);
  assert.match(detail.body, /Marketing budgets/);
  assert.match(detail.body, /Customer isolation/);
  // A zero cap is a real cap: spent 0 of 0 is already at the cap.
  const created = await asAdminPath(`/admin/stores/${storeId}/budgets`, "POST", { channel: "ads", cap_minor: "0", period: "monthly" });
  assert.equal(created.status, 303);
  const detail2 = await asAdminPath(`/admin/stores/${storeId}`);
  const budgetId = detail2.body.match(new RegExp(`/admin/stores/${storeId}/budgets/([0-9a-f-]{36})/activate`))?.[1];
  assert.ok(budgetId, "the draft budget shows an activate button");
  const activated = await asAdminPath(`/admin/stores/${storeId}/budgets/${budgetId}/activate`, "POST", {});
  assert.equal(activated.status, 303);
  const blocked = await asAdminPath("/admin/ads", "POST", { store_id: storeId, platform: "other", name: "Budget test campaign", currency: "USD" });
  assert.equal(blocked.status, 200);
  assert.match(blocked.body, /budget exceeded/, "an over-cap campaign launch is refused, not warned");
  const paused = await asAdminPath(`/admin/stores/${storeId}/budgets/${budgetId}/pause`, "POST", {});
  assert.equal(paused.status, 303);
  const launched = await asAdminPath("/admin/ads", "POST", { store_id: storeId, platform: "other", name: "Budget test campaign", currency: "USD" });
  assert.equal(launched.status, 303, "pausing the budget lifts the gate");
  // Isolation probe against a second store.
  const otherStoreId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [brand] } = await c.query("SELECT id FROM brands WHERE org_id = $1 LIMIT 1", [orgId]);
    const { rows: [s] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, 'ms-pages-second', 'MS Pages Second', 'USD', 'US') RETURNING id",
      [orgId, brand.id],
    );
    return s.id;
  });
  const probed = await asAdminPath(`/admin/stores/${storeId}/isolation`, "POST", { other_store_id: otherStoreId });
  assert.equal(probed.status, 303);
  const detail3 = await asAdminPath(`/admin/stores/${storeId}`);
  assert.match(detail3.body, /pass/, "the isolation probe passes on the detail page");
});
