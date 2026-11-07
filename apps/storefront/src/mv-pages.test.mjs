import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-HTTP tests for the Commerce Models multi-vendor admin surface:
// vendors + offers, resellers, affiliates (first-touch click),
// gift orders, POS orders, and the order channel record.

process.env.CSRF_SECRET="b2b-test-secret-do-not-use-in-production"

let ctx;
let storefront;
let port;
const HOST = "mv.example.test";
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
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "mv-pages-org", "MV Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "mv-pages-brand", "MV Pages Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "mv-pages-store", "MV Pages Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [productA] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "mv-pages-a", "MV Pages A"],
    );
    productAId = productA.id;
    const { rows: [variantA] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [productA.id, "MV-PAGES-A"],
    );
    variantAId = variantA.id;
    const { rows: [productB] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "mv-pages-b", "MV Pages B"],
    );
    productBId = productB.id;
    const { rows: [variantB] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 999, 'USD', 'active') RETURNING id",
      [productB.id, "MV-PAGES-B"],
    );
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, "MV Pages Supplier"]);
    for (const [variantId, sku, cost] of [[variantA.id, "MV-PAGES-A-SUP", 1000], [variantB.id, "MV-PAGES-B-SUP", 400]]) {
      const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, sku, `Supply ${sku}`]);
      await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, $3, 'USD', true)", [variantId, sp.id, cost]);
    }
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 100, 0)", [orgId, variantA.id, supplier.id]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
  });
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("mv pages: vendors + offers + resellers + affiliates + gifts + POS over admin routes", { skip: !hasDb && skipReason }, async () => {
  const page = await asAdminPath("/admin/vendors");
  assert.equal(page.status, 200);
  assert.match(page.body, /Multi-vendor/);

  // Vendor: create + approve.
  const created = await asAdminPath("/admin/vendors", "POST", { store_id: storeId, name: "Pages Vendor", email: "pages-vendor@example.test", commission_bps: "1000" });
  assert.equal(created.status, 303);
  const vendorId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [v] } = await c.query("SELECT id FROM mv_vendors WHERE email = 'pages-vendor@example.test'");
    return v.id;
  });
  const approved = await asAdminPath(`/admin/vendors/${vendorId}/approve`, "POST", {});
  assert.equal(approved.status, 303);

  // Offer: create + activate (the variant price becomes the offer price).
  const offerCreated = await asAdminPath("/admin/vendors/offers", "POST", { vendor_id: vendorId, variant_sku: "MV-PAGES-A", cost_minor: "1000", price_minor: "1999" });
  assert.equal(offerCreated.status, 303);
  const offerId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [o] } = await c.query("SELECT id FROM mv_vendor_offers WHERE vendor_id = $1", [vendorId]);
    return o.id;
  });
  const activated = await asAdminPath(`/admin/vendors/offers/${offerId}/activate`, "POST", {});
  assert.equal(activated.status, 303);
  const after = await asAdminPath("/admin/vendors");
  assert.match(after.body, /Pages Vendor/);
  assert.match(after.body, /active/);

  // Reseller: create + approve + price + order (MOQ 1, 2 units at 1400).
  const resellerCreated = await asAdminPath("/admin/vendors/resellers", "POST", { store_id: storeId, name: "Pages Reseller", email: "pages-reseller@example.test" });
  assert.equal(resellerCreated.status, 303);
  const resellerId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT id FROM mv_resellers WHERE email = 'pages-reseller@example.test'");
    return r.id;
  });
  assert.equal((await asAdminPath(`/admin/vendors/resellers/${resellerId}/approve`, "POST", {})).status, 303);
  assert.equal((await asAdminPath("/admin/vendors/resellers/prices", "POST", { reseller_id: resellerId, variant_sku: "MV-PAGES-A", price_minor: "1400", moq: "1" })).status, 303);
  const resellerOrder = await asAdminPath("/admin/vendors/resellers/orders", "POST", { reseller_id: resellerId, store_id: storeId, variant_sku: "MV-PAGES-A", quantity: "2" });
  assert.equal(resellerOrder.status, 303);
  const resellerTotal = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [o] } = await c.query("SELECT o.total_minor FROM mv_reseller_orders ro JOIN merchant_orders o ON o.id = ro.order_id WHERE ro.reseller_id = $1", [resellerId]);
    return o.total_minor;
  });
  assert.equal(Number(resellerTotal), 2800, "2 × the reseller price 1400");

  // Affiliate: create + approve, then the first-touch click over /shop?ref=.
  const affiliateCreated = await asAdminPath("/admin/vendors/affiliates", "POST", { store_id: storeId, name: "Pages Affiliate", email: "pages-aff@example.test", code: "pages-aff", commission_bps: "500" });
  assert.equal(affiliateCreated.status, 303);
  const affiliateId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [a] } = await c.query("SELECT id FROM mv_affiliates WHERE code = 'pages-aff'");
    return a.id;
  });
  assert.equal((await asAdminPath(`/admin/vendors/affiliates/${affiliateId}/approve`, "POST", {})).status, 303);
  const cartToken = randomBytes(16).toString("hex");
  const shop = await request({ path: "/shop?ref=pages-aff", extraCookie: `cart_token=${cartToken}` });
  assert.equal(shop.status, 200);
  const clicks = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT * FROM mv_affiliate_clicks WHERE affiliate_id = $1", [affiliateId]);
    return rows;
  });
  assert.equal(clicks.length, 1, "the first-touch click is recorded");
  assert.equal(clicks[0].session_token_hash, tokenHash(cartToken), "the click is keyed by the cart session hash");

  // Gift order: create + submit + fulfil (one bulk order + one invoice).
  const companyId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [co] } = await c.query("INSERT INTO b2b_companies (org_id, store_id, name, status, credit_limit_minor, payment_terms) VALUES ($1, $2, 'Pages Gift Co', 'active', 100000, 'net-30') RETURNING id", [orgId, storeId]);
    return co.id;
  });
  const giftCreated = await asAdminPath("/admin/vendors/gifts", "POST", { store_id: storeId, company_id: companyId, message: "Thank you!", recipient_name: "Pages Alice", recipient_email: "pages-alice@example.test", variant_sku: "MV-PAGES-A", quantity: "1" });
  assert.equal(giftCreated.status, 303);
  const giftId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [g] } = await c.query("SELECT id FROM mv_gift_orders WHERE company_id = $1", [companyId]);
    return g.id;
  });
  assert.equal((await asAdminPath(`/admin/vendors/gifts/${giftId}/submit`, "POST", {})).status, 303);
  assert.equal((await asAdminPath(`/admin/vendors/gifts/${giftId}/fulfill`, "POST", {})).status, 303);
  const gift = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [g] } = await c.query("SELECT g.status, o.total_minor, i.id AS invoice_id FROM mv_gift_orders g JOIN merchant_orders o ON o.id = g.order_id LEFT JOIN invoices i ON i.id = g.invoice_id WHERE g.id = $1", [giftId]);
    return g;
  });
  assert.equal(gift.status, "fulfilled");
  assert.equal(Number(gift.total_minor), 1999);
  assert.ok(gift.invoice_id, "one invoice for the company");

  // POS order: reserves shared stock, channel 'pos'.
  const pos = await asAdminPath("/admin/vendors/pos", "POST", { store_id: storeId, variant_sku: "MV-PAGES-A", quantity: "3" });
  assert.equal(pos.status, 303);
  const posChannel = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [ch] } = await c.query("SELECT ch.channel FROM mv_order_channels ch JOIN merchant_orders o ON o.id = ch.order_id WHERE o.total_minor = 5997 ORDER BY ch.created_at DESC LIMIT 1", []);
    return ch;
  });
  assert.equal(posChannel.channel, "pos");
  const stock = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT reserved_quantity FROM inventory_records WHERE variant_id = $1", [variantAId]);
    return r.reserved_quantity;
  });
  // 2 reseller units + 1 gift unit + 3 POS units = 6 reserved.
  assert.equal(Number(stock), 6, "the reseller, gift and POS orders all reserve from the same shared stock");
});
