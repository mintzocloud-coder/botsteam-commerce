import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-HTTP tests for the Commerce Models D2C admin surface:
// BOGO created over admin, recommendations computed + activated
// and shown on the PDP, bundles proposed + approved, price rules
// created + applied.

process.env.CSRF_SECRET="b2b-test-secret-do-not-use-in-production"

let ctx;
let storefront;
let port;
const HOST = "d2c.example.test";
let orgId;
let ownerToken;
let storeId;
let productAId;
let variantAId;
let productBId;

const jar = {};
function request({ method = "GET", path, extraCookie, body }) {
  const cookies = { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (path === "/admin/d2c") console.log("COOKIE:", cookieHeader.slice(0, 60), "PORT:", port);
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
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "d2c-pages-org", "D2C Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "d2c-pages-brand", "D2C Pages Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "d2c-pages-store", "D2C Pages Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [productA] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "d2c-pages-a", "D2C Pages A"],
    );
    productAId = productA.id;
    const { rows: [variantA] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [productA.id, "D2C-PAGES-A"],
    );
    variantAId = variantA.id;
    const { rows: [productB] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "d2c-pages-b", "D2C Pages B"],
    );
    productBId = productB.id;
    await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 999, 'USD', 'active') RETURNING id", [productB.id, "D2C-PAGES-B"]);
    const { rows: [variantB] } = await c.query("SELECT id FROM product_variants WHERE product_id = $1", [productB.id]);
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, "D2C Pages Supplier"]);
    for (const [variantId, sku, cost] of [[variantA.id, "D2C-PAGES-A-SUP", 1000], [variantB.id, "D2C-PAGES-B-SUP", 400]]) {
      const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, sku, `Supply ${sku}`]);
      await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, $3, 'USD', true)", [variantId, sp.id, cost]);
    }
    // Two orders with A + B together, so the recommendation exists.
    for (let i = 1; i <= 2; i++) {
      const { rows: [cart] } = await c.query("INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id", [store.id, tokenHash(`d2c-pages-cart-${i}`)]);
      const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
      const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
      const { rows: [order] } = await c.query(
        "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor) VALUES ($1, $2, $3, 'placed', 'USD', 0, 0, 0) RETURNING id",
        [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`],
      );
      for (const [vid, price] of [[variantA.id, 1999], [variantB.id, 999]]) {
        const { rows: [quote] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, 'USD', now() + interval '1 hour') RETURNING id", [vid, price]);
        await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, 'USD')", [order.id, vid, quote.id, price]);
      }
    }
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, available_quantity) VALUES ($1, $2, 'default', 100)", [orgId, variantA.id]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
  });
});
test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

function uuidIn(body, prefix) {
  const match = body.match(new RegExp(`${prefix}/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})`));
  return match?.[1];
}

test("d2c pages: BOGO over admin, recommendations on the PDP, bundles approved, price rules applied", { skip: !hasDb && skipReason }, async () => {
  const d2c = await asAdminPath("/admin/d2c");
  if (d2c.status !== 200) console.log("D2C BODY:", d2c.body.replace(/\n/g, " ").slice(0, 900));
  assert.equal(d2c.status, 200);
  assert.match(d2c.body, /Recommendations/);

  // The PDP shows "no data" before any recommendation is active.
  const pdpBefore = await request({ path: "/products/d2c-pages-a" });
  assert.equal(pdpBefore.status, 200);
  assert.match(pdpBefore.body, /No purchase history yet/);

  // Compute + activate the A→B recommendation.
  const computed = await asAdminPath("/admin/d2c/recommendations/compute", "POST", { store_id: storeId });
  assert.equal(computed.status, 303);
  const d2cAfterCompute = await asAdminPath(`/admin/d2c?store=${storeId}`);
  assert.match(d2cAfterCompute.body, /D2C Pages A/);
  const { rows: [rec] } = await asOrg(ctx.app, orgId, async (c) => c.query("SELECT id FROM d2c_recommendations WHERE source_product_id = $1 AND recommended_product_id = $2", [productAId, productBId]));
  assert.ok(rec, "an A→B recommendation row exists after computing");
  const recId = rec.id;
  const activated = await asAdminPath(`/admin/d2c/recommendations/${recId}/activate`, "POST", {});
  assert.equal(activated.status, 303);

  // The PDP now shows B as "frequently bought together".
  const pdpAfter = await request({ path: "/products/d2c-pages-a" });
  assert.equal(pdpAfter.status, 200);
  assert.match(pdpAfter.body, /Frequently bought together/);
  assert.match(pdpAfter.body, /D2C Pages B/);
  assert.match(pdpAfter.body, /bought together in 2 orders/);

  // BOGO: buy 2 get 1 on product A, created over the admin form.
  const bogo = await asAdminPath("/admin/promotions", "POST", { store_id: storeId, name: "Buy 2 get 1", kind: "buy_x_get_y", scope: "product", product_slug: "d2c-pages-a", buy_qty: "2", get_qty: "1", get_discount_bps: "10000" });
  assert.equal(bogo.status, 303);
  const promos = await asAdminPath("/admin/promotions");
  assert.match(promos.body, /Buy 2 get 1/);
  assert.match(promos.body, /buy_x_get_y/);

  // Add 3 units of A to the cart: the BOGO discount shows.
  const add = await request({ method: "POST", path: "/cart/add", body: { variant_id: variantAId, quantity: "3" } });
  assert.equal(add.status, 303);
  const cart = await request({ path: "/cart" });
  assert.equal(cart.status, 200);
  assert.match(cart.body, /Buy 2 get 1/);
  assert.match(cart.body, /You may also like/);
  assert.match(cart.body, /D2C Pages B/);

  // Bundles: propose from the same co-occurrence, submit, approve.
  const proposed = await asAdminPath("/admin/d2c/bundles/propose", "POST", { store_id: storeId });
  assert.equal(proposed.status, 303);
  const d2cBundles = await asAdminPath(`/admin/d2c?store=${storeId}`);
  const bundleId = uuidIn(d2cBundles.body, "/admin/d2c/bundles");
  assert.ok(bundleId, "a bundle was proposed");
  assert.match(d2cBundles.body, /2698/);
  const submitted = await asAdminPath(`/admin/d2c/bundles/${bundleId}/submit`, "POST", {});
  assert.equal(submitted.status, 303);
  const approved = await asAdminPath(`/admin/d2c/bundles/${bundleId}/approve`, "POST", {});
  assert.equal(approved.status, 303);
  const d2cApproved = await asAdminPath(`/admin/d2c?store=${storeId}`);
  assert.match(d2cApproved.body, /approved/);

  // Price rules: an overstock rule clears A from 1999 to 1599.
  const rule = await asAdminPath("/admin/d2c/price-rules", "POST", { store_id: storeId, variant_sku: "D2C-PAGES-A", kind: "overstock", threshold_quantity: "50", discount_bps: "2000" });
  assert.equal(rule.status, 303);
  const applied = await asAdminPath("/admin/d2c/price-rules/apply", "POST", { store_id: storeId });
  assert.equal(applied.status, 303);
  const { rows: [variant] } = await asOrg(ctx.app, orgId, async (c) => c.query("SELECT price_minor FROM product_variants WHERE id = $1", [variantAId]));
  assert.equal(variant.price_minor, 1599);
  void productAId;
  void productBId;
});
