import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";

// Real-Postgres + real-HTTP tests for Master Spec Phase 2 (P4
// promotions on the storefront: /deals + /sale list really
// discounted products, the PDP shows the sale, the cart takes a
// coupon, and placing an order with a coupon charges the
// discounted total and records the usage). Test files run serially
// (--test-concurrency=1) because every file resets the same
// disposable database.

let ctx;
let storefront;
let port;
const HOST = "phase2.example.test";
let orgId;
let storeId;
let productAlpha;
let productBeta;
let variantAlpha;
let variantBeta;

const jar = {};
function request({ method = "GET", path, body, extraCookie }) {
  const cookies = { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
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

async function seedPromotion(slug, promo, rules) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query(
      `INSERT INTO promotions (org_id, store_id, code, name, kind, status, starts_at, ends_at,
         priority, stackable, max_uses, max_uses_per_customer, min_subtotal_minor, currency)
       VALUES ($1, $2, $3, $4, $5, 'draft', $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
      [
        orgId, storeId, promo.code ?? null, promo.name, promo.kind,
        promo.startsAt ?? null, promo.endsAt ?? null, promo.priority ?? 0,
        promo.stackable ?? false, promo.maxUses ?? null,
        promo.maxUsesPerCustomer ?? null, promo.minSubtotalMinor ?? null, "INR",
      ],
    );
    for (const rule of rules) {
      await c.query(
        `INSERT INTO promotion_rules (promotion_id, scope, target_id, discount_bps, discount_minor,
           buy_qty, get_qty, get_discount_bps, bundle_price_minor)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          row.id, rule.scope, rule.targetId ?? null, rule.discountBps ?? null,
          rule.discountMinor ?? null, rule.buyQty ?? null, rule.getQty ?? null,
          rule.getDiscountBps ?? null, rule.bundlePriceMinor ?? null,
        ],
      );
    }
    await c.query("UPDATE promotions SET status = 'active' WHERE id = $1", [row.id]);
    return row.id;
  });
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "phase2-sf", "Phase 2 SF Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "phase2-sf-brand", "Phase 2 SF Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "phase2-sf-store", "Phase 2 SF Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [pa] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [store.id, "alpha", "Alpha"]);
    productAlpha = pa.id;
    const { rows: [va] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'INR', 'active') RETURNING id", [pa.id, "ALPHA-1"]);
    variantAlpha = va.id;
    const { rows: [pb] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [store.id, "beta", "Beta"]);
    productBeta = pb.id;
    const { rows: [vb] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 2999, 'INR', 'active') RETURNING id", [pb.id, "BETA-1"]);
    variantBeta = vb.id;
    // IN ships free above ₹50.00, so the order total is exactly the
    // discounted subtotal in the end-to-end test.
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, free_above_minor, currency) VALUES ($1, $2, 'IN', 0, 5000, 'INR')", [orgId, store.id]);
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("phase2: /deals and /sale are honestly empty while no promotion runs", { skip: !hasDb && skipReason }, async () => {
  const deals = await request({ path: "/deals" });
  assert.equal(deals.status, 200);
  assert.match(deals.body, /No discounted products right now/);
  assert.doesNotMatch(deals.body, /Alpha/);
  const sale = await request({ path: "/sale" });
  assert.equal(sale.status, 200);
  assert.match(sale.body, /No discounted products right now/);
});

test("phase2: /deals and /sale list the really discounted product, with the struck-through price", { skip: !hasDb && skipReason }, async () => {
  await seedPromotion("alpha-25", { name: "25% off Alpha", kind: "percentage_discount" }, [
    { scope: "product", targetId: productAlpha, discountBps: 2500 },
  ]);
  const deals = await request({ path: "/deals" });
  assert.equal(deals.status, 200);
  assert.match(deals.body, /Alpha/);
  assert.doesNotMatch(deals.body, /Beta/);
  // Cheapest variant 1999, 25% off = 499, so the card shows the
  // original struck through and ₹15.00 as the sale price.
  assert.match(deals.body, /<del>₹19.99<\/del>/);
  assert.match(deals.body, /₹15.00/);
  const sale = await request({ path: "/sale" });
  assert.match(sale.body, /Alpha/);
});

test("phase2: the PDP shows the sale on the cheapest variant", { skip: !hasDb && skipReason }, async () => {
  const pdp = await request({ path: "/products/alpha" });
  assert.equal(pdp.status, 200);
  assert.match(pdp.body, /On sale/);
  assert.match(pdp.body, /save ₹4.99/);
  const beta = await request({ path: "/products/beta" });
  assert.doesNotMatch(beta.body, /On sale/);
});

test("phase2: a coupon applies on the cart and the total after discount is shown", { skip: !hasDb && skipReason }, async () => {
  await seedPromotion("save30", { code: "SAVE30", name: "Save 30%", kind: "percentage_discount" }, [
    { scope: "cart", discountBps: 3000 },
  ]);
  const added = await request({ method: "POST", path: "/cart/add", body: { variant_id: variantAlpha, quantity: "1" } });
  assert.equal(added.status, 303);
  const applied = await request({ method: "POST", path: "/cart/coupon", body: { code: "save30" } });
  assert.equal(applied.status, 303);
  assert.equal(applied.location, "/cart");
  const cart = await request({ path: "/cart" });
  assert.equal(cart.status, 200);
  assert.match(cart.body, /Coupon <strong>SAVE30<\/strong> applied/);
  // 30% of ₹19.99 = ₹5.99 off (and it beats the automatic 25% off
  // Alpha, ₹4.99, in the best-first stacking contest); total after
  // discount ₹14.00.
  assert.match(cart.body, /Discount \(Save 30%\): −₹5.99/);
  assert.match(cart.body, /Total after discount: ₹14.00/);
});

test("phase2: a wrong coupon is refused with a plain message and is not stored", { skip: !hasDb && skipReason }, async () => {
  const refused = await request({ method: "POST", path: "/cart/coupon", body: { code: "NOPE" } });
  assert.equal(refused.status, 200);
  assert.match(refused.body, /That coupon code does not exist/);
  // The SAVE30 coupon from the previous test is still the one on
  // the cart — the refused code did not replace it.
  assert.match(refused.body, /Coupon <strong>SAVE30<\/strong> applied/);
  const removed = await request({ method: "POST", path: "/cart/coupon/remove", body: {} });
  assert.equal(removed.status, 303);
  const cart = await request({ path: "/cart" });
  assert.doesNotMatch(cart.body, /Coupon <strong>SAVE30<\/strong>/);
  assert.match(cart.body, /Coupon code/);
});

test("phase2: placing an order with a coupon charges the discounted total and records the usage", { skip: !hasDb && skipReason }, async () => {
  // Fresh cart state: the previous test removed the coupon, and the
  // cart still holds 1x Alpha. Re-apply SAVE30, then check out.
  const applied = await request({ method: "POST", path: "/cart/coupon", body: { code: "SAVE30" } });
  assert.equal(applied.status, 303);
  const checkout = await request({ method: "POST", path: "/cart/checkout", body: {} });
  assert.equal(checkout.status, 303);
  const checkoutId = checkout.location.split("/checkout/")[1];
  assert.ok(checkoutId);
  const placed = await request({
    method: "POST",
    path: `/checkout/${checkoutId}/place`,
    body: {
      name: "Priya",
      email: "priya@example.test",
      phone: "",
      line1: "1 Main Road",
      line2: "",
      city: "Surat",
      state: "Gujarat",
      postal_code: "395001",
      country: "IN",
    },
  });
  assert.equal(placed.status, 303);
  assert.match(placed.location, /^\/orders\//);
  const orderId = placed.location.split("/orders/")[1];
  // merchant_orders is RLS FORCED: read it inside the org context,
  // or the query sees nothing and the order looks missing.
  const { rows: [order] } = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT total_minor, discount_minor FROM merchant_orders WHERE id = $1", [orderId]),
  );
  // Subtotal 1999, 30% off = 599 discount (beating the automatic
  // 25% off Alpha, 499), IN freight 0, no tax: the order total is
  // 1400, and the discount is on the order.
  assert.equal(order.discount_minor, 599);
  assert.equal(order.total_minor, 1400);
  const { rows: usages } = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT COUNT(*)::int AS n FROM promotion_usages WHERE order_id = $1", [orderId]),
  );
  if (usages[0].n !== 1) {
    // Diagnostic dump (owner pool bypasses RLS): what did the place
    // actually write? CI fails this assert while local passes — the
    // dump shows whether the usage row is missing, on another order,
    // or merely invisible to the RLS policy.
    const dump = await ctx.owner.query(
      "SELECT (SELECT json_agg(row_to_json(u)) FROM promotion_usages u) AS usages, (SELECT json_agg(row_to_json(o)) FROM merchant_orders o) AS orders, (SELECT json_agg(row_to_json(p)) FROM promotions p) AS promos",
    );
    console.log("PHASE2-DIAG orderId=" + orderId + " checkoutId=" + checkoutId + " " + JSON.stringify(dump.rows[0]));
  }
  assert.equal(usages[0].n, 1, "one usage row for the coupon, on the order");
});
