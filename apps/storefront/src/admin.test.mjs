import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-Postgres + real-HTTP tests for Master Spec Phase 2 admin UI
// slice A (dashboard, stores, products, orders, customers,
// promotions — read-only). The admin lives in the storefront app
// under /admin and is gated by the owner session cookie
// (owner_token), the same credential as preview. Test files run
// serially (--test-concurrency=1) because every file resets the
// same disposable database.

let ctx;
let storefront;
let port;
process.env.CSRF_SECRET = "test-csrf-secret";

const HOST = "admin.example.test";
let orgId;
let orgBId;
let storeId;
let storeBId;
let ownerToken;
let ownerBToken;
let expiredToken;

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

const asAdmin = () => request({ path: "/admin", extraCookie: `owner_token=${ownerToken}` });
const asAdminB = () => request({ path: "/admin", extraCookie: `owner_token=${ownerBToken}` });
const asAdminPath = (path) => request({ path, extraCookie: `owner_token=${ownerToken}` });

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  orgBId = randomUUID();
  let variantAlpha;
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "admin-org", "Admin Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "admin-brand", "Admin Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "admin-store", "Admin Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [pa] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [store.id, "alpha", "Alpha"]);
    const { rows: [pb] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'draft') RETURNING id", [store.id, "beta", "Beta"]);
    const { rows: [va] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'INR', 'active') RETURNING id", [pa.id, "ALPHA-1"]);
    variantAlpha = va.id;
    await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 2999, 'INR', 'draft') RETURNING id", [pb.id, "BETA-1"]);
    const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgId, "priya@example.test", "Priya"]);
    // One placed order, seeded through the full chain (cart -> quote
    // -> checkout -> order -> line), total 1999.
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (id, store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, 'INR', now() + interval '1 day') RETURNING id",
      [randomUUID(), store.id, createHash("sha256").update("admin-order-cart-token").digest("hex")],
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
    // Priya's customer session (30 days), so the review flow can run
    // against this seed: she bought Alpha in the order above.
    await c.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '30 days')",
      [orgId, customer.id, store.id, sha256Hex("admin-priya-token")],
    );
    const { rows: [promo] } = await c.query(
      "INSERT INTO promotions (org_id, store_id, code, name, kind, status, currency) VALUES ($1, $2, 'SAVE30', 'Save 30%', 'percentage_discount', 'draft', 'INR') RETURNING id",
      [orgId, store.id],
    );
    await c.query("INSERT INTO promotion_rules (promotion_id, scope, discount_bps) VALUES ($1, 'cart', 3000)", [promo.id]);
    await c.query("UPDATE promotions SET status = 'active' WHERE id = $1", [promo.id]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    expiredToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
    // An expired session: the expiry trigger is INSERT-only, so seed
    // it live and then move the expiry into the past (lesson 91).
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(expiredToken)]);
    await c.query("UPDATE owner_sessions SET expires_at = now() - interval '1 hour' WHERE session_token_hash = $1", [sha256Hex(expiredToken)]);
  });
  await asOrg(ctx.app, orgBId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgBId, "other-org", "Other Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgBId, "other-brand", "Other Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'USD') RETURNING id",
      [orgBId, brand.id, "other-store", "Other Store"],
    );
    storeBId = store.id;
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

test("healthz: returns 200 with a live database, no host or session needed", { skip: !hasDb && skipReason }, async () => {
  const health = await request({ path: "/healthz" });
  assert.equal(health.status, 200);
  assert.match(health.body, /"ok":true/);
});

test("admin: no owner session is the generic 404, never an admin page", { skip: !hasDb && skipReason }, async () => {
  const res = await request({ path: "/admin" });
  assert.equal(res.status, 404);
  assert.doesNotMatch(res.body, /Admin Org/);
});

test("admin: an expired session is the generic 404", { skip: !hasDb && skipReason }, async () => {
  const res = await request({ path: "/admin", extraCookie: `owner_token=${expiredToken}` });
  assert.equal(res.status, 404);
  assert.doesNotMatch(res.body, /Admin Org/);
});

test("admin: the dashboard shows real counts, revenue and the recent order", { skip: !hasDb && skipReason }, async () => {
  const res = await asAdmin();
  assert.equal(res.status, 200);
  assert.match(res.body, /Admin — Admin Org/);
  assert.match(res.body, /Stores: <strong>1<\/strong>/);
  assert.match(res.body, /Products: <strong>2<\/strong>/);
  assert.match(res.body, /Orders: <strong>1<\/strong>/);
  assert.match(res.body, /Customers: <strong>1<\/strong>/);
  assert.match(res.body, /Active promotions: <strong>1<\/strong>/);
  assert.match(res.body, /₹19\.99 \(INR\)/);
  assert.match(res.body, /ORD-000001/);
});

test("admin: another org's session sees only its own org, never ours", { skip: !hasDb && skipReason }, async () => {
  const res = await asAdminB();
  assert.equal(res.status, 200);
  assert.match(res.body, /Admin — Other Org/);
  assert.match(res.body, /Stores: <strong>1<\/strong>/);
  assert.match(res.body, /Products: <strong>0<\/strong>/);
  assert.match(res.body, /Orders: <strong>0<\/strong>/);
  assert.doesNotMatch(res.body, /Admin Store/);
  assert.doesNotMatch(res.body, /ORD-000001/);
});

test("admin: stores list and store detail show real data", { skip: !hasDb && skipReason }, async () => {
  const list = await asAdminPath("/admin/stores");
  assert.equal(list.status, 200);
  assert.match(list.body, /Admin Store/);
  assert.match(list.body, /admin\.example\.test/);
  assert.doesNotMatch(list.body, /Other Store/);
  const detail = await asAdminPath(`/admin/stores/${storeId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /Alpha/);
  assert.match(detail.body, /ORD-000001/);
  const other = await asAdminPath(`/admin/stores/${storeBId}`);
  assert.equal(other.status, 404);
  assert.match(other.body, /Store not found/);
});

test("admin: products list shows both products with prices; the store filter works", { skip: !hasDb && skipReason }, async () => {
  const list = await asAdminPath("/admin/products");
  assert.equal(list.status, 200);
  assert.match(list.body, /Alpha/);
  assert.match(list.body, /Beta/);
  assert.match(list.body, /₹19\.99/);
  assert.match(list.body, /₹29\.99/);
  const filtered = await asAdminPath(`/admin/products?store=${storeId}`);
  assert.match(filtered.body, /Alpha/);
  const empty = await asAdminPath(`/admin/products?store=${storeBId}`);
  assert.match(empty.body, /Nothing here yet/);
});

test("admin: orders, customers and promotions lists show real rows", { skip: !hasDb && skipReason }, async () => {
  const orders = await asAdminPath("/admin/orders");
  assert.equal(orders.status, 200);
  assert.match(orders.body, /ORD-000001/);
  assert.match(orders.body, /priya@example\.test/);
  assert.match(orders.body, /₹19\.99/);
  const customers = await asAdminPath("/admin/customers");
  assert.match(customers.body, /Priya/);
  assert.match(customers.body, /priya@example\.test/);
  const promotions = await asAdminPath("/admin/promotions");
  assert.match(promotions.body, /SAVE30/);
  assert.match(promotions.body, /Save 30%/);
  assert.match(promotions.body, /active/);
});

const themeForm = (overrides = {}) => ({
  color_background: "#ffffff",
  color_surface: "#f7f7f7",
  color_text: "#1a1a1a",
  color_muted: "#6b7280",
  color_primary: "#b91c1c",
  color_accent: "#2563eb",
  font_body: "system-ui, sans-serif",
  font_heading: "system-ui, sans-serif",
  spacing_radius: "12px",
  spacing_containerMaxWidth: "1200",
  ...overrides,
});

test("admin theme: the form shows the current tokens (defaults when no theme row)", { skip: !hasDb && skipReason }, async () => {
  const res = await asAdminPath(`/admin/theme?store=${storeId}`);
  assert.equal(res.status, 200);
  assert.match(res.body, /Theme — Admin Store/);
  assert.match(res.body, /#ffffff/);
  assert.match(res.body, /#2563eb/);
});

test("admin theme: a valid save stores the tokens, audits, and the live store renders them", { skip: !hasDb && skipReason }, async () => {
  const save = await request({ method: "POST", path: `/admin/theme?store=${storeId}`, extraCookie: `owner_token=${ownerToken}`, body: themeForm() });
  assert.equal(save.status, 303);
  assert.equal(save.location, `/admin/theme?store=${storeId}&saved=1`);
  const page = await asAdminPath(`/admin/theme?store=${storeId}&saved=1`);
  assert.match(page.body, /Saved\./);
  assert.match(page.body, /#b91c1c/);
  const home = await request({ path: "/" });
  assert.match(home.body, /#b91c1c/);
  const audits = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT action, entity_type FROM audit_events WHERE action = 'theme_updated'");
    return rows;
  });
  assert.equal(audits.length, 1);
  assert.equal(audits[0].entity_type, "theme");
});

test("admin theme: an invalid color is refused and the live theme stays", { skip: !hasDb && skipReason }, async () => {
  const save = await request({ method: "POST", path: `/admin/theme?store=${storeId}`, extraCookie: `owner_token=${ownerToken}`, body: themeForm({ color_primary: "red" }) });
  assert.equal(save.status, 200);
  assert.match(save.body, /Not saved/);
  assert.match(save.body, /colors\.primary/);
  const home = await request({ path: "/" });
  assert.match(home.body, /#b91c1c/);
  assert.doesNotMatch(home.body, /"red"/);
});

test("admin theme: another org's store and a missing session are 404s", { skip: !hasDb && skipReason }, async () => {
  const other = await request({ method: "POST", path: `/admin/theme?store=${storeBId}`, extraCookie: `owner_token=${ownerToken}`, body: themeForm() });
  assert.equal(other.status, 404);
  const anon = await request({ method: "POST", path: `/admin/theme?store=${storeId}`, body: themeForm() });
  assert.equal(anon.status, 404);
});

test("admin csrf: a POST without the token, or with a wrong one, is 403 and changes nothing", { skip: !hasDb && skipReason }, async () => {
  // The request helper injects the real token, so this test posts
  // raw: the same owner session, no csrf_token field at all.
  const rawPost = (path, body = "") => new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method: "POST", headers: { host: HOST, cookie: `owner_token=${ownerToken}`, "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(body) } }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
  const noToken = await rawPost(`/admin/theme?store=${storeId}`, new URLSearchParams(themeForm()).toString());
  assert.equal(noToken.status, 403);
  const wrongToken = await rawPost(`/admin/theme?store=${storeId}`, new URLSearchParams({ ...themeForm(), csrf_token: "0".repeat(64) }).toString());
  assert.equal(wrongToken.status, 403);
  // The two refused POSTs changed nothing: exactly one theme_updated
  // audit row exists — the one the earlier valid save wrote.
  const { rows: audits } = await asOrg(ctx.app, orgId, async (c) => c.query("SELECT action FROM audit_events WHERE action = 'theme_updated'"));
  assert.equal(audits.length, 1);
});

test("admin posts: create a draft, publish it, see it on the blog, unpublish it", { skip: !hasDb && skipReason }, async () => {
  const create = await request({ method: "POST", path: "/admin/posts", extraCookie: `owner_token=${ownerToken}`, body: { store_id: storeId, slug: "admin-guide", title: "Admin guide", body: "Written in the admin.\n\nSecond paragraph." } });
  assert.equal(create.status, 303);
  assert.equal(create.location, `/admin/posts?store=${storeId}`);
  const list = await asAdminPath("/admin/posts");
  assert.match(list.body, /Admin guide/);
  assert.match(list.body, /draft/);
  const { rows: [post] } = await asOrg(ctx.app, orgId, async (c) => {
    const r = await c.query("SELECT id FROM posts WHERE slug = 'admin-guide'");
    return r;
  });
  const publish = await request({ method: "POST", path: `/admin/posts/${post.id}/publish`, extraCookie: `owner_token=${ownerToken}` });
  assert.equal(publish.status, 303);
  const live = await request({ path: "/blog/admin-guide" });
  assert.equal(live.status, 200);
  assert.match(live.body, /Written in the admin\./);
  const unpublish = await request({ method: "POST", path: `/admin/posts/${post.id}/unpublish`, extraCookie: `owner_token=${ownerToken}` });
  assert.equal(unpublish.status, 303);
  const gone = await request({ path: "/blog/admin-guide" });
  assert.equal(gone.status, 404);
});

test("admin posts: a duplicate slug and a bad slug are refused in plain language", { skip: !hasDb && skipReason }, async () => {
  const dup = await request({ method: "POST", path: "/admin/posts", extraCookie: `owner_token=${ownerToken}`, body: { store_id: storeId, slug: "admin-guide", title: "Again", body: "Same slug." } });
  assert.equal(dup.status, 200);
  assert.match(dup.body, /already exists/);
  const bad = await request({ method: "POST", path: "/admin/posts", extraCookie: `owner_token=${ownerToken}`, body: { store_id: storeId, slug: "Bad_Slug!", title: "Bad", body: "Bad slug." } });
  assert.equal(bad.status, 200);
  assert.match(bad.body, /Not saved/);
  assert.match(bad.body, /slug/);
});

test("admin posts: an archived post cannot be published (no machine edge)", { skip: !hasDb && skipReason }, async () => {
  const { rows: [post] } = await asOrg(ctx.app, orgId, async (c) => {
    const r = await c.query("SELECT id FROM posts WHERE slug = 'admin-guide'");
    return r;
  });
  const archive = await request({ method: "POST", path: `/admin/posts/${post.id}/archive`, extraCookie: `owner_token=${ownerToken}` });
  assert.equal(archive.status, 303);
  const republish = await request({ method: "POST", path: `/admin/posts/${post.id}/publish`, extraCookie: `owner_token=${ownerToken}` });
  assert.equal(republish.status, 404);
});

test("admin reviews: approve shows the review on the PDP; reject hides it", { skip: !hasDb && skipReason }, async () => {
  const submit = await request({ method: "POST", path: "/products/alpha/reviews", extraCookie: "customer_token=admin-priya-token", body: { rating: "5", title: "Admin flow", body: "Bought and loved it." } });
  assert.equal(submit.status, 303);
  const list = await asAdminPath("/admin/reviews");
  assert.equal(list.status, 200);
  assert.match(list.body, /Admin flow/);
  assert.match(list.body, /pending/);
  const { rows: [review] } = await asOrg(ctx.app, orgId, async (c) => {
    const r = await c.query("SELECT id FROM reviews WHERE title = 'Admin flow'");
    return r;
  });
  const approve = await request({ method: "POST", path: `/admin/reviews/${review.id}/approve`, extraCookie: `owner_token=${ownerToken}` });
  assert.equal(approve.status, 303);
  const pdp = await request({ path: "/products/alpha" });
  assert.match(pdp.body, /Admin flow/);
  assert.match(pdp.body, /★★★★★/);
  // A second approve is not a legal edge.
  const again = await request({ method: "POST", path: `/admin/reviews/${review.id}/approve`, extraCookie: `owner_token=${ownerToken}` });
  assert.equal(again.status, 404);
  // A pending review for Beta, seeded directly, is rejected by the admin.
  const { rows: [beta] } = await asOrg(ctx.app, orgId, async (c) => {
    const o = await c.query("SELECT id FROM merchant_orders WHERE order_number = 'ORD-000001'");
    const p = await c.query("SELECT id FROM products WHERE slug = 'beta'");
    const cu = await c.query("SELECT id FROM customers WHERE email = 'priya@example.test'");
    const ins = await c.query(
      "INSERT INTO reviews (org_id, store_id, product_id, customer_id, order_id, rating, title, body, status) VALUES ($1, $2, $3, $4, $5, 2, 'Beta note', 'Not great.', 'pending') RETURNING id",
      [orgId, storeId, p.rows[0].id, cu.rows[0].id, o.rows[0].id],
    );
    return ins;
  });
  const reject = await request({ method: "POST", path: `/admin/reviews/${beta.id}/reject`, extraCookie: `owner_token=${ownerToken}` });
  assert.equal(reject.status, 303);
  // The rejected review never reaches a PDP (Beta is a draft
  // product, so its page is a 404 anyway); the admin list shows
  // the rejection, and the Alpha PDP still shows only the approved one.
  const after = await asAdminPath("/admin/reviews");
  assert.match(after.body, /Beta note/);
  assert.match(after.body, /rejected/);
  const alphaPdp = await request({ path: "/products/alpha" });
  assert.match(alphaPdp.body, /Admin flow/);
  assert.doesNotMatch(alphaPdp.body, /Beta note/);
});
