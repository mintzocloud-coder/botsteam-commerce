import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { priceCheckout } from "../../../packages/commerce-core/src/pricing.mjs";
import { createPaymentSession } from "../../../packages/commerce-core/src/order-capture.mjs";
import { createTestProvider } from "../../../packages/psp/src/test-provider.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-HTTP tests for the P3-06 admin recovery surface (/admin/payments).
// The recovery functions themselves are covered in
// payment-recovery.test.mjs; this file proves the admin page lists a
// stuck payment and the release action works over HTTP. Test files
// run serially (--test-concurrency=1) because every file resets the
// same disposable database.

process.env.PSP_TEST_WEBHOOK_SECRET = "p3-06-admin-secret";
const provider = createTestProvider({ webhookSecret: "p3-06-admin-secret" });

let ctx;
let storefront;
let port;
process.env.CSRF_SECRET = "test-csrf-secret";

const HOST = "payments.example.test";
let orgId;
let storeId;
let ownerToken;
let orderNumber;
let providerIntentId;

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

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "pay-org", "Pay Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "pay-brand", "Pay Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "pay-store", "Pay Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "pay-widget", "Pay Widget"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, "PAY-1"],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id",
      [variant.id],
    );
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, tokenHash("pay-cart")],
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
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgId, "buyer@example.test", "Test Buyer"],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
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
    providerIntentId = session.providerIntentId;
    await provider.simulateCustomerPayment(c, { providerIntentId, outcome: "authorized" });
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

test("p3-06: /admin/payments lists the authorized-only payment", { skip: !hasDb && skipReason }, async () => {
  const page = await asAdminPath("/admin/payments");
  assert.equal(page.status, 200);
  assert.match(page.body, /Authorized-only/);
  assert.match(page.body, new RegExp(orderNumber));
  assert.match(page.body, /Capture \+ confirm/);
  assert.match(page.body, /Release hold/);
});

test("p3-06: releasing the hold over HTTP frees the payment for retry", { skip: !hasDb && skipReason }, async () => {
  const released = await asAdminPath("/admin/payments/recover", "POST", { provider_intent_id: providerIntentId, action: "release" });
  assert.equal(released.status, 200);
  assert.match(released.body, /Hold released/);
  let status;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM payment_intents WHERE provider_intent_id = $1", [providerIntentId]);
    status = row.status;
  });
  assert.equal(status, "cancelled");
});
