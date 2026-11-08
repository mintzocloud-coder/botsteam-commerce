import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { priceCheckout } from "../../../packages/commerce-core/src/pricing.mjs";
import { setPolicy, walkMachine } from "../../../packages/commerce-core/src/ai-manager.mjs";
import { createStoreBudget, activateStoreBudget } from "../../../packages/commerce-core/src/multi-store-part3.mjs";
import { recordAdClick } from "../../../packages/commerce-core/src/ads-hub.mjs";

// Real-HTTP tests for the Ads Hub admin surface (Wave 0059): hub,
// providers, feeds, tracking, campaigns, performance, attribution,
// optimizations and monitoring — the full loop through the owner's
// browser session.

process.env.CSRF_SECRET="ads-hub-test-secret-do-not-use-in-production"

let ctx;
let storefront;
let port;
const HOST = "ads-hub.example.test";
let orgId;
let ownerToken;
let storeId;
let variantId;
let orderId;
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

// Same owner cookie, but no CSRF token at all — the write must fail
// closed with 403.
function requestWithoutCsrf({ method = "POST", path, body }) {
  const headers = { host: HOST, cookie: "owner_token=" + ownerToken };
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
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const asAdminPath = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${ownerToken}` });
const tokenHash = (value) => createHash("sha256").update(value).digest("hex");
const today = () => new Date().toISOString().slice(0, 10);

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "ads-hub-pages-org", "Ads Hub Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'ads-hub-pages-brand', 'Ads Hub Pages Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "ads-hub-pages-store", "Ads Hub Pages Store"],
    );
    storeId = store.id;
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, "Ads Hub Pages Supplier"]);
    for (const [key, price, cost] of [["good", 1999, 1000], ["bad", 0, 400]]) {
      const { rows: [product] } = await c.query(
        "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
        [store.id, brand.id, `ads-hub-pages-${key}`, `Ads Hub Pages ${key}`],
      );
      const { rows: [variant] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
        [product.id, `ADS-HUB-PAGES-${key.toUpperCase()}`, price],
      );
      if (key === "good") variantId = variant.id;
      const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, `ADS-HUB-PAGES-${key.toUpperCase()}`, `Ads Hub Pages Supply ${key}`]);
      await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, $3, 'USD', true)", [variant.id, sp.id, cost]);
      if (key === "good") {
        await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 10, 0)", [orgId, variant.id, supplier.id]);
      }
    }
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, store.id]);
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerToken = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(ownerToken)],
    );
    // Policy cap + active ads budget so the hub campaign passes the
    // same gates as the engine tests. createStoreBudget returns the
    // full row, not a bare id.
    await setPolicy(c, orgId, { dailyAdBudgetMinor: 100000 });
    const budget = await createStoreBudget(c, orgId, store.id, { channel: "ads", capMinor: 100000, period: "monthly" });
    await activateStoreBudget(c, orgId, budget.id);
    // One real paid order, for the attribution step.
    const session = tokenHash(`ads-hub-pages-order-${randomUUID()}`);
    const { rows: [cart] } = await c.query("INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id", [store.id, session]);
    const { rows: [quote] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, 'USD', now() + interval '1 hour') RETURNING id", [variantId, 1999]);
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'USD')", [cart.id, variantId]);
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
    await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')", [checkout.id, variantId, quote.id]);
    const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, total_minor) VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8) RETURNING id, total_minor",
      [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id, 1999],
    );
    await walkMachine(c, "merchant_orders", "merchant_orders", order.id, "paid");
    await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')", [order.id, variantId, quote.id]);
    orderId = order.id;
    // The stored total is authoritative, not the INSERT ... RETURNING
    // value: migration 0019's sync_order_total trigger recomputes it
    // as lines + freight + tax - discount once the line is inserted.
    const { rows: [stored] } = await c.query("SELECT total_minor FROM merchant_orders WHERE id = $1", [order.id]);
    orderTotalMinor = stored.total_minor;
  });
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("ads hub pages: hub, connect, discover, feed, tracking, campaign, import, attribution, optimization, monitoring", { skip: !hasDb && skipReason }, async () => {
  // Hub.
  const hub = await asAdminPath("/admin/ads/hub");
  assert.equal(hub.status, 200, "the Ads Hub renders");
  assert.match(hub.body, /Ads Hub/);
  for (const label of ["Providers", "Feeds", "Tracking", "Campaigns", "Performance", "Attribution", "Optimizations", "Monitoring"]) {
    assert.match(hub.body, new RegExp(label), `the hub links ${label}`);
  }

  // Providers: registry + connect test.
  const providersPage = await asAdminPath("/admin/ads/hub/providers");
  assert.equal(providersPage.status, 200, "the providers page renders");
  assert.match(providersPage.body, /Test \(sandbox\)/, "the test sandbox provider is listed");
  assert.match(providersPage.body, /full_api/, "only test is full_api");
  assert.match(providersPage.body, /registry_only/, "the registry-only providers are labelled");
  const connected = await asAdminPath("/admin/ads/hub/providers", "POST", { store_id: storeId, provider: "test", auth_ref: "vault://ads/test" });
  assert.equal(connected.status, 303, "connecting test redirects");
  assert.match(connected.location, /\/admin\/ads\/hub\/providers\/[0-9a-f-]{36}$/, "connect redirects to the provider detail");
  const configId = connected.location.split("/").pop();
  const afterConnect = await asAdminPath("/admin/ads/hub/providers");
  assert.match(afterConnect.body, /disconnected/, "the config starts disconnected until discovery");
  const discovered = await asAdminPath(`/admin/ads/hub/providers/${configId}/discover-permissions`, "POST", {});
  assert.equal(discovered.status, 303, "discovering permissions redirects");
  const detail = await asAdminPath(`/admin/ads/hub/providers/${configId}`);
  assert.equal(detail.status, 200, "the provider detail renders");
  assert.match(detail.body, /connected/, "test is connected after discovery");
  assert.match(detail.body, /test:read/, "the granted scope is shown");
  assert.match(detail.body, /test:write/, "both test scopes are granted");

  // Feeds: generate, then the detail names the invalid row.
  const generated = await asAdminPath("/admin/ads/hub/feeds", "POST", { store_id: storeId, provider: "test" });
  assert.equal(generated.status, 303, "generating a feed redirects");
  assert.match(generated.location, /\/admin\/ads\/hub\/feeds\/[0-9a-f-]{36}$/, "generate redirects to the feed detail");
  const feedDetail = await asAdminPath(generated.location);
  assert.equal(feedDetail.status, 200, "the feed detail renders");
  assert.match(feedDetail.body, /Ads Hub Pages bad/, "the zero-price row is named, never silently dropped");
  assert.match(feedDetail.body, /no usable price/, "the invalid reason is shown");
  const feedsPage = await asAdminPath("/admin/ads/hub/feeds");
  assert.match(feedsPage.body, /generic_csv/, "the test feed uses the generic CSV format");

  // Tracking: configure + verify.
  const configured = await asAdminPath("/admin/ads/hub/tracking", "POST", { store_id: storeId, provider: "test", tracking_type: "pixel", identifier: "PIX-1" });
  assert.equal(configured.status, 303, "configuring tracking redirects");
  const trackingId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM ads_hub_tracking WHERE org_id = $1 AND provider = 'test'", [orgId]);
    return row.id;
  });
  const verified = await asAdminPath(`/admin/ads/hub/tracking/${trackingId}/verify`, "POST", {});
  assert.equal(verified.status, 303, "verifying tracking redirects");
  const trackingPage = await asAdminPath("/admin/ads/hub/tracking");
  assert.match(trackingPage.body, /active/, "the tracking config is active after verification");
  assert.match(trackingPage.body, /pixel/, "the tracking type is shown");

  // Campaigns: hub create flow through the budget gate.
  const created = await asAdminPath("/admin/ads/hub/campaigns", "POST", { store_id: storeId, provider: "test", name: "Hub Test Campaign", daily_budget_minor: "5000", currency: "USD" });
  assert.equal(created.status, 303, "creating a hub campaign redirects");
  const campaignsPage = await asAdminPath("/admin/ads/hub/campaigns");
  assert.equal(campaignsPage.status, 200, "the campaigns page renders");
  assert.match(campaignsPage.body, /Hub Test Campaign/, "the hub campaign is listed");
  assert.match(campaignsPage.body, /active/, "the test campaign is active");
  const campaignId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM ad_campaigns WHERE org_id = $1 AND name = 'Hub Test Campaign'", [orgId]);
    return row.id;
  });

  // Performance: import one day at ROAS 0.20, then the report shows it.
  const imported = await asAdminPath("/admin/ads/hub/performance", "POST", {
    store_id: storeId, provider: "test", campaign_name: "Hub Test Campaign", metric_date: today(),
    spend_minor: "5000", impressions: "1000", clicks: "50", conversions: "2", revenue_minor: "1000",
  });
  assert.equal(imported.status, 303, "importing performance redirects");
  const performancePage = await asAdminPath("/admin/ads/hub/performance");
  assert.equal(performancePage.status, 200, "the performance page renders");
  assert.match(performancePage.body, /Hub Test Campaign/, "the report names the campaign");
  assert.match(performancePage.body, /5000/, "the imported spend is shown");
  assert.match(performancePage.body, /0\.20/, "ROAS 1000/5000 is 0.20");

  // Attribution: record a click via the engine, then attribute the order.
  const clickSession = tokenHash("ads-hub-pages-click");
  await asOrg(ctx.app, orgId, (c) => recordAdClick(c, orgId, { sessionTokenHash: clickSession, provider: "test", campaignId }));
  const attributed = await asAdminPath("/admin/ads/hub/attribution", "POST", { order_id: orderId, session_token_hash: clickSession, model: "first_touch" });
  assert.equal(attributed.status, 303, "attributing the order redirects");
  const attributionPage = await asAdminPath("/admin/ads/hub/attribution");
  assert.equal(attributionPage.status, 200, "the attribution page renders");
  assert.match(attributionPage.body, /first_touch/, "the attribution model is shown");
  assert.match(attributionPage.body, new RegExp(String(orderTotalMinor)), "the attributed revenue is the real order total");
  assert.match(attributionPage.body, new RegExp(clickSession.slice(0, 12)), "the recorded click is listed");

  // Optimizations: ROAS 0.20 recommends a pause; approve it. The page
  // copy says applying is a manual platform change, never an API write.
  const recommended = await asAdminPath("/admin/ads/hub/optimizations", "POST", { store_id: storeId });
  assert.equal(recommended.status, 303, "generating recommendations redirects");
  const optimizationsPage = await asAdminPath("/admin/ads/hub/optimizations");
  assert.match(optimizationsPage.body, /pause/, "the losing campaign gets a pause recommendation");
  assert.match(optimizationsPage.body, /by hand on the platform/, "applying is manual, never an API write");
  const optimizationId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM ads_hub_optimizations WHERE org_id = $1 AND status = 'proposed'", [orgId]);
    return row.id;
  });
  const approved = await asAdminPath(`/admin/ads/hub/optimizations/${optimizationId}/approve`, "POST", {});
  assert.equal(approved.status, 303, "approving the recommendation redirects");
  const afterApprove = await asAdminPath("/admin/ads/hub/optimizations");
  assert.match(afterApprove.body, /approved/, "the recommendation is approved");

  // Monitoring: ROAS 0.20 opens a low_roas alert; acknowledge it.
  const monitored = await asAdminPath("/admin/ads/hub/monitoring", "POST", { store_id: storeId });
  assert.equal(monitored.status, 303, "running monitoring redirects");
  const monitoringPage = await asAdminPath("/admin/ads/hub/monitoring");
  assert.match(monitoringPage.body, /low_roas/, "the low-ROAS alert is listed");
  const alertId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM ads_hub_alerts WHERE org_id = $1 AND kind = 'low_roas' AND status = 'open'", [orgId]);
    return row.id;
  });
  const acknowledged = await asAdminPath(`/admin/ads/hub/alerts/${alertId}/acknowledge`, "POST", {});
  assert.equal(acknowledged.status, 303, "acknowledging the alert redirects");
  const afterAck = await asAdminPath("/admin/ads/hub/monitoring");
  assert.match(afterAck.body, /acknowledged/, "the alert is acknowledged");
});

test("ads hub pages: a POST without a CSRF token fails closed with 403", { skip: !hasDb && skipReason }, async () => {
  const res = await requestWithoutCsrf({ path: "/admin/ads/hub/providers", body: { store_id: storeId, provider: "test", auth_ref: "vault://ads/test" } });
  assert.equal(res.status, 403, "a write with the owner session but no CSRF token is forbidden");
});

test("ads hub pages: no owner session gets the generic 404", { skip: !hasDb && skipReason }, async () => {
  for (const path of ["/admin/ads/hub", "/admin/ads/hub/providers", "/admin/ads/hub/feeds", "/admin/ads/hub/campaigns"]) {
    const page = await request({ method: "GET", path });
    assert.equal(page.status, 404, `${path} without a session should 404`);
  }
  const posted = await request({ method: "POST", path: "/admin/ads/hub/providers", body: { store_id: storeId, provider: "test", auth_ref: "vault://ads/test" } });
  assert.equal(posted.status, 404, "a POST without a session should 404, not leak the route");
});
