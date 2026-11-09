import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { ADMIN_NAV, table } from "./admin.mjs";

// Wave 0070 — admin dashboard redesign: the shell (grouped sidebar,
// stat cards, styled tables) must keep every nav entry, every
// test-visible string, and the empty-table message. Visual only:
// no route, permission, CSRF, or data change is asserted here —
// those are covered by the existing admin tests.
// Test files run serially (--test-concurrency=1) because every file
// resets the same disposable database.

let ctx;
let storefront;
let port;
process.env.CSRF_SECRET = "test-csrf-secret";

const HOST = "redesign.example.test";
let orgId;
let ownerToken;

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
    if (body) req.write(body);
    req.end();
  });
}

const asAdmin = () => request({ path: "/admin", extraCookie: `owner_token=${ownerToken}` });

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  let variantAlpha;
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "redesign-org", "Redesign Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "redesign-brand", "Redesign Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "redesign-store", "Redesign Store"],
    );
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [pa] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [store.id, "alpha", "Alpha"]);
    const { rows: [pb] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'draft') RETURNING id", [store.id, "beta", "Beta"]);
    const { rows: [va] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'INR', 'active') RETURNING id", [pa.id, "ALPHA-1"]);
    variantAlpha = va.id;
    await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 2999, 'INR', 'draft') RETURNING id", [pb.id, "BETA-1"]);
    const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgId, "priya@example.test", "Priya"]);
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (id, store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, 'INR', now() + interval '1 day') RETURNING id",
      [randomUUID(), store.id, createHash("sha256").update("redesign-order-cart-token").digest("hex")],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'INR')", [cart.id, variantAlpha]);
    const { rows: [quote] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, 1999, 'INR', now() + interval '15 minutes') RETURNING id", [variantAlpha]);
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'INR', now() + interval '1 hour') RETURNING id", [cart.id]);
    await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'INR')", [checkout.id, variantAlpha, quote.id]);
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, customer_id, order_number, currency, total_minor) VALUES ($1, $2, $3, 'ORD-000001', 'INR', 1999) RETURNING id",
      [store.id, checkout.id, customer.id],
    );
    await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'INR')", [order.id, variantAlpha, quote.id]);
    const { rows: [promo] } = await c.query(
      "INSERT INTO promotions (org_id, store_id, code, name, kind, status, currency) VALUES ($1, $2, 'SAVE30', 'Save 30%', 'percentage_discount', 'draft', 'INR') RETURNING id",
      [orgId, store.id],
    );
    await c.query("INSERT INTO promotion_rules (promotion_id, scope, discount_bps) VALUES ($1, 'cart', 3000)", [promo.id]);
    await c.query("UPDATE promotions SET status = 'active' WHERE id = $1", [promo.id]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("redesign: sidebar contains every ADMIN_NAV href (no dropped entries)", { skip: !hasDb && skipReason }, async () => {
  const res = await asAdmin();
  assert.equal(res.status, 200);
  const nav = res.body.match(/<nav aria-label="Admin sections">([\s\S]*?)<\/nav>/);
  assert.ok(nav, "sidebar nav renders");
  assert.ok(ADMIN_NAV.length >= 80, `ADMIN_NAV has ${ADMIN_NAV.length} entries`);
  for (const n of ADMIN_NAV) {
    assert.ok(nav[1].includes(`href="${n.href}"`), `sidebar drops ${n.href} (${n.label})`);
  }
});

test("redesign: sidebar groups render with their labels", { skip: !hasDb && skipReason }, async () => {
  const res = await asAdmin();
  assert.equal(res.status, 200);
  for (const group of ["Overview", "Catalog", "Sales", "Marketing", "Intelligence", "Experience", "Operations", "AI", "Platform", "Reliability"]) {
    assert.match(res.body, new RegExp(`<h3>${group}</h3>`), `group ${group} renders`);
  }
});

test("redesign: overview stat cards keep the counts text", { skip: !hasDb && skipReason }, async () => {
  const res = await asAdmin();
  assert.equal(res.status, 200);
  assert.match(res.body, /class="admin-stat"/);
  assert.match(res.body, /Stores: <strong>1<\/strong>/);
  assert.match(res.body, /Products: <strong>2<\/strong>/);
  assert.match(res.body, /Orders: <strong>1<\/strong>/);
  assert.match(res.body, /Customers: <strong>1<\/strong>/);
  assert.match(res.body, /Active promotions: <strong>1<\/strong>/);
  assert.match(res.body, /Order totals \(all orders, per currency\): <strong>₹19\.99 \(INR\)<\/strong>/);
  assert.match(res.body, /ORD-000001/);
});

test("redesign: quick links all present", { skip: !hasDb && skipReason }, async () => {
  const res = await asAdmin();
  assert.equal(res.status, 200);
  for (const href of ["/admin/size-charts", "/admin/a-plus", "/admin/locales", "/admin/translations", "/admin/competitors", "/admin/voice", "/admin/ads", "/admin/payments", "/admin/refunds", "/admin/settlements", "/admin/suppliers", "/admin/analytics", "/admin/ai", "/admin/ai-brain"]) {
    assert.ok(res.body.includes(`href="${href}"`), `quick link ${href} present`);
  }
});

test("redesign: tables are wrapped for horizontal scroll; empty state unchanged", { skip: !hasDb && skipReason }, async () => {
  const res = await asAdmin();
  assert.equal(res.status, 200);
  assert.match(res.body, /class="admin-table-wrap"/, "recent-orders table is wrapped");
  assert.equal(table(["A"], []), "<p>Nothing here yet.</p>");
});

test("redesign: shell carries an inline style block and no external stylesheet", { skip: !hasDb && skipReason }, async () => {
  const res = await asAdmin();
  assert.equal(res.status, 200);
  assert.match(res.body, /<style>/);
  assert.doesNotMatch(res.body, /<link[^>]*stylesheet/);
  assert.match(res.body, /<h1>Admin — Redesign Org<\/h1>/);
});
