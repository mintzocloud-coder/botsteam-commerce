import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";

// Real-Postgres + real-HTTP tests for P2-10 (canonical, redirects,
// sitemap, robots, JSON-LD, cache headers, a11y landmarks). Test
// files run serially (root test script: --test-concurrency=1)
// because every file resets the same disposable database.

let ctx;
let storefront;
let port;
const PRIMARY = "shop.example.test";
const ALIAS = "alias.example.test";
let orgId;
let storeId;
let ownerToken;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "seo", "SEO Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [
      orgId,
      "seo-brand",
      "SEO Brand",
    ]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "seo-store", "SEO Store"],
    );
    storeId = store.id;
    // Primary verified domain + a verified non-primary alias: the
    // canonical must name the primary even when the request arrives
    // on the alias.
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [
      store.id,
      PRIMARY,
    ]);
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, false, now())", [
      store.id,
      ALIAS,
    ]);
    await c.query("INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, 'privacy', 'Privacy', 'published')", [
      orgId,
      store.id,
    ]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'widget', 'Widget One', 'active') RETURNING id",
      [store.id, brand.id],
    );
    await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'INR', 'active')",
      [product.id, "WIDGET-1", 2999],
    );
    await c.query(
      "INSERT INTO redirects (org_id, store_id, source_path, target_path, status_code) VALUES ($1, $2, '/old-widget', '/products/widget', 301)",
      [orgId, store.id],
    );
    await c.query(
      "INSERT INTO redirects (org_id, store_id, source_path, target_path, status_code) VALUES ($1, $2, '/temp-sale', '/shop', 302)",
      [orgId, store.id],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerToken = randomBytes(32).toString("hex");
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(ownerToken)],
    );
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

function request({ host = ALIAS, method = "GET", path, cookie }) {
  const headers = { host };
  if (cookie) headers.cookie = cookie;
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode, body: data, headers: res.headers, location: res.headers.location }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

test("p2-10: redirects table has the expected columns and forced RLS", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'redirects' GROUP BY table_name",
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cols, "id,org_id,store_id,source_path,target_path,status_code,created_at,updated_at");
  const { rows: sec } = await ctx.app.query(
    "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = 'redirects'",
  );
  assert.equal(sec[0].relrowsecurity, true);
  assert.equal(sec[0].relforcerowsecurity, true);
  const { rows: policies } = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = 'redirects' AND policyname = 'org_isolation'",
  );
  assert.equal(policies.length, 1);
});

test("p2-10: home carries the primary-domain canonical, skip link, main landmark, WebSite JSON-LD, public cache", { skip: !hasDb && skipReason }, async () => {
  const { status, body, headers } = await request({ path: "/" });
  assert.equal(status, 200);
  assert.match(body, new RegExp(`<link rel="canonical" href="https://${PRIMARY}/">`));
  assert.match(body, /<a class="skip-link" href="#main">Skip to content<\/a>/);
  assert.match(body, /<main class="container" id="main">/);
  assert.match(body, /"@type":"WebSite"/);
  assert.match(body, new RegExp(`"url":"https://${PRIMARY}/"`));
  assert.equal(headers["cache-control"], "public, max-age=60");
  assert.match(headers.vary ?? "", /Host/);
});

test("p2-10: product page carries Product JSON-LD with the decimal price", { skip: !hasDb && skipReason }, async () => {
  const { status, body } = await request({ path: "/products/widget" });
  assert.equal(status, 200);
  assert.match(body, new RegExp(`<link rel="canonical" href="https://${PRIMARY}/products/widget">`));
  assert.match(body, /"@type":"Product"/);
  assert.match(body, /"price":"29\.99"/);
  assert.match(body, /"priceCurrency":"INR"/);
  // The widget is untracked (no inventory row), so the JSON-LD
  // carries no availability claim — the old hardcoded InStock was
  // a guess, fixed by the Agentic build. A tracked variant asserts
  // InStock; see agentic-pages.test.mjs.
  assert.doesNotMatch(body, /schema\.org\/InStock/);
  assert.doesNotMatch(body, /schema\.org\/OutOfStock/);
});

test("p2-10: trailing slash and uppercase paths 301 to the clean path", { skip: !hasDb && skipReason }, async () => {
  const slash = await request({ path: "/shop/" });
  assert.equal(slash.status, 301);
  assert.equal(slash.location, "/shop");
  const upper = await request({ path: "/SHOP" });
  assert.equal(upper.status, 301);
  assert.equal(upper.location, "/shop");
  const upperProduct = await request({ path: "/PRODUCTS/WIDGET" });
  assert.equal(upperProduct.status, 301);
  assert.equal(upperProduct.location, "/products/widget");
});

test("p2-10: owner redirects fire with their own status; POSTs are not redirected", { skip: !hasDb && skipReason }, async () => {
  const moved = await request({ path: "/old-widget" });
  assert.equal(moved.status, 301);
  assert.equal(moved.location, "/products/widget");
  const temp = await request({ path: "/temp-sale" });
  assert.equal(temp.status, 302);
  assert.equal(temp.location, "/shop");
  const post = await request({ method: "POST", path: "/old-widget" });
  assert.equal(post.status, 404);
});

test("p2-10: robots.txt disallows transactional paths and names the sitemap", { skip: !hasDb && skipReason }, async () => {
  const { status, body, headers } = await request({ path: "/robots.txt" });
  assert.equal(status, 200);
  assert.match(headers["content-type"] ?? "", /text\/plain/);
  assert.match(body, /Disallow: \/cart/);
  assert.match(body, /Disallow: \/checkout/);
  assert.match(body, new RegExp(`Sitemap: https://${PRIMARY}/sitemap\\.xml`));
});

test("p2-10: sitemap.xml lists home, shop, published pages and active products", { skip: !hasDb && skipReason }, async () => {
  const { status, body, headers } = await request({ path: "/sitemap.xml" });
  assert.equal(status, 200);
  assert.match(headers["content-type"] ?? "", /application\/xml/);
  assert.match(body, new RegExp(`<loc>https://${PRIMARY}/</loc>`));
  assert.match(body, new RegExp(`<loc>https://${PRIMARY}/shop</loc>`));
  assert.match(body, new RegExp(`<loc>https://${PRIMARY}/p/privacy</loc>`));
  assert.match(body, new RegExp(`<loc>https://${PRIMARY}/products/widget</loc>`));
});

test("p2-10: search is noindex with a bare canonical; cart is noindex and never cached", { skip: !hasDb && skipReason }, async () => {
  const search = await request({ path: "/search?q=widget" });
  assert.equal(search.status, 200);
  assert.match(search.body, /<meta name="robots" content="noindex, follow">/);
  assert.match(search.body, new RegExp(`<link rel="canonical" href="https://${PRIMARY}/search">`));
  const cart = await request({ path: "/cart" });
  assert.equal(cart.status, 200);
  assert.match(cart.body, /<meta name="robots" content="noindex, nofollow">/);
  assert.equal(cart.headers["cache-control"], "private, no-store");
});

test("p2-10: preview pages are noindex even though they carry the live canonical", { skip: !hasDb && skipReason }, async () => {
  const { status, body } = await request({ path: `/preview/${storeId}`, cookie: `owner_token=${ownerToken}` });
  assert.equal(status, 200);
  assert.match(body, /<meta name="robots" content="noindex, nofollow">/);
  assert.match(body, new RegExp(`<link rel="canonical" href="https://${PRIMARY}/">`));
});
