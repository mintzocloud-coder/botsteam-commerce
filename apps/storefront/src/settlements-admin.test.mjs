import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { priceCheckout } from "../../../packages/commerce-core/src/pricing.mjs";
import { createPaymentSession, confirmPaidOrder } from "../../../packages/commerce-core/src/order-capture.mjs";
import { createTestProvider } from "../../../packages/psp/src/test-provider.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-HTTP tests for the P3-08 admin settlement surface
// (/admin/settlements). The import/reconciliation functions are
// covered in settlements.test.mjs; this file proves the admin page
// lists batches, generating a test settlement over HTTP reconciles
// clean, and a variance can be resolved over HTTP. Test files run
// serially (--test-concurrency=1) because every file resets the same
// disposable database.

process.env.PSP_TEST_WEBHOOK_SECRET = "p3-08-admin-secret";
const provider = createTestProvider({ webhookSecret: "p3-08-admin-secret" });

let ctx;
let storefront;
let port;
process.env.CSRF_SECRET = "test-csrf-secret";

const HOST = "settlements.example.test";
let orgId;
let ownerToken;
let orderTotalMinor;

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

const asAdminPath = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${ownerToken}` });

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

// Wide window (24h either side): the datetime-local form value is
// parsed as local time, so a timezone shift must never push "now"
// outside the window.
function windowFormValues() {
  const from = new Date(Date.now() - 86400e3).toISOString().slice(0, 16);
  const to = new Date(Date.now() + 86400e3).toISOString().slice(0, 16);
  return { from, to };
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "settle-org", "Settle Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "settle-brand", "Settle Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "settle-store", "Settle Store"],
    );
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "settle-widget", "Settle Widget"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, "SET-1"],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id",
      [variant.id],
    );
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, tokenHash("settle-cart")],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 2, 1999, 'USD')", [cart.id, variant.id]);
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
      [cart.id],
    );
    await c.query(
      "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, 'USD')",
      [checkout.id, variant.id, quote.id],
    );
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
    const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
    orderTotalMinor = priced.totalMinor;
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgId, "buyer@example.test", "Test Buyer"],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
       VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8) RETURNING id`,
      [store.id, checkout.id, orderNumber, customer.id, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id],
    );
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, 'USD')",
      [order.id, variant.id, quote.id],
    );
    const session = await createPaymentSession(c, orgId, provider, { orderId: order.id, buyer: { email: "buyer@example.test" } });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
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

test("p3-08: /admin/settlements lists the page and its forms", { skip: !hasDb && skipReason }, async () => {
  const page = await asAdminPath("/admin/settlements");
  assert.equal(page.status, 200);
  assert.match(page.body, /Generate a test settlement/);
  assert.match(page.body, /Import a PSP report by hand/);
  assert.match(page.body, /None\./);
});

test("p3-08: generating a test settlement over HTTP reconciles clean", { skip: !hasDb && skipReason }, async () => {
  const { from, to } = windowFormValues();
  const generated = await asAdminPath("/admin/settlements/generate", "POST", { from, to, currency: "USD" });
  assert.equal(generated.status, 200);
  assert.match(generated.body, /Settlement imported — matched/);
  let status;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM settlement_batches WHERE org_id = $1", [orgId]);
    status = row.status;
  });
  assert.equal(status, "matched");
});

test("p3-08: importing a tampered batch over HTTP is a variance, resolvable with a note", { skip: !hasDb && skipReason }, async () => {
  const { from, to } = windowFormValues();
  // The paid order total is 4947 minor ($49.47); claim $50.47 captured
  // and $50.47 payout — the PSP's arithmetic holds, our records don't.
  const imported = await asAdminPath("/admin/settlements/import", "POST", {
    batch_id: "test_admin_tampered", range_start: from, range_end: to, currency: "USD",
    captured: "50.47", refunded: "0.00", fees: "0.00", payout: "50.47", settlement_count: "1",
  });
  assert.equal(imported.status, 200);
  assert.match(imported.body, /imported — variance/);
  let batchId;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM settlement_batches WHERE batch_id = 'test_admin_tampered'");
    batchId = row.id;
  });
  const resolved = await asAdminPath(`/admin/settlements/${batchId}/resolve`, "POST", { note: "settlement timing lag" });
  assert.equal(resolved.status, 200);
  assert.match(resolved.body, /Variance resolved/);
  let status;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM settlement_batches WHERE id = $1", [batchId]);
    status = row.status;
  });
  assert.equal(status, "resolved");
});
