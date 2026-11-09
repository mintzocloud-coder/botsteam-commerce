import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { createVendor } from "../../../packages/commerce-core/src/mv.mjs";
import { createCreator } from "../../../packages/commerce-core/src/cx-creators.mjs";

// Real-HTTP tests for the Wave 0064 admin surface: PIM,
// Merchandising, SaaS billing, API keys, Partners and the App
// marketplace. Every hub renders for the owner, every POST route
// works end-to-end at least once per section, a missing session
// gets the generic 404, a missing CSRF token gets 403, and a member
// without the permission gets 403 (not 404) on every new POST
// route — including the multi-dot permissions saas.billing.manage
// and api.keys.manage. Test files run serially
// (--test-concurrency=1) because every file resets the same
// disposable database.

process.env.CSRF_SECRET = "test-csrf-secret-0064";

let ctx;
let storefront;
let port;
const HOST = "w64-admin.example.test";
let orgId;
let ownerToken;
let ownerMemberId;
let memberToken;
let memberMemberId;
let storeId;
let productId;
let product2Id;
let collectionId;
let tenantId;
let vendorId;
let creatorId;

const jar = {};
function request({ method = "GET", path, extraCookie, body, noCsrf = false, noCookie = false }) {
  const cookies = noCookie ? {} : { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => [k, v].join("=")).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (method === "POST" && cookies.owner_token && !noCsrf) {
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

const ownerCookie = () => ["owner_token", ownerToken].join("=");
const memberCookie = () => ["owner_token", memberToken].join("=");
const asAdminPath = (path, method = "GET", body = null, opts = {}) => request({ method, path, body, extraCookie: ownerCookie(), ...opts });
const asMemberPath = (path, method = "GET", body = null, opts = {}) => request({ method, path, body, extraCookie: memberCookie(), ...opts });

async function dbOne(sql, params = []) {
  return asOrg(ctx.app, orgId, async (c) => (await c.query(sql, params)).rows[0] ?? null);
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "w64-admin-org", "W64 Admin Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "w64-brand", "W64 Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "w64-store", "W64 Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [p1] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "w64-tee", "W64 Tee"],
    );
    productId = p1.id;
    const { rows: [p2] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "w64-tee-2", "W64 Tee Two"],
    );
    product2Id = p2.id;
    const { rows: [coll] } = await c.query(
      "INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, 'collection', $3, $4, 'published') RETURNING id",
      [orgId, store.id, "w64-coll", "W64 Collection"],
    );
    collectionId = coll.id;
    await c.query("INSERT INTO collection_products (collection_id, product_id, position) VALUES ($1, $2, 0), ($1, $3, 1)", [coll.id, productId, product2Id]);
    // This org is itself a tenant (starter) so SaaS flows have a tenant to bill.
    const { rows: [tenant] } = await c.query(
      "INSERT INTO p2_tenants (org_id, slug, plan, status) VALUES ($1, $2, 'starter', 'active') RETURNING id",
      [orgId, "w64-tenant"],
    );
    tenantId = tenant.id;
    await c.query(
      "INSERT INTO p2_tenant_limits (org_id, tenant_id, max_stores, max_products, max_orders_month, max_api_keys, max_api_calls_day) VALUES ($1, $2, 1, 100, 100, 5, 10000)",
      [orgId, tenant.id],
    );
    const { rows: [owner] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerMemberId = owner.id;
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, owner.id, sha256Hex(ownerToken)]);
    // A plain member with no permission grants, for the RBAC tests.
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id", [orgId, randomUUID()]);
    memberMemberId = member.id;
    memberToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(memberToken)]);
    const vendor = await createVendor(c, orgId, { storeId: store.id, name: "W64 Vendor", email: "vendor-w64@example.test", commissionBps: 1000 });
    vendorId = vendor.id;
    const creator = await createCreator(c, orgId, { displayName: "W64 Creator", channels: [] });
    creatorId = creator.id;
    await c.query(
      "INSERT INTO merchant_signups (org_id, email, business_name, slug, plan, status) VALUES ($1, $2, $3, $4, 'starter', 'pending')",
      [orgId, "signup-w64@example.test", "W64 Signup Co", "w64-signup"],
    );
    await c.query(
      "INSERT INTO merchant_signups (org_id, email, business_name, slug, plan, status, created_at) VALUES ($1, $2, $3, $4, 'starter', 'pending', now() - interval '2 days')",
      [orgId, "stale-w64@example.test", "W64 Stale Co", "w64-stale"],
    );
  });
});

test.after(async () => {
  if (ctx) {
    // Defensive cleanup for the same ALL_TABLES gap as the apps
    // test: no kind='app' row may survive into the next file's
    // setupTestDb, or its 0059 migration re-run fails.
    try {
      await asOrg(ctx.app, orgId, async (c) => {
        await c.query("DELETE FROM ai_integrations WHERE org_id = $1 AND kind = 'app'", [orgId]);
      });
    } catch {
      // The DB may already be torn down; teardown below still runs.
    }
  }
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

const W64_HUBS = ["/admin/pim", "/admin/merchandising", "/admin/saas", "/admin/api-keys", "/admin/partners", "/admin/apps"];

test("w64 admin: every hub page renders 200 for the owner, and the health page shows state total 752", { skip: !hasDb && skipReason }, async () => {
  for (const path of W64_HUBS) {
    const page = await asAdminPath(path);
    assert.equal(page.status, 200, `${path} should render`);
  }
  const pim = await asAdminPath("/admin/pim");
  assert.match(pim.body, /Taxonomy/);
  assert.match(pim.body, /Enrichment review queue/);
  assert.match(pim.body, /href="\/admin\/pim"/);
  assert.match(pim.body, /SaaS Billing/);
  const merch = await asAdminPath("/admin/merchandising");
  assert.match(merch.body, /Merchandising experiments/);
  const saas = await asAdminPath("/admin/saas");
  assert.match(saas.body, /w64-tenant/);
  assert.match(saas.body, /API keys/);
  const keys = await asAdminPath("/admin/api-keys");
  assert.match(keys.body, /shown once/);
  const partners = await asAdminPath("/admin/partners");
  assert.match(partners.body, /signup-w64@example\.test/);
  assert.match(partners.body, /Onboarding wizard/);
  const apps = await asAdminPath("/admin/apps");
  assert.match(apps.body, /payouts are a separate owner-approved step/);
  const health = await asAdminPath("/admin/ai/health");
  assert.match(health.body, /752/);
});

test("w64 pim: set -> attribute -> value -> draft -> approve -> apply, plus taxonomy, bulk edit and channel mapping", { skip: !hasDb && skipReason }, async () => {
  const node = await asAdminPath("/admin/pim/taxonomy", "POST", { store_id: storeId, kind: "category", name: "W64 Category", slug: "w64-category" });
  assert.equal(node.status, 303, "taxonomy create should redirect");
  const hubAfterNode = await asAdminPath("/admin/pim");
  assert.match(hubAfterNode.body, /W64 Category/);

  const set = await asAdminPath("/admin/pim/attribute-sets", "POST", { store_id: storeId, name: "W64 Set" });
  assert.equal(set.status, 303);
  const setRow = await dbOne("SELECT id FROM pim_attribute_sets WHERE org_id = $1 AND name = $2", [orgId, "W64 Set"]);
  assert.ok(setRow, "attribute set should exist");
  const activate = await asAdminPath(`/admin/pim/attribute-sets/${setRow.id}/transition`, "POST", { to: "active" });
  assert.equal(activate.status, 303);

  const attr = await asAdminPath("/admin/pim/attributes", "POST", { store_id: storeId, attribute_set_id: setRow.id, key: "material", label: "Material", value_type: "text" });
  assert.equal(attr.status, 303);
  const attrRow = await dbOne("SELECT id, value_type FROM pim_attributes WHERE org_id = $1 AND key = $2", [orgId, "material"]);
  assert.ok(attrRow, "attribute should exist");

  const value = await asAdminPath("/admin/pim/values", "POST", { store_id: storeId, product_id: productId, attribute_id: attrRow.id, value: "Cotton" });
  assert.equal(value.status, 303);
  assert.equal(value.location, `/admin/pim/product/${productId}`);
  const productPage = await asAdminPath(`/admin/pim/product/${productId}`);
  assert.equal(productPage.status, 200);
  assert.match(productPage.body, /Cotton/);
  assert.match(productPage.body, /material/);

  const draft = await asAdminPath("/admin/pim/enrichments", "POST", { store_id: storeId, product_id: productId, attribute_id: attrRow.id, drafted_value: "Organic Cotton", source: "manual" });
  assert.equal(draft.status, 303);
  const enrichRow = await dbOne("SELECT id FROM pim_enrichments WHERE org_id = $1 AND status = 'draft' ORDER BY created_at DESC LIMIT 1", [orgId]);
  assert.ok(enrichRow, "enrichment draft should exist");
  const approve = await asAdminPath(`/admin/pim/enrichments/${enrichRow.id}/approve`, "POST", {});
  assert.equal(approve.status, 303);
  const apply = await asAdminPath(`/admin/pim/enrichments/${enrichRow.id}/apply`, "POST", {});
  assert.equal(apply.status, 303);
  const appliedPage = await asAdminPath(`/admin/pim/product/${productId}`);
  assert.match(appliedPage.body, /Organic Cotton/);

  const bulkRows = JSON.stringify([{ productId, attributeId: attrRow.id, value: "Linen" }]);
  const bulk = await asAdminPath("/admin/pim/bulk-edits", "POST", { store_id: storeId, rows: bulkRows });
  assert.equal(bulk.status, 303);
  const bulkRow = await dbOne("SELECT id FROM pim_bulk_edits WHERE org_id = $1 AND status = 'draft' ORDER BY created_at DESC LIMIT 1", [orgId]);
  assert.ok(bulkRow, "bulk edit should exist");
  const bulkApply = await asAdminPath(`/admin/pim/bulk-edits/${bulkRow.id}/apply`, "POST", {});
  assert.equal(bulkApply.status, 303);
  const bulkPage = await asAdminPath(`/admin/pim/product/${productId}`);
  assert.match(bulkPage.body, /Linen/);

  const mapping = await asAdminPath("/admin/pim/channel-mappings", "POST", { store_id: storeId, channel: "acp", mappings: JSON.stringify({ material: "material" }) });
  assert.equal(mapping.status, 303);
  const pimHub = await asAdminPath("/admin/pim");
  assert.match(pimHub.body, /acp/);
});

test("w64 merch: rule -> activate -> evaluate, featured, position, experiment", { skip: !hasDb && skipReason }, async () => {
  const rule = await asAdminPath("/admin/merchandising/rules", "POST", {
    store_id: storeId, scope: "listing", action: "boost", product_id: productId, priority: "10",
  });
  assert.equal(rule.status, 303);
  const ruleRow = await dbOne("SELECT id FROM merch_rules WHERE org_id = $1 AND product_id = $2 ORDER BY created_at DESC LIMIT 1", [orgId, productId]);
  assert.ok(ruleRow, "rule should exist");
  const activate = await asAdminPath(`/admin/merchandising/rules/${ruleRow.id}/activate`, "POST", {});
  assert.equal(activate.status, 303);
  // The boosted product must come first when the listing is evaluated.
  const evaluated = await asAdminPath(`/admin/merchandising?store=${storeId}&evaluate=1&scope=listing&products=${product2Id},${productId}`);
  assert.equal(evaluated.status, 200);
  assert.match(evaluated.body, /Evaluation result/);
  const orderedMatch = evaluated.body.match(/Ordered: ([^<]+)/);
  assert.ok(orderedMatch, "the evaluation should render an ordered list");
  assert.equal(orderedMatch[1].trim(), "W64 Tee → W64 Tee Two", "the boosted product must come first");
  assert.match(evaluated.body, /boost/);

  const featured = await asAdminPath("/admin/merchandising/featured", "POST", { store_id: storeId, collection_id: collectionId, position: "0" });
  assert.equal(featured.status, 303);
  const hub = await asAdminPath("/admin/merchandising");
  assert.match(hub.body, /W64 Collection/);
  const position = await asAdminPath("/admin/merchandising/positions", "POST", { store_id: storeId, collection_id: collectionId, product_id: productId, position: "3" });
  assert.equal(position.status, 303);
  const posRow = await dbOne("SELECT position FROM collection_products WHERE collection_id = $1 AND product_id = $2", [collectionId, productId]);
  assert.equal(posRow.position, 3);

  const experiment = await asAdminPath("/admin/merchandising/experiments", "POST", {
    store_id: storeId, name: "W64 boost test", hypothesis: "Boosting wins", rule_set_a: ruleRow.id, rule_set_b: "", traffic_split_b: "50", metric: "conversion",
  });
  assert.equal(experiment.status, 303);
  const merchHub = await asAdminPath("/admin/merchandising");
  assert.match(merchHub.body, /W64 boost test/);
  assert.match(merchHub.body, /\/admin\/ai\/experiments/);
});

test("w64 saas: subscription + invoice + KYC approve, tenant plan change, rollup", { skip: !hasDb && skipReason }, async () => {
  const sub = await asAdminPath("/admin/saas/subscriptions", "POST", {
    tenant_id: tenantId, plan: "starter", trial_days: "14", price_minor: "9999", currency: "USD",
  });
  assert.equal(sub.status, 303);
  const subId = sub.location.split("/").pop();
  assert.match(sub.location, /\/admin\/saas\/subscriptions\//);
  const subPage = await asAdminPath(`/admin/saas/subscriptions/${subId}`);
  assert.equal(subPage.status, 200);
  assert.match(subPage.body, /trialing/);
  const activate = await asAdminPath(`/admin/saas/subscriptions/${subId}/activate`, "POST", {});
  assert.equal(activate.status, 303);
  const activePage = await asAdminPath(`/admin/saas/subscriptions/${subId}`);
  assert.match(activePage.body, /active/);

  const inv = await asAdminPath("/admin/saas/invoices", "POST", {
    tenant_id: tenantId, subscription_id: subId, amount_minor: "9999", currency: "USD",
  });
  assert.equal(inv.status, 303);
  const invId = inv.location.split("/").pop();
  const issue = await asAdminPath(`/admin/saas/invoices/${invId}/issue`, "POST", {});
  assert.equal(issue.status, 303);
  // Record-paid without the confirmation checkbox must refuse (200 + error), never pay silently.
  const unconfirmed = await asAdminPath(`/admin/saas/invoices/${invId}/record-paid`, "POST", { provider_ref: "test_invoice_paid" });
  assert.equal(unconfirmed.status, 200);
  assert.match(unconfirmed.body, /confirmation checkbox/);
  const paid = await asAdminPath(`/admin/saas/invoices/${invId}/record-paid`, "POST", { confirm_paid: "yes", provider_ref: "test_invoice_paid" });
  assert.equal(paid.status, 303);
  const invPage = await asAdminPath(`/admin/saas/invoices/${invId}`);
  assert.match(invPage.body, /paid/);

  const kyc = await asAdminPath("/admin/saas/kyc", "POST", {
    business_name: "W64 Traders", country: "US", tax_id_ref: "vault://w64/tax-id",
  });
  assert.equal(kyc.status, 303);
  const kycId = kyc.location.split("/").pop();
  const approve = await asAdminPath(`/admin/saas/kyc/${kycId}/approve`, "POST", { review_note: "Documents look good" });
  assert.equal(approve.status, 303);
  const kycPage = await asAdminPath(`/admin/saas/kyc/${kycId}`);
  assert.match(kycPage.body, /approved/);
  assert.match(kycPage.body, /Documents look good/);

  const plan = await asAdminPath(`/admin/saas/tenants/${tenantId}/plan`, "POST", { plan: "growth" });
  assert.equal(plan.status, 303);
  const saasHub = await asAdminPath("/admin/saas");
  assert.match(saasHub.body, /growth/);
  assert.match(saasHub.body, /20/); // growth plan: 20 API keys

  const rollup = await asAdminPath("/admin/saas/usage/rollup", "POST", {});
  assert.equal(rollup.status, 303);
  const usageRow = await dbOne("SELECT * FROM saas_usage_daily WHERE org_id = $1 AND tenant_id = $2 ORDER BY usage_date DESC LIMIT 1", [orgId, tenantId]);
  assert.ok(usageRow, "rollup should write a usage row");
});

test("w64 api keys: issue shows the raw key once, the detail page never does, revoke works", { skip: !hasDb && skipReason }, async () => {
  const issued = await asAdminPath("/admin/api-keys", "POST", { name: "W64 Test Key", scopes: "products.read, orders.read", max_requests_per_minute: "60" });
  assert.equal(issued.status, 200, "issue renders the one-time success page, not a redirect");
  assert.match(issued.body, /never be shown again/);
  const rawMatch = issued.body.match(/sk_[0-9a-f]{32}/);
  assert.ok(rawMatch, "the raw key should be shown once on the success page");
  const rawKey = rawMatch[0];
  const keyRow = await dbOne("SELECT id, key_prefix FROM api_keys WHERE org_id = $1 AND name = $2", [orgId, "W64 Test Key"]);
  assert.ok(keyRow, "key should exist");
  assert.equal(keyRow.key_prefix, rawKey.slice(0, 8));

  const detail = await asAdminPath(`/admin/api-keys/${keyRow.id}`);
  assert.equal(detail.status, 200);
  assert.doesNotMatch(detail.body, new RegExp(rawKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the detail page must never show the raw key again");
  assert.match(detail.body, new RegExp(keyRow.key_prefix));
  assert.match(detail.body, /cannot be shown again/);

  const revoke = await asAdminPath(`/admin/api-keys/${keyRow.id}/revoke`, "POST", {});
  assert.equal(revoke.status, 303);
  const revoked = await asAdminPath(`/admin/api-keys/${keyRow.id}`);
  assert.match(revoked.body, /revoked/);
});

test("w64 partners: token shown once, expire-stale works, dashboards render", { skip: !hasDb && skipReason }, async () => {
  const issued = await asAdminPath("/admin/partners/tokens", "POST", { partner_kind: "vendor", vendor_id: vendorId });
  assert.equal(issued.status, 200, "issue renders the one-time success page, not a redirect");
  assert.match(issued.body, /never be shown again/);
  const tokenMatch = issued.body.match(/<code>([0-9a-f]{32})<\/code>/);
  assert.ok(tokenMatch, "the raw partner token should be shown once on the success page");
  const sessionRow = await dbOne("SELECT id FROM partner_sessions WHERE org_id = $1 AND vendor_id = $2 AND status = 'active' ORDER BY created_at DESC LIMIT 1", [orgId, vendorId]);
  assert.ok(sessionRow, "partner session should exist");
  const partners = await asAdminPath("/admin/partners");
  assert.match(partners.body, /W64 Vendor/);
  assert.match(partners.body, /active/);

  const vendorPage = await asAdminPath(`/admin/partners/vendors/${vendorId}`);
  assert.equal(vendorPage.status, 200);
  assert.match(vendorPage.body, /W64 Vendor/);
  const creatorPage = await asAdminPath(`/admin/partners/creators/${creatorId}`);
  assert.equal(creatorPage.status, 200);
  assert.match(creatorPage.body, /W64 Creator/);

  const expire = await asAdminPath("/admin/partners/signups/expire-stale", "POST", {});
  assert.equal(expire.status, 303);
  const stale = await dbOne("SELECT status FROM merchant_signups WHERE email = $1", ["stale-w64@example.test"]);
  assert.equal(stale.status, "expired");
  const fresh = await dbOne("SELECT status FROM merchant_signups WHERE email = $1", ["signup-w64@example.test"]);
  assert.equal(fresh.status, "pending", "a fresh signup must not be expired");

  const revoke = await asAdminPath(`/admin/partners/sessions/${sessionRow.id}/revoke`, "POST", {});
  assert.equal(revoke.status, 303);
  const revoked = await dbOne("SELECT status FROM partner_sessions WHERE id = $1", [sessionRow.id]);
  assert.equal(revoked.status, "revoked");
});

test("w64 apps: listing -> publish -> install -> archive, no payout flow", { skip: !hasDb && skipReason }, async () => {
  const created = await asAdminPath("/admin/apps", "POST", { integration_name: "w64-inventory-app", version: "1.0.0", description: "W64 inventory helper", price_minor: "0", currency: "USD" });
  assert.equal(created.status, 303);
  const listing = await dbOne("SELECT id FROM app_listings WHERE org_id = $1 AND integration_name = $2", [orgId, "w64-inventory-app"]);
  assert.ok(listing, "listing should exist");
  const publish = await asAdminPath(`/admin/apps/${listing.id}/publish`, "POST", {});
  assert.equal(publish.status, 303);
  const install = await asAdminPath(`/admin/apps/${listing.id}/install`, "POST", {});
  assert.equal(install.status, 303);
  const integration = await dbOne("SELECT kind, status FROM ai_integrations WHERE org_id = $1 AND name = $2", [orgId, "w64-inventory-app"]);
  assert.ok(integration, "install should register the integration");
  assert.equal(integration.kind, "app");
  const apps = await asAdminPath("/admin/apps");
  assert.match(apps.body, /w64-inventory-app/);
  assert.match(apps.body, /payouts are a separate owner-approved step/);
  const archive = await asAdminPath(`/admin/apps/${listing.id}/archive`, "POST", {});
  assert.equal(archive.status, 303);
  const archived = await dbOne("SELECT status FROM app_listings WHERE id = $1", [listing.id]);
  assert.equal(archived.status, "archived");
  // Cleanup: ai_integrations is NOT in db-setup's ALL_TABLES, so a
  // kind='app' row would survive setupTestDb and break the NEXT
  // file's migration re-run (0059 re-adds the kind CHECK without
  // 'app'). Remove it now that the install is proven.
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("DELETE FROM ai_integrations WHERE org_id = $1 AND kind = 'app'", [orgId]);
  });
});

test("w64 admin: a POST without the CSRF token gets 403, and no session gets 404 on every new page", { skip: !hasDb && skipReason }, async () => {
  const noCsrf = await asAdminPath("/admin/pim/taxonomy", "POST", { store_id: storeId, kind: "category", name: "No Csrf", slug: "no-csrf" }, { noCsrf: true });
  assert.equal(noCsrf.status, 403, "a POST without a CSRF token must be refused");
  for (const path of W64_HUBS) {
    const page = await request({ method: "GET", path, noCookie: true });
    assert.equal(page.status, 404, `${path} without a session should 404`);
  }
  const noSessionProduct = await request({ method: "GET", path: `/admin/pim/product/${productId}`, noCookie: true });
  assert.equal(noSessionProduct.status, 404);
});

test("w64 admin: a member without the permission gets 403 (not 404) on every new POST route", { skip: !hasDb && skipReason }, async () => {
  // Real ids where the earlier tests created them; the permission
  // check runs before any engine call, so any matched route 403s.
  const setRow = await dbOne("SELECT id FROM pim_attribute_sets WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]);
  const attrRow = await dbOne("SELECT id FROM pim_attributes WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]);
  const enrichRow = await dbOne("SELECT id FROM pim_enrichments WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]);
  const bulkRow = await dbOne("SELECT id FROM pim_bulk_edits WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]);
  const ruleRow = await dbOne("SELECT id FROM merch_rules WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]);
  const subRow = await dbOne("SELECT id FROM saas_subscriptions WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]);
  const invRow = await dbOne("SELECT id FROM saas_invoices WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]);
  const kycRow = await dbOne("SELECT id FROM saas_kyc_cases WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]);
  const keyRow = await dbOne("SELECT id FROM api_keys WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]);
  const sessionRow = await dbOne("SELECT id FROM partner_sessions WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]);
  const listingRow = await dbOne("SELECT id FROM app_listings WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]);
  const paths = [
    "/admin/pim/taxonomy",
    "/admin/pim/attribute-sets",
    `/admin/pim/attribute-sets/${setRow.id}/transition`,
    "/admin/pim/attributes",
    "/admin/pim/values",
    "/admin/pim/enrichments",
    `/admin/pim/enrichments/${enrichRow.id}/approve`,
    "/admin/pim/bulk-edits",
    `/admin/pim/bulk-edits/${bulkRow.id}/apply`,
    "/admin/pim/channel-mappings",
    "/admin/merchandising/rules",
    `/admin/merchandising/rules/${ruleRow.id}/activate`,
    "/admin/merchandising/featured",
    "/admin/merchandising/featured/unset",
    "/admin/merchandising/positions",
    "/admin/merchandising/experiments",
    "/admin/saas/subscriptions",
    `/admin/saas/subscriptions/${subRow.id}/activate`,
    "/admin/saas/invoices",
    `/admin/saas/invoices/${invRow.id}/issue`,
    `/admin/saas/invoices/${invRow.id}/record-paid`,
    "/admin/saas/kyc",
    `/admin/saas/kyc/${kycRow.id}/approve`,
    `/admin/saas/tenants/${tenantId}/plan`,
    `/admin/saas/tenants/${tenantId}/suspend`,
    "/admin/saas/usage/rollup",
    "/admin/saas/trials/expire",
    "/admin/api-keys",
    `/admin/api-keys/${keyRow.id}/revoke`,
    "/admin/partners/signups/expire-stale",
    "/admin/partners/tokens",
    `/admin/partners/sessions/${sessionRow.id}/revoke`,
    "/admin/apps",
    `/admin/apps/${listingRow.id}/publish`,
    `/admin/apps/${listingRow.id}/install`,
  ];
  assert.ok(attrRow, "fixture attribute should exist for the member test");
  for (const path of paths) {
    const res = await asMemberPath(path, "POST", {});
    assert.equal(res.status, 403, `${path} should be 403 for an unprivileged member, not 404`);
  }
  // The plain member also cannot see the pages (view gate).
  for (const path of W64_HUBS) {
    const page = await asMemberPath(path);
    assert.equal(page.status, 403, `${path} should be 403 for an unprivileged member`);
  }
});
