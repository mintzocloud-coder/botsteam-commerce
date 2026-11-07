import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-HTTP tests for the B2B wholesale core admin surface:
// company → approval → price list → RFQ → quotation → purchase
// order → order, all over the admin routes.

process.env.CSRF_SECRET="b2b-test-secret-do-not-use-in-production";

let ctx;
let storefront;
let port;
const HOST = "b2b.example.test";
let orgId;
let ownerToken;
let storeId;
let variantId;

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

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "b2b-pages-org", "B2B Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "b2b-pages-brand", "B2B Pages Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "b2b-pages-store", "B2B Pages Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "b2b-pages-widget", "B2B Pages Widget"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, "B2B-PAGES-SKU"],
    );
    variantId = variant.id;
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, "B2B Pages Supplier"]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, "B2B-PAGES-SUP", "B2B Pages Supply"]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, moq, is_primary) VALUES ($1, $2, 1000, 'USD', 5, true)", [variant.id, sp.id]);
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

test("b2b pages: company → RFQ → quotation → PO → order over HTTP", { skip: !hasDb && skipReason }, async () => {
  const page = await asAdminPath("/admin/b2b");
  assert.equal(page.status, 200);
  assert.match(page.body, /Companies/);
  const created = await asAdminPath("/admin/b2b/companies", "POST", { store_id: storeId, name: "HTTP Traders", credit_limit_minor: "1000000", payment_terms: "net-30" });
  assert.equal(created.status, 303);
  const companyId = created.location.match(/companies\/([0-9a-f-]{36})/)?.[1];
  assert.ok(companyId);
  // A pending company cannot raise an RFQ.
  const refused = await asAdminPath(`/admin/b2b/companies/${companyId}/rfqs`, "POST", { variant_id: variantId, quantity: "10" });
  assert.equal(refused.status, 200);
  assert.match(refused.body, /not active/);
  const approved = await asAdminPath(`/admin/b2b/companies/${companyId}/approve`, "POST", {});
  assert.equal(approved.status, 303);
  const contact = await asAdminPath(`/admin/b2b/companies/${companyId}/contacts`, "POST", { name: "Priya", email: "priya@http-traders.example.test", is_primary: "yes" });
  assert.equal(contact.status, 303);
  // A price list below the store price is fine; the floor only
  // binds when a variant minimum or a policy sets one.
  const list = await asAdminPath(`/admin/b2b/companies/${companyId}/price-lists`, "POST", { name: "HTTP list", scope: "company" });
  assert.equal(list.status, 303);
  const detail = await asAdminPath(`/admin/b2b/companies/${companyId}`);
  const listId = uuidIn(detail.body, "/admin/b2b/price-lists");
  assert.ok(listId, "the price list shows on the company page");
  const item = await asAdminPath(`/admin/b2b/price-lists/${listId}/items`, "POST", { company_id: companyId, variant_id: variantId, price_minor: "1800", moq: "5" });
  assert.equal(item.status, 303);
  const activated = await asAdminPath(`/admin/b2b/price-lists/${listId}/activate`, "POST", {});
  assert.equal(activated.status, 303);
  // Below the supplier MOQ of 5: refused.
  const belowMoq = await asAdminPath(`/admin/b2b/companies/${companyId}/rfqs`, "POST", { variant_id: variantId, quantity: "2" });
  assert.equal(belowMoq.status, 200);
  assert.match(belowMoq.body, /minimum order quantity/);
  const rfq = await asAdminPath(`/admin/b2b/companies/${companyId}/rfqs`, "POST", { variant_id: variantId, quantity: "10" });
  assert.equal(rfq.status, 303);
  const detail2 = await asAdminPath(`/admin/b2b/companies/${companyId}`);
  const rfqId = uuidIn(detail2.body, "/admin/b2b/rfqs");
  assert.ok(rfqId);
  const submitted = await asAdminPath(`/admin/b2b/rfqs/${rfqId}/submit`, "POST", {});
  assert.equal(submitted.status, 303);
  const validUntil = new Date(Date.now() + 7 * 86400e3).toISOString().slice(0, 10);
  const quoted = await asAdminPath(`/admin/b2b/rfqs/${rfqId}/quotations`, "POST", { valid_until: validUntil });
  assert.equal(quoted.status, 303);
  const detail3 = await asAdminPath(`/admin/b2b/companies/${companyId}`);
  assert.match(detail3.body, /18000/, "the quotation totals 10 × the company list price 1800");
  const quoteId = uuidIn(detail3.body, "/admin/b2b/quotations");
  assert.ok(quoteId);
  const sent = await asAdminPath(`/admin/b2b/quotations/${quoteId}/send`, "POST", {});
  assert.equal(sent.status, 303);
  const accepted = await asAdminPath(`/admin/b2b/quotations/${quoteId}/accept`, "POST", {});
  assert.equal(accepted.status, 303);
  const po = await asAdminPath(`/admin/b2b/quotations/${quoteId}/purchase-orders`, "POST", {});
  assert.equal(po.status, 303);
  const detail4 = await asAdminPath(`/admin/b2b/companies/${companyId}`);
  assert.match(detail4.body, /PO-\d{6}/);
  const poId = uuidIn(detail4.body, "/admin/b2b/purchase-orders");
  assert.ok(poId);
  const poSubmitted = await asAdminPath(`/admin/b2b/purchase-orders/${poId}/submit`, "POST", {});
  assert.equal(poSubmitted.status, 303);
  const poApproved = await asAdminPath(`/admin/b2b/purchase-orders/${poId}/approve`, "POST", {});
  assert.equal(poApproved.status, 303);
  const converted = await asAdminPath(`/admin/b2b/purchase-orders/${poId}/convert`, "POST", {});
  assert.equal(converted.status, 303);
  const detail5 = await asAdminPath(`/admin/b2b/companies/${companyId}`);
  assert.match(detail5.body, /fulfilled/);
  const { rows: [order] } = await asOrg(ctx.app, orgId, async (c) => {
    const r = await c.query("SELECT o.* FROM merchant_orders o JOIN b2b_purchase_orders po ON po.order_id = o.id WHERE po.id = $1", [poId]);
    return r;
  });
  assert.equal(order.total_minor, 18000);
  assert.equal(order.customer_id, null);
});
