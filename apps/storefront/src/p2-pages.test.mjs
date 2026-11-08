import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-HTTP tests for the P2 Growth admin surface: hub, brand checks,
// supplier quality, profit allocation, simulation lab, tenants.

process.env.CSRF_SECRET="b2b-test-secret-do-not-use-in-production"

let ctx;
let storefront;
let port;
const HOST = "p2.example.test";
let orgId;
let ownerToken;
let storeId;
let supplierId;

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
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "p2-pages-org", "P2 Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'p2-pages-brand', 'P2 Pages Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, 'p2-pages-store', 'P2 Pages Store', 'USD', 'US') RETURNING id",
      [orgId, brand.id],
    );
    storeId = store.id;
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'p2-pages-a', 'P2 Pages A', 'active') RETURNING id",
      [store.id, brand.id],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, 'P2-PAGES-A', 1999, 'USD', 'active') RETURNING id",
      [product.id],
    );
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, 'P2 Pages Supplier', 'test') RETURNING id", [orgId]);
    supplierId = supplier.id;
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'P2-PAGES-A-SUP', 'P2 Pages Supply') RETURNING id", [supplier.id]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1000, 'USD', true)", [variant.id, sp.id]);
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 100, 0)", [orgId, variant.id, supplier.id]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerToken = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(ownerToken)],
    );
  });
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("p2 pages: hub, brand checks, quality, profit plan, lab run and tenant provisioning over admin routes", { skip: !hasDb && skipReason }, async () => {
  const hub = await asAdminPath("/admin/p2");
  assert.equal(hub.status, 200);
  assert.match(hub.body, /P2 Growth/);

  const brandPage = await asAdminPath("/admin/p2/brand");
  assert.equal(brandPage.status, 200);
  const ran = await asAdminPath("/admin/p2/brand/checks", "POST", { store_id: storeId });
  assert.equal(ran.status, 303);
  const brandAfter = await asAdminPath(`/admin/p2/brand?store=${storeId}`);
  assert.equal(brandAfter.status, 200);
  assert.match(brandAfter.body, /brand_kit_missing/);

  const qualityPage = await asAdminPath("/admin/p2/quality");
  assert.equal(qualityPage.status, 200);
  const computed = await asAdminPath("/admin/p2/quality/compute", "POST", { supplier_id: supplierId, window_days: "90" });
  assert.equal(computed.status, 303);
  const qualityAfter = await asAdminPath("/admin/p2/quality");
  assert.equal(qualityAfter.status, 200);
  assert.match(qualityAfter.body, /P2 Pages Supplier/);
  assert.match(qualityAfter.body, /good/);

  const profitPage = await asAdminPath("/admin/p2/profit");
  assert.equal(profitPage.status, 200);
  const created = await asAdminPath("/admin/p2/profit/opportunities", "POST", {
    store_id: storeId, source_type: "manual", name: "Pages Manual",
    expected_contribution_minor: "5000", required_spend_minor: "10000", floor_ok: "1",
  });
  assert.equal(created.status, 303);
  const planned = await asAdminPath("/admin/p2/profit/plans", "POST", {
    store_id: storeId, available_budget_minor: "20000", daily_budget_minor: "20000",
  });
  assert.equal(planned.status, 303);
  const profitAfter = await asAdminPath(`/admin/p2/profit?store=${storeId}`);
  assert.equal(profitAfter.status, 200);
  assert.match(profitAfter.body, /Pages Manual/);
  assert.match(profitAfter.body, /proposed/);
  const allocationId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM p2_profit_allocations WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]);
    return row.id;
  });
  const approved = await asAdminPath(`/admin/p2/profit/allocations/${allocationId}/approve`, "POST", {});
  assert.equal(approved.status, 303);
  const executed = await asAdminPath(`/admin/p2/profit/allocations/${allocationId}/execute`, "POST", {});
  assert.equal(executed.status, 303);
  const profitDone = await asAdminPath(`/admin/p2/profit?store=${storeId}`);
  assert.match(profitDone.body, /executed/);

  const labPage = await asAdminPath("/admin/p2/lab");
  assert.equal(labPage.status, 200);
  const scenarioCreated = await asAdminPath("/admin/p2/lab/scenarios", "POST", {
    name: "Pages Scenario", kind: "price_change", store_id: storeId,
    inputs: JSON.stringify({ priceMinor: 2199, expectedUnits: 100 }),
  });
  assert.equal(scenarioCreated.status, 303);
  const scenarioId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM p2_lab_scenarios WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]);
    return row.id;
  });
  const run = await asAdminPath(`/admin/p2/lab/scenarios/${scenarioId}/run`, "POST", {});
  assert.equal(run.status, 303);
  const labAfter = await asAdminPath("/admin/p2/lab");
  assert.equal(labAfter.status, 200);
  assert.match(labAfter.body, /Pages Scenario/);
  assert.match(labAfter.body, /done/);

  const tenantsPage = await asAdminPath("/admin/p2/tenants");
  assert.equal(tenantsPage.status, 200);
  const provisioned = await asAdminPath("/admin/p2/tenants", "POST", {
    slug: "p2-pages-tenant", name: "P2 Pages Tenant", plan: "starter",
    primary: "#7c3aed", story: "Pages tenant.",
  });
  assert.equal(provisioned.status, 303);
  const tenantsAfter = await asAdminPath("/admin/p2/tenants");
  assert.equal(tenantsAfter.status, 200);
  assert.match(tenantsAfter.body, /p2-pages-tenant/);
});
