import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { priceCheckout } from "../../../packages/commerce-core/src/pricing.mjs";
import { createPaymentSession, confirmPaidOrder } from "../../../packages/commerce-core/src/order-capture.mjs";
import { importSettlementBatch } from "../../../packages/commerce-core/src/settlements.mjs";
import { createTestProvider } from "../../../packages/psp/src/test-provider.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-HTTP tests for the P5 analytics admin surface
// (/admin/analytics). The projections are covered in
// analytics.test.mjs; this file proves the dashboard renders real
// numbers and the margin detail page shows the lineage. Test files
// run serially (--test-concurrency=1) because every file resets the
// same disposable database.

process.env.PSP_TEST_WEBHOOK_SECRET = "p5-admin-secret";
const provider = createTestProvider({ webhookSecret: "p5-admin-secret" });

process.env.CSRF_SECRET = "test-csrf-secret";

let ctx;
let storefront;
let port;
const HOST = "analytics.example.test";
let orgId;
let ownerToken;
let orderId;
let orderNumber;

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
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "analytics-org", "Analytics Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "analytics-brand", "Analytics Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "analytics-store", "Analytics Store"],
    );
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "analytics-widget", "Analytics Widget"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, "AN-1"],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id",
      [variant.id],
    );
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, tokenHash("analytics-cart")],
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
    orderId = order.id;
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, 'USD')",
      [order.id, variant.id, quote.id],
    );
    const session = await createPaymentSession(c, orgId, provider, { orderId: order.id, buyer: { email: "buyer@example.test" } });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, 'Test Supplier', 'test') RETURNING id", [orgId]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'SUP-TEE', 'Test T-Shirt') RETURNING id", [supplier.id]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1000, 'USD', true)", [variant.id, sp.id]);
    const from = new Date(Date.now() - 3600e3).toISOString();
    const to = new Date(Date.now() + 3600e3).toISOString();
    const batch = await provider.simulateSettlementBatch(c, { from, to, currency: "USD", batchId: "test_p5_admin" });
    await importSettlementBatch(c, orgId, batch);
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

test("p5: /admin/analytics shows real numbers for the window", { skip: !hasDb && skipReason }, async () => {
  // Wide window (24h either side): the datetime-local form value is
  // parsed as local time, so a timezone shift must never push "now"
  // outside the window.
  const from = new Date(Date.now() - 86400e3).toISOString().slice(0, 16);
  const to = new Date(Date.now() + 86400e3).toISOString().slice(0, 16);
  const page = await asAdminPath(`/admin/analytics?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&currency=USD`);
  assert.equal(page.status, 200);
  assert.match(page.body, /Revenue USD 49\.47/);
  assert.match(page.body, /Orders paid 1/);
  assert.match(page.body, /Realized margin USD 19\.98/);
  assert.match(page.body, new RegExp(orderNumber));
});

test("p5: /admin/analytics/orders/:id shows the margin with its inputs", { skip: !hasDb && skipReason }, async () => {
  const page = await asAdminPath(`/admin/analytics/orders/${orderId}`);
  assert.equal(page.status, 200);
  assert.match(page.body, /Realized margin: USD 19\.98/);
  assert.match(page.body, /Supplier cost USD 20\.00/);
  assert.match(page.body, /Every input comes from a real record/);
});

test("p5-07/08/09/12: the report pages render real numbers — funnel, products, finance, cohorts, quality", { skip: !hasDb && skipReason }, async () => {
  const from = new Date(Date.now() - 86400e3).toISOString().slice(0, 16);
  const to = new Date(Date.now() + 86400e3).toISOString().slice(0, 16);
  const q = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&currency=USD`;
  const funnel = await asAdminPath(`/admin/analytics/funnel?${q}`);
  assert.equal(funnel.status, 200);
  // The seeded order was placed via raw SQL, so only the paid step
  // has a recorded event (confirmPaidOrder records order_paid);
  // the funnel shows the measured steps and the reconciliation
  // names the gap instead of hiding it.
  assert.match(funnel.body, /Orders paid/);
  assert.match(funnel.body, /Reconciliation/);
  assert.match(funnel.body, /mismatch|reconcile/i);
  const products = await asAdminPath(`/admin/analytics/products?${q}`);
  assert.equal(products.status, 200);
  assert.match(products.body, /Analytics Widget/);
  assert.match(products.body, /USD 39\.98/);
  assert.match(products.body, /USD 19\.98/);
  const finance = await asAdminPath(`/admin/analytics/finance?${q}`);
  assert.equal(finance.status, 200);
  assert.match(finance.body, /Realized margin USD 19\.98/);
  assert.match(finance.body, /test_p5_admin/);
  const cohorts = await asAdminPath(`/admin/analytics/cohorts?${q}`);
  assert.equal(cohorts.status, 200);
  assert.match(cohorts.body, /Cohorts/);
  assert.match(cohorts.body, /No search-console source is connected/);
  const quality = await asAdminPath(`/admin/analytics/quality`);
  assert.equal(quality.status, 200);
  assert.match(quality.body, /Data quality/);
  assert.match(quality.body, /open_settlement_variances/);
});

test("p5-12: POST /admin/analytics/quality/run fires the checks and reports the alerts opened", { skip: !hasDb && skipReason }, async () => {
  const page = await asAdminPath(`/admin/analytics/quality/run`, "POST", {});
  assert.equal(page.status, 200);
  assert.match(page.body, /Checks ran — no breach, no alert opened/);
});

test("p5-13: every analytics report screen renders 200 with a mobile viewport meta", { skip: !hasDb && skipReason }, async () => {
  const from = new Date(Date.now() - 86400e3).toISOString().slice(0, 16);
  const to = new Date(Date.now() + 86400e3).toISOString().slice(0, 16);
  const q = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&currency=USD`;
  const screens = [
    `/admin/analytics?${q}`,
    `/admin/analytics/orders/${orderId}`,
    `/admin/analytics/funnel?${q}`,
    `/admin/analytics/products?${q}`,
    `/admin/analytics/finance?${q}`,
    `/admin/analytics/cohorts?${q}`,
    `/admin/analytics/quality`,
    `/admin/analytics/custom`,
    `/admin/analytics/ai?${q}`,
  ];
  for (const path of screens) {
    const page = await asAdminPath(path);
    assert.equal(page.status, 200, `${path} should render`);
    assert.match(page.body, /<meta name="viewport" content="width=device-width, initial-scale=1">/, `${path} needs the mobile viewport meta`);
    assert.equal(page.body.includes("buyer@example.test"), false, `${path} must not show buyer PII`);
  }
});

test("p5-10/13: a saved custom report can be created, opened and downloaded as a file — and another org cannot open it", { skip: !hasDb && skipReason }, async () => {
  const from = new Date(Date.now() - 86400e3).toISOString().slice(0, 16);
  const to = new Date(Date.now() + 86400e3).toISOString().slice(0, 16);
  const created = await asAdminPath(`/admin/analytics/custom`, "POST", { name: "Admin Top Products", kind: "products", columns: "product,units,revenue_minor" });
  assert.equal(created.status, 303);
  const reportId = created.location.split("/").pop();
  const detail = await asAdminPath(`/admin/analytics/custom/${reportId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /Admin Top Products/);
  const csv = await asAdminPath(`/admin/analytics/export?kind=products&custom=${reportId}&format=csv&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&currency=USD`);
  assert.equal(csv.status, 200);
  assert.match(csv.headers["content-disposition"], /attachment; filename="products-report\.csv"/);
  assert.match(csv.body, /product,units,revenue_minor/);
  assert.match(csv.body, /Analytics Widget,2,3998/);
  // No session at all: the generic 404, nothing leaks.
  const anon = await request({ method: "GET", path: `/admin/analytics/custom/${reportId}` });
  assert.equal(anon.status, 404);
  // Another org's owner: the same generic 404.
  const otherOrgId = randomUUID();
  let otherToken;
  await asOrg(ctx.app, otherOrgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [otherOrgId, "other-org", "Other Org"]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [otherOrgId, randomUUID()]);
    otherToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [otherOrgId, member.id, sha256Hex(otherToken)]);
  });
  const other = await request({ method: "GET", path: `/admin/analytics/custom/${reportId}`, extraCookie: `owner_token=${otherToken}` });
  assert.equal(other.status, 404);
});
