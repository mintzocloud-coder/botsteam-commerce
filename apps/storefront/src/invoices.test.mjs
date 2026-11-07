import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-Postgres + real-HTTP tests for Phase 6 workstream B (migration
// 0027). An invoice is a legal snapshot from the order: the numbers
// come from the order row only, never from AI, and never change after
// issue. Test files run serially (--test-concurrency=1) because every
// file resets the same disposable database.

let ctx;
let storefront;
let port;
process.env.CSRF_SECRET = "test-csrf-secret";

const HOST = "invoices.example.test";
let orgId;
let orgBId;
let storeId;
let orderId;
let orderGbId;
let ownerToken;
let ownerBToken;
const PRIYA_TOKEN = "priya-invoice-token";
const ROHAN_TOKEN = "rohan-invoice-token";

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

const asPriya = (opts) => request({ ...opts, extraCookie: `customer_token=${PRIYA_TOKEN}` });
const asRohan = (opts) => request({ ...opts, extraCookie: `customer_token=${ROHAN_TOKEN}` });
const asAdminPath = (path, method = "GET") => request({ method, path, extraCookie: `owner_token=${ownerToken}` });
const asAdminBPath = (path) => request({ path, extraCookie: `owner_token=${ownerBToken}` });

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  orgBId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "invoices-org", "Invoices Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "invoices-brand", "Invoices Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "invoices-store", "Invoices Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [store.id, "alpha", "Alpha"]);
    const { rows: [variant] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'INR', 'active') RETURNING id", [product.id, "ALPHA-1"]);
    const { rows: [taxRule] } = await c.query(
      "INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'IN', 'GST 18%', 1800, false) RETURNING id",
      [orgId, store.id],
    );
    const { rows: [shipRule] } = await c.query(
      "INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'IN', 99, 'INR') RETURNING id",
      [orgId, store.id],
    );
    const { rows: [priya] } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgId, "priya@example.test", "Priya"]);
    const { rows: [rohan] } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgId, "rohan@example.test", "Rohan"]);
    const { rows: [quote] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, 1999, 'INR', now() + interval '15 minutes') RETURNING id", [variant.id]);
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (id, store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, 'INR', now() + interval '1 day') RETURNING id",
      [randomUUID(), store.id, createHash("sha256").update("invoices-cart-token").digest("hex")],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'INR')", [cart.id, variant.id]);
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'INR', now() + interval '1 hour') RETURNING id", [cart.id]);
    await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'INR')", [checkout.id, variant.id, quote.id]);
    const { rows: [priceQuote] } = await c.query(
      "INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, shipping_rule_id, tax_rule_id, expires_at, hash) VALUES ($1, $2, $3, 'INR', 'IN', 1999, 99, 360, 0, 2458, $4, $5, now() + interval '15 minutes', 'seed-hash') RETURNING id",
      [orgId, checkout.id, store.id, shipRule.id, taxRule.id],
    );
    // Lines 1999 + freight 99 + tax 360 = total 2458 (trigger-maintained).
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, customer_id, order_number, currency, freight_minor, tax_minor, discount_minor, total_minor, price_quote_id) VALUES ($1, $2, $3, 'ORD-000001', 'INR', 99, 360, 0, 2458, $4) RETURNING id",
      [store.id, checkout.id, priya.id, priceQuote.id],
    );
    orderId = order.id;
    await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'INR')", [order.id, variant.id, quote.id]);
    // A second order for the same customer, shipped to GB: UK VAT 20%,
    // not GST — the invoice must show the tax of the ORDER'S country.
    const { rows: [taxRuleGb] } = await c.query(
      "INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'GB', 'UK VAT 20%', 2000, false) RETURNING id",
      [orgId, store.id],
    );
    const { rows: [shipRuleGb] } = await c.query(
      "INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'GB', 500, 'GBP') RETURNING id",
      [orgId, store.id],
    );
    const { rows: [quoteGb] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, 1999, 'GBP', now() + interval '15 minutes') RETURNING id", [variant.id]);
    const { rows: [cartGb] } = await c.query(
      "INSERT INTO carts (id, store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, 'GBP', now() + interval '1 day') RETURNING id",
      [randomUUID(), store.id, createHash("sha256").update("invoices-cart-token-gb").digest("hex")],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'GBP')", [cartGb.id, variant.id]);
    const { rows: [checkoutGb] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'GBP', now() + interval '1 hour') RETURNING id", [cartGb.id]);
    await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'GBP')", [checkoutGb.id, variant.id, quoteGb.id]);
    const { rows: [priceQuoteGb] } = await c.query(
      "INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, shipping_rule_id, tax_rule_id, expires_at, hash) VALUES ($1, $2, $3, 'GBP', 'GB', 1999, 500, 400, 0, 2899, $4, $5, now() + interval '15 minutes', 'seed-hash-gb') RETURNING id",
      [orgId, checkoutGb.id, store.id, shipRuleGb.id, taxRuleGb.id],
    );
    // Lines 1999 + freight 500 + tax 400 = total 2899.
    const { rows: [orderGb] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, customer_id, order_number, currency, freight_minor, tax_minor, discount_minor, total_minor, price_quote_id) VALUES ($1, $2, $3, 'ORD-000002', 'GBP', 500, 400, 0, 2899, $4) RETURNING id",
      [store.id, checkoutGb.id, priya.id, priceQuoteGb.id],
    );
    orderGbId = orderGb.id;
    await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'GBP')", [orderGb.id, variant.id, quoteGb.id]);
    await c.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '30 days')",
      [orgId, priya.id, store.id, sha256Hex(PRIYA_TOKEN)],
    );
    await c.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '30 days')",
      [orgId, rohan.id, store.id, sha256Hex(ROHAN_TOKEN)],
    );
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
  });
  await asOrg(ctx.app, orgBId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgBId, "invoices-other", "Invoices Other"]);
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

test("invoices: the account order page links to the invoice", { skip: !hasDb && skipReason }, async () => {
  const page = await asPriya({ path: `/account/orders/${orderId}` });
  assert.equal(page.status, 200);
  assert.match(page.body, /Download invoice/);
  assert.match(page.body, new RegExp(`/account/orders/${orderId}/invoice`));
});

test("invoices: first view issues one invoice with the exact order amounts", { skip: !hasDb && skipReason }, async () => {
  const first = await asPriya({ path: `/account/orders/${orderId}/invoice` });
  assert.equal(first.status, 200);
  // The number comes from a global sequence that survives a table
  // reset, so capture it instead of assuming INV-000001.
  const issued = first.body.match(/Invoice (INV-\d{6})/);
  assert.ok(issued, "the invoice page shows an invoice number");
  const number = issued[1];
  assert.match(first.body, /ORD-000001/);
  assert.match(first.body, /GST 18% \(18\.00%\)/);
  assert.match(first.body, /Alpha \(ALPHA-1\)/);
  assert.match(first.body, /₹19\.99/);
  assert.match(first.body, /₹0\.99/);
  assert.match(first.body, /₹3\.60/);
  assert.match(first.body, /₹24\.58/);
  assert.match(first.body, /Priya/);
  assert.doesNotMatch(first.body, /VOIDED/);
  // A second view is the same invoice — never a second number.
  const second = await asPriya({ path: `/account/orders/${orderId}/invoice` });
  assert.match(second.body, new RegExp(`Invoice ${number}`));
  const { rows } = await asOrg(ctx.app, orgId, async (c) => {
    const r = await c.query("SELECT invoice_number, status, subtotal_minor, total_minor FROM invoices");
    return r;
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].invoice_number, number);
  assert.equal(rows[0].status, "issued");
  assert.equal(rows[0].subtotal_minor, 1999);
  assert.equal(rows[0].total_minor, 2458);
});

test("invoices: a GB order shows UK VAT and its destination, the IN order shows GST", { skip: !hasDb && skipReason }, async () => {
  const gb = await asPriya({ path: `/account/orders/${orderGbId}/invoice` });
  assert.equal(gb.status, 200);
  assert.match(gb.body, /ORD-000002/);
  assert.match(gb.body, /UK VAT 20% \(20\.00%\)/);
  assert.match(gb.body, /Destination: GB/);
  assert.match(gb.body, /£28\.99/);
  assert.doesNotMatch(gb.body, /GST/);
  const first = await asPriya({ path: `/account/orders/${orderId}/invoice` });
  assert.match(first.body, /GST 18% \(18\.00%\)/);
  assert.match(first.body, /Destination: IN/);
  assert.doesNotMatch(first.body, /VAT/);
});

test("invoices: another customer gets a 404, an anonymous visitor gets the sign-in page", { skip: !hasDb && skipReason }, async () => {
  const rohan = await asRohan({ path: `/account/orders/${orderId}/invoice` });
  assert.equal(rohan.status, 404);
  const anon = await request({ path: `/account/orders/${orderId}/invoice` });
  assert.equal(anon.status, 200);
  assert.match(anon.body, /Your account/);
  assert.doesNotMatch(anon.body, /Invoice INV-/);
});

test("invoices: the admin list links to the invoice; void marks it VOIDED and a second void is a 404", { skip: !hasDb && skipReason }, async () => {
  const list = await asAdminPath("/admin/orders");
  assert.equal(list.status, 200);
  assert.match(list.body, new RegExp(`/admin/orders/${orderId}/invoice`));
  const page = await asAdminPath(`/admin/orders/${orderId}/invoice`);
  assert.equal(page.status, 200);
  assert.match(page.body, /Invoice INV-\d{6}/);
  assert.match(page.body, /Void this invoice/);
  const voided = await asAdminPath(`/admin/orders/${orderId}/invoice/void`, "POST");
  assert.equal(voided.status, 303);
  assert.equal(voided.location, `/admin/orders/${orderId}/invoice`);
  const after = await asAdminPath(`/admin/orders/${orderId}/invoice`);
  assert.match(after.body, /VOIDED/);
  assert.doesNotMatch(after.body, /Void this invoice/);
  const again = await asAdminPath(`/admin/orders/${orderId}/invoice/void`, "POST");
  assert.equal(again.status, 404);
  // Another org's admin sees nothing.
  const other = await asAdminBPath(`/admin/orders/${orderId}/invoice`);
  assert.equal(other.status, 404);
});
