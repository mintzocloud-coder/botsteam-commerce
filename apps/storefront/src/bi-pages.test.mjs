// Real-HTTP tests for the Wave 0061 BI admin surface: profit
// leakage, catalog quality (incl. the per-product score on the
// products page) and supplier risk — plus RBAC enforcement on every
// BI POST (bi.manage) and the no-session / no-CSRF gates.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_bi_admin npx node --test apps/storefront/src/bi-pages.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

process.env.CSRF_SECRET = "bi-pages-test-secret-do-not-use-in-production";

let ctx;
let storefront;
let port;
const HOST = "bi-pages.example.test";
let orgId;
let ownerToken;
let memberToken;
let storeId;
let supplierId;
let leakId;
let goodProductId;
let badProductId;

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

// Same owner cookie, but no CSRF token at all — the write must fail
// closed with 403.
function requestWithoutCsrf({ method = "POST", path, body }) {
  const headers = { host: HOST, cookie: "owner_token=" + ownerToken };
  let payload;
  if (body) {
    payload = new URLSearchParams(body).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const asOwner = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${ownerToken}` });
const asMember = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${memberToken}` });
const today = () => new Date().toISOString().slice(0, 10);

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "bi-pages-org", "BI Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'bi-pages-brand', 'BI Pages Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "bi-pages-store", "BI Pages Store"],
    );
    storeId = store.id;
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, "BI Pages Supplier"]);
    supplierId = supplier.id;
    // Good product: named + described, priced variant with stock, a
    // primary offer and a collection — scores 65 (title 15 +
    // variants 20 + brand 10 + primary offer 10 + collection 10;
    // images and SEO fail).
    const { rows: [good] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, description, status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id",
      [store.id, brand.id, "bi-pages-good", "BI Pages good", "A complete product with a description."],
    );
    goodProductId = good.id;
    const { rows: [goodVariant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [good.id, "BI-PAGES-GOOD"],
    );
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 10, 0)", [orgId, goodVariant.id, supplier.id]);
    const { rows: [goodSupply] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, "BI-PAGES-GOOD", "BI Pages Supply good"]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1000, 'USD', true)", [goodVariant.id, goodSupply.id]);
    const { rows: [collection] } = await c.query("INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, 'collection', $3, $4, 'published') RETURNING id", [orgId, store.id, "bi-pages-collection", "BI Pages Collection"]);
    await c.query("INSERT INTO collection_products (collection_id, product_id, position) VALUES ($1, $2, 0)", [collection.id, good.id]);
    // Bad product: name only, zero-price variant, no stock, no
    // offer, no collection — scores 10 (brand only).
    const { rows: [bad] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "bi-pages-bad", "BI Pages bad"],
    );
    badProductId = bad.id;
    await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 0, 'USD', 'active')",
      [bad.id, "BI-PAGES-BAD"],
    );
    // One detected refund leak, seeded as a row: the ack/resolve
    // flow works on recorded leaks, and the page must show its
    // amount ($50.00) in its own currency.
    const { rows: [leak] } = await c.query(
      "INSERT INTO bi_profit_leaks (org_id, store_id, leak_date, leak_type, amount_minor, currency, reference_type, reference_id) VALUES ($1, $2, $3, 'refund', 5000, 'USD', 'order', $4) RETURNING id",
      [orgId, store.id, today(), randomUUID()],
    );
    leakId = leak.id;
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerToken = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, owner.id, sha256Hex(ownerToken)],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    memberToken = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(memberToken)],
    );
  });
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("bi pages: all three pages render for the owner, with nav and honest unknowns", { skip: !hasDb && skipReason }, async () => {
  const leaks = await asOwner("/admin/bi/leaks");
  assert.equal(leaks.status, 200, "the leaks page renders");
  assert.match(leaks.body, /Profit Leakage/);
  assert.match(leaks.body, /Profit Leakage/, "the nav links Profit Leakage");
  assert.match(leaks.body, /Catalog Quality/, "the nav links Catalog Quality");
  assert.match(leaks.body, /Supplier Risk/, "the nav links Supplier Risk");
  assert.match(leaks.body, /\$50\.00/, "the seeded refund leak shows its amount");
  assert.match(leaks.body, /refund/, "the leak type is shown");
  assert.match(leaks.body, /supplier_cost_drift/, "the threshold table names every leak type");
  assert.match(leaks.body, /cannot be measured/, "cost drift is honestly unmeasurable, never a number");

  const catalog = await asOwner("/admin/bi/catalog-quality");
  assert.equal(catalog.status, 200, "the catalog quality page renders");
  assert.match(catalog.body, /Catalog Quality/);
  assert.match(catalog.body, /No scores recorded yet/, "no scores before recompute");

  const risk = await asOwner("/admin/bi/supplier-risk");
  assert.equal(risk.status, 200, "the supplier risk page renders");
  assert.match(risk.body, /Supplier Risk/);
  assert.match(risk.body, /No risk scores recorded yet/, "no scores before scoring");

  const vendors = await asOwner("/admin/vendors");
  assert.equal(vendors.status, 200, "the vendors hub renders");
  assert.match(vendors.body, /\/admin\/bi\/supplier-risk/, "the vendors hub links the supplier risk page");
});

test("bi pages: a member without bi.manage gets 403 on every BI POST and nothing is written", { skip: !hasDb && skipReason }, async () => {
  const denied = [
    await asMember("/admin/bi/leaks/detect", "POST", { store_id: storeId, date: today() }),
    await asMember(`/admin/bi/leaks/${leakId}/acknowledge`, "POST", {}),
    await asMember(`/admin/bi/leaks/${leakId}/resolve`, "POST", {}),
    await asMember("/admin/bi/leaks/thresholds", "POST", { store_id: storeId, leak_type: "refund", threshold_minor: "999", enabled: "1" }),
    await asMember("/admin/bi/catalog-quality/recompute", "POST", { store_id: storeId, date: today() }),
    await asMember("/admin/bi/supplier-risk/score", "POST", { store_id: storeId, date: today() }),
  ];
  for (const res of denied) assert.equal(res.status, 403, "unprivileged member is refused");
  const untouched = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [leak] } = await c.query("SELECT status FROM bi_profit_leaks WHERE id = $1", [leakId]);
    const { rows: [thresholds] } = await c.query("SELECT COUNT(*)::int AS n FROM bi_leak_thresholds WHERE org_id = $1", [orgId]);
    const { rows: [scores] } = await c.query("SELECT COUNT(*)::int AS n FROM bi_catalog_scores WHERE org_id = $1", [orgId]);
    const { rows: [risk] } = await c.query("SELECT COUNT(*)::int AS n FROM bi_supplier_risk_scores WHERE org_id = $1", [orgId]);
    return { leak, thresholds: thresholds.n, scores: scores.n, risk: risk.n };
  });
  assert.equal(untouched.leak.status, "detected", "the refused acknowledge wrote nothing");
  assert.equal(untouched.thresholds, 0, "the refused threshold wrote nothing");
  assert.equal(untouched.scores, 0, "the refused recompute wrote nothing");
  assert.equal(untouched.risk, 0, "the refused scoring wrote nothing");
});

test("bi pages: detect runs and redirects; acknowledge then resolve change the leak status", { skip: !hasDb && skipReason }, async () => {
  const detected = await asOwner("/admin/bi/leaks/detect", "POST", { store_id: storeId, date: today() });
  assert.equal(detected.status, 303, "detect redirects");
  assert.match(detected.location, /\/admin\/bi\/leaks\?store=/, "detect redirects back to the leaks page");
  const acknowledged = await asOwner(`/admin/bi/leaks/${leakId}/acknowledge`, "POST", {});
  assert.equal(acknowledged.status, 303, "acknowledge redirects");
  const mid = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM bi_profit_leaks WHERE id = $1", [leakId]);
    return row.status;
  });
  assert.equal(mid, "acknowledged", "the leak is acknowledged");
  const resolved = await asOwner(`/admin/bi/leaks/${leakId}/resolve`, "POST", {});
  assert.equal(resolved.status, 303, "resolve redirects");
  const end = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM bi_profit_leaks WHERE id = $1", [leakId]);
    return row.status;
  });
  assert.equal(end, "resolved", "the leak is resolved");
  const page = await asOwner("/admin/bi/leaks");
  assert.match(page.body, /resolved/, "the page shows the resolved status");
});

test("bi pages: setting a threshold persists and the page shows it", { skip: !hasDb && skipReason }, async () => {
  const saved = await asOwner("/admin/bi/leaks/thresholds", "POST", { store_id: storeId, leak_type: "refund", threshold_minor: "12345", enabled: "1" });
  assert.equal(saved.status, 303, "saving a threshold redirects");
  const row = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT threshold_minor, enabled FROM bi_leak_thresholds WHERE org_id = $1 AND store_id = $2 AND leak_type = 'refund'", [orgId, storeId]);
    return r;
  });
  assert.equal(Number(row.threshold_minor), 12345, "the threshold persists");
  assert.equal(row.enabled, true, "the threshold is enabled");
  const page = await asOwner(`/admin/bi/leaks?store=${storeId}`);
  assert.match(page.body, /\$123\.45/, "the page shows the stored threshold formatted in the store currency");
  assert.match(page.body, /stored/, "the threshold is marked stored, not default");
});

test("bi pages: recompute scores the catalog worst-first and the products page shows each score", { skip: !hasDb && skipReason }, async () => {
  const recomputed = await asOwner("/admin/bi/catalog-quality/recompute", "POST", { store_id: storeId, date: today() });
  assert.equal(recomputed.status, 303, "recompute redirects");
  const page = await asOwner(`/admin/bi/catalog-quality?store=${storeId}&worst=1`);
  assert.equal(page.status, 200, "the catalog page renders after recompute");
  assert.match(page.body, /BI Pages good/, "the good product is listed");
  assert.match(page.body, /BI Pages bad/, "the bad product is listed");
  assert.ok(page.body.indexOf("BI Pages bad") < page.body.indexOf("BI Pages good"), "worst-first puts the bad product first");
  assert.match(page.body, /65/, "the good product scores 65");
  assert.match(page.body, /10/, "the bad product scores 10");
  assert.match(page.body, /images/, "the good product's gaps are named");
  assert.match(page.body, /seo/, "the good product's gaps are named");
  assert.match(page.body, /title/, "the bad product's gaps are named");
  assert.match(page.body, /primaryOffer/, "the bad product's gaps are named");

  const products = await asOwner("/admin/products");
  assert.equal(products.status, 200, "the products page renders");
  assert.match(products.body, /Catalog score/, "the products page has the score column");
  assert.match(products.body, /65\/100/, "the good product shows its latest score");
  assert.match(products.body, /10\/100/, "the bad product shows its latest score");
});

test("bi pages: scoring supplier risk redirects and lists the supplier with honest unknowns", { skip: !hasDb && skipReason }, async () => {
  const scored = await asOwner("/admin/bi/supplier-risk/score", "POST", { store_id: storeId, date: today() });
  assert.equal(scored.status, 303, "scoring redirects");
  const page = await asOwner(`/admin/bi/supplier-risk?store=${storeId}`);
  assert.equal(page.status, 200, "the risk page renders after scoring");
  assert.match(page.body, /BI Pages Supplier/, "the supplier is listed");
  assert.match(page.body, /unknown — no purchase history/, "cost drift is honestly unknown with no purchases");
  assert.match(page.body, /unknown/, "the quality factors are unknown with no orders");
  const row = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT risk_score FROM bi_supplier_risk_scores WHERE org_id = $1 AND supplier_id = $2", [orgId, supplierId]);
    return r;
  });
  assert.equal(row.risk_score, 0, "no evidence scores zero risk, never a guessed number");
});

test("bi pages: a POST without a CSRF token fails closed with 403", { skip: !hasDb && skipReason }, async () => {
  const res = await requestWithoutCsrf({ path: "/admin/bi/leaks/detect", body: { store_id: storeId, date: today() } });
  assert.equal(res.status, 403, "a write with the owner session but no CSRF token is forbidden");
});

test("bi pages: no owner session gets the generic 404", { skip: !hasDb && skipReason }, async () => {
  for (const path of ["/admin/bi/leaks", "/admin/bi/catalog-quality", "/admin/bi/supplier-risk"]) {
    const page = await request({ method: "GET", path });
    assert.equal(page.status, 404, `${path} without a session should 404`);
  }
  const posted = await request({ method: "POST", path: "/admin/bi/leaks/detect", body: { store_id: storeId, date: today() } });
  assert.equal(posted.status, 404, "a POST without a session should 404, not leak the route");
});
