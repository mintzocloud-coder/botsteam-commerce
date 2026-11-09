import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { priceCheckout } from "../../../packages/commerce-core/src/pricing.mjs";
import { walkMachine } from "../../../packages/commerce-core/src/ai-manager.mjs";
import { registerSupplier } from "../../../packages/commerce-core/src/supplier-capabilities.mjs";

// Real-HTTP tests for the Enterprise P1 growth admin surface: radar,
// demand, negotiation, creatives, CLV, cross-store — the full loop
// through the owner's browser session.

process.env.CSRF_SECRET="b2b-test-secret-do-not-use-in-production"

let ctx;
let storefront;
let port;
const HOST = "p1.example.test";
let orgId;
let ownerToken;
let storeAId;
let storeBId;
let productAId;
let variantAId;
let productBId;
let variantBId;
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
const tokenHash = (value) => createHash("sha256").update(value).digest("hex");
const noonDaysAgo = (n) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  d.setUTCHours(12, 0, 0, 0);
  return d;
};

async function seedPaidOrder(c, storeId, variantId, { customerId, quantity = 1, price, at }) {
  const { rows: [cart] } = await c.query("INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id", [storeId, tokenHash(`p1-pages-${randomUUID()}`)]);
  const { rows: [quote] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, 'USD', now() + interval '1 hour') RETURNING id", [variantId, price]);
  await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 'USD')", [cart.id, variantId, quantity, price]);
  const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
  await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [checkout.id, variantId, quote.id, quantity, price]);
  const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
  const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
  const { rows: [order] } = await c.query(
    "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, customer_id, total_minor, created_at) VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8, $9, $10) RETURNING id",
    [storeId, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id, customerId, price * quantity, at.toISOString()],
  );
  await walkMachine(c, "merchant_orders", "merchant_orders", order.id, "paid");
  await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [order.id, variantId, quote.id, quantity, price]);
  return order.id;
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "p1-pages-org", "P1 Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'p1-pages-brand', 'P1 Pages Brand') RETURNING id", [orgId]);
    for (const [key, price] of [["a", 1999], ["b", 2999]]) {
      const { rows: [store] } = await c.query(
        "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
        [orgId, brand.id, `p1-pages-store-${key}`, `P1 Pages Store ${key.toUpperCase()}`],
      );
      if (key === "a") storeAId = store.id;
      else storeBId = store.id;
      const { rows: [product] } = await c.query(
        "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
        [store.id, brand.id, `p1-pages-${key}`, `P1 Pages ${key.toUpperCase()}`],
      );
      const { rows: [variant] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
        [product.id, `P1-PAGES-${key.toUpperCase()}`, price],
      );
      if (key === "a") { productAId = product.id; variantAId = variant.id; }
      else { productBId = product.id; variantBId = variant.id; }
      await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, store.id]);
      await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, store.id]);
      if (key === "a") {
        const supplier = await registerSupplier(c, orgId, { name: "P1 Pages Supplier", adapter: "test" });
        supplierId = supplier.id;
        const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'P1-PAGES-A-SUP', 'P1 Pages Supply') RETURNING id", [supplier.id]);
        await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, 1000, 'USD', 5, true)", [variant.id, sp.id]);
        await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 10, 0)", [orgId, variant.id, supplier.id]);
      } else {
        const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'P1-PAGES-B-SUP', 'P1 Pages Supply B') RETURNING id", [supplierId]);
        await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, 1000, 'USD', 5, true)", [variant.id, sp.id]);
      }
    }
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerToken = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(ownerToken)],
    );
    // Demand history: one sale a day for 28 days in store A, plus
    // one recent order in store B (so both stores score), plus one
    // order 100 days ago (the churn signal).
    const { rows: [buyer] } = await c.query("INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `p1-pages-buyer-${randomUUID()}@example.test`, "P1 Buyer"]);
    const { rows: [oldBuyer] } = await c.query("INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `p1-pages-old-${randomUUID()}@example.test`, "P1 Old Buyer"]);
    for (let i = 1; i <= 28; i++) {
      await seedPaidOrder(c, storeAId, variantAId, { customerId: buyer.id, quantity: 1, price: 1999, at: noonDaysAgo(i) });
    }
    await seedPaidOrder(c, storeBId, variantBId, { customerId: buyer.id, quantity: 1, price: 2999, at: new Date("2026-11-03T12:00:00Z") });
    await seedPaidOrder(c, storeAId, variantAId, { customerId: oldBuyer.id, quantity: 1, price: 1999, at: noonDaysAgo(100) });
  });
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("p1 pages: radar, demand, negotiation, creatives, clv and cross-store through the admin", { skip: !hasDb && skipReason }, async () => {
  // Hub.
  const hub = await asAdminPath("/admin/p1");
  assert.equal(hub.status, 200, "the P1 hub renders");
  assert.match(hub.body, /P1 Growth/);
  for (const label of ["Competitor Radar", "Demand Engine", "Supplier Negotiation", "Creative Lab", "Customer Lifetime Value", "Cross-Store Optimization"]) {
    assert.match(hub.body, new RegExp(label), `the hub links ${label}`);
  }

  // Radar: add a competitor, record a baseline, then a 6% move.
  const created = await asAdminPath("/admin/p1/competitors", "POST", { store_id: storeAId, name: "Rival", source: "manual", url: "https://rival.example.test" });
  assert.equal(created.status, 303, "adding a competitor redirects");
  const compPage = await asAdminPath(`/admin/p1/competitors?store=${storeAId}`);
  assert.equal(compPage.status, 200, "the competitors page renders");
  assert.match(compPage.body, /Rival/, "the competitor is listed");
  const competitorId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM p1_competitors WHERE org_id = $1 AND name = 'Rival'", [orgId]);
    return row.id;
  });
  const baseline = await asAdminPath("/admin/p1/competitors/prices", "POST", { store_id: storeAId, competitor_id: competitorId, product_id: productAId, price_minor: "1999", currency: "USD", source: "manual" });
  assert.equal(baseline.status, 303, "the baseline observation redirects");
  const moved = await asAdminPath("/admin/p1/competitors/prices", "POST", { store_id: storeAId, competitor_id: competitorId, product_id: productAId, price_minor: "2119", currency: "USD", source: "manual" });
  assert.equal(moved.status, 303, "the 6% move redirects");
  const eventsPage = await asAdminPath(`/admin/p1/competitors?store=${storeAId}`);
  assert.match(eventsPage.body, /600 bps/, "the price event shows the +600 bps move");
  const eventId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM p1_price_events WHERE org_id = $1 AND status = 'open'", [orgId]);
    return row.id;
  });
  const acked = await asAdminPath(`/admin/p1/competitors/events/${eventId}/acknowledge`, "POST", {});
  assert.equal(acked.status, 303, "acknowledging the event redirects");
  const afterAck = await asAdminPath(`/admin/p1/competitors?store=${storeAId}`);
  assert.match(afterAck.body, /acknowledged/, "the event is acknowledged");

  // Demand: forecast + stockout check + acknowledge the warning.
  const forecast = await asAdminPath("/admin/p1/demand/forecasts", "POST", { store_id: storeAId, variant_id: variantAId, horizon_days: "30" });
  assert.equal(forecast.status, 303, "generating a forecast redirects");
  const checked = await asAdminPath("/admin/p1/demand/stockouts", "POST", { store_id: storeAId });
  assert.equal(checked.status, 303, "checking stockouts redirects");
  const demandPage = await asAdminPath(`/admin/p1/demand?store=${storeAId}`);
  assert.equal(demandPage.status, 200, "the demand page renders");
  assert.match(demandPage.body, /moving_average/, "the forecast method is shown");
  assert.match(demandPage.body, /10\.0/, "the warning names 10 days of cover");
  const warningId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM p1_stockout_warnings WHERE org_id = $1 AND status = 'open'", [orgId]);
    return row.id;
  });
  const warned = await asAdminPath(`/admin/p1/demand/warnings/${warningId}/acknowledge`, "POST", {});
  assert.equal(warned.status, 303, "acknowledging the warning redirects");

  // Negotiation: start, propose, accept.
  const started = await asAdminPath("/admin/p1/negotiations", "POST", { supplier_id: supplierId, channel: "manual" });
  assert.equal(started.status, 303, "starting a negotiation redirects");
  const negotiationId = started.location.split("/").pop();
  const proposed = await asAdminPath(`/admin/p1/negotiations/${negotiationId}/propose`, "POST", { message: "We will take 100 units at 1200.", target_price_minor: "1200", volume: "100" });
  assert.equal(proposed.status, 303, "proposing terms redirects");
  const detail = await asAdminPath(`/admin/p1/negotiations/${negotiationId}`);
  assert.match(detail.body, /proposed/, "the negotiation is proposed");
  assert.match(detail.body, /1200/, "the proposed terms are shown");
  const accepted = await asAdminPath(`/admin/p1/negotiations/${negotiationId}/accept`, "POST", {});
  assert.equal(accepted.status, 303, "accepting redirects");
  const afterAccept = await asAdminPath(`/admin/p1/negotiations/${negotiationId}`);
  assert.match(afterAccept.body, /accepted/, "the negotiation is accepted");

  // Creatives: create, variants, results, winner, approve, budget gate, activate.
  const creativeCreated = await asAdminPath("/admin/p1/creatives", "POST", { store_id: storeAId, name: "Summer sale", kind: "ad" });
  assert.equal(creativeCreated.status, 303, "creating a creative redirects");
  const creativeId = creativeCreated.location.split("/").pop();
  const variantA = await asAdminPath(`/admin/p1/creatives/${creativeId}/variants`, "POST", { name: "A — photo", headline: "Summer sale" });
  assert.equal(variantA.status, 303, "adding variant A redirects");
  const variantB = await asAdminPath(`/admin/p1/creatives/${creativeId}/variants`, "POST", { name: "B — video", headline: "Watch: summer sale" });
  assert.equal(variantB.status, 303, "adding variant B redirects");
  const variantIds = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT id, name FROM p1_creative_variants WHERE creative_id = $1 ORDER BY created_at", [creativeId]);
    return Object.fromEntries(rows.map((r) => [r.name, r.id]));
  });
  const resultA = await asAdminPath(`/admin/p1/creatives/${creativeId}/results`, "POST", { variant_id: variantIds["A — photo"], impressions: "120", clicks: "12", conversions: "6", spend_minor: "1200", period_start: "2026-11-01", period_end: "2026-11-07" });
  assert.equal(resultA.status, 303, "recording A's results redirects");
  const resultB = await asAdminPath(`/admin/p1/creatives/${creativeId}/results`, "POST", { variant_id: variantIds["B — video"], impressions: "150", clicks: "18", conversions: "12", spend_minor: "1500", period_start: "2026-11-01", period_end: "2026-11-07" });
  assert.equal(resultB.status, 303, "recording B's results redirects");
  const creativePage = await asAdminPath(`/admin/p1/creatives/${creativeId}`);
  assert.match(creativePage.body, /B — video/, "B is the winner");
  assert.match(creativePage.body, /highest conversion rate/, "the winner reason is shown");
  const approved = await asAdminPath(`/admin/p1/creatives/${creativeId}/approve`, "POST", {});
  assert.equal(approved.status, 303, "approving redirects");
  const blocked = await asAdminPath(`/admin/p1/creatives/${creativeId}/activate`, "POST", {});
  assert.equal(blocked.status, 200, "activation without a budget returns the page with the error");
  assert.match(blocked.body, /no active ads budget/, "the budget gate is named");
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO store_marketing_budgets (org_id, store_id, channel, cap_minor, period, status) VALUES ($1, $2, 'ads', 100000, 'monthly', 'active')", [orgId, storeAId]);
  });
  const activated = await asAdminPath(`/admin/p1/creatives/${creativeId}/activate`, "POST", {});
  assert.equal(activated.status, 303, "activation with a budget redirects");
  const afterActivate = await asAdminPath(`/admin/p1/creatives/${creativeId}`);
  assert.match(afterActivate.body, /active/, "the creative is active");

  // CLV: cohorts + signals + action one signal.
  const cohorts = await asAdminPath("/admin/p1/clv/cohorts", "POST", { store_id: storeAId });
  assert.equal(cohorts.status, 303, "computing cohorts redirects");
  const signals = await asAdminPath("/admin/p1/clv/signals", "POST", { store_id: storeAId });
  assert.equal(signals.status, 303, "detecting signals redirects");
  const clvPage = await asAdminPath(`/admin/p1/clv?store=${storeAId}`);
  assert.equal(clvPage.status, 200, "the CLV page renders");
  // Cohort keys come from the relative seed dates (noonDaysAgo), so assert
  // on the computed YYYY-MM values, never on hardcoded months: the old
  // buyer seeded at noonDaysAgo(100) was a July cohort when this test was
  // written in October 2026 and is an August cohort in November 2026.
  // (Wave 0072 integration fix: the hardcoded /2026-07/ assertion broke
  // on the calendar, not on the CLV engine.)
  // The cohort key is the month of the customer's FIRST order
  // (computeCohorts groups by MIN(created_at)), and the buyer's first
  // order is the noonDaysAgo(28) seed — NOT the most recent order — so
  // the recent cohort is noonDaysAgo(28), not noonDaysAgo(1). (Coordinator
  // fix: the 0072 anchor noonDaysAgo(1) asserted 2026-11
  // on 9 Nov 2026, but no cohort key is 2026-11 — the computed cohorts
  // are 2026-10 and 2026-08. The engine is correct; the anchor was wrong.)
  assert.match(clvPage.body, new RegExp(noonDaysAgo(28).toISOString().slice(0, 7)), "the recent cohort is shown");
  assert.match(clvPage.body, new RegExp(noonDaysAgo(100).toISOString().slice(0, 7)), "the old buyer's cohort is shown");
  assert.match(clvPage.body, /inactive_90d/, "the old buyer's churn signal is shown");
  const signalId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM p1_churn_signals WHERE org_id = $1 AND status = 'open'", [orgId]);
    return row.id;
  });
  const actioned = await asAdminPath(`/admin/p1/clv/signals/${signalId}/action`, "POST", {});
  assert.equal(actioned.status, 303, "actioning the signal redirects");

  // Cross-store: score, propose, approve, execute.
  const scored = await asAdminPath("/admin/p1/cross-store/scores", "POST", {});
  assert.equal(scored.status, 303, "scoring stores redirects");
  const crossPage = await asAdminPath("/admin/p1/cross-store");
  assert.equal(crossPage.status, 200, "the cross-store page renders");
  assert.match(crossPage.body, /999/, "store A earns 999 per unit");
  assert.match(crossPage.body, /1999/, "store B earns 1999 per unit");
  const proposedAlloc = await asAdminPath("/admin/p1/cross-store/allocations", "POST", { product_id: productAId, from_store_id: storeAId, to_store_id: storeBId, units: "5" });
  assert.equal(proposedAlloc.status, 303, "proposing an allocation redirects");
  const afterPropose = await asAdminPath("/admin/p1/cross-store");
  assert.match(afterPropose.body, /5000/, "the expected contribution is (1999 - 999) x 5");
  const allocationId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM p1_allocations WHERE org_id = $1 AND status = 'proposed'", [orgId]);
    return row.id;
  });
  const approvedAlloc = await asAdminPath(`/admin/p1/cross-store/allocations/${allocationId}/approve`, "POST", {});
  assert.equal(approvedAlloc.status, 303, "approving the allocation redirects");
  const executed = await asAdminPath(`/admin/p1/cross-store/allocations/${allocationId}/execute`, "POST", {});
  assert.equal(executed.status, 303, "executing the allocation redirects");
  const afterExecute = await asAdminPath("/admin/p1/cross-store");
  assert.match(afterExecute.body, /executed/, "the allocation is executed");
});
