// Real-Postgres tests for the Wave 0066 SLO + alert-routes admin
// pages (reliability-slo-pages.mjs).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66a node --test apps/storefront/src/reliability-slo-pages.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
//
// NOTE on scope: the admin dispatch (handleAdmin in admin.mjs)
// is wired by the integrator — this file does not edit it. So
// these tests drive the exported page + route functions directly
// with a real org-scoped client, exactly as handleAdmin would
// after its session + CSRF checks. The no-session case is covered
// at the route layer (memberId null -> 403, write never runs);
// the CSRF gate itself lives in handleAdmin and is already
// covered by the BI pages tests for the routes wired through it.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import {
  sloPage,
  sloCreateRoute,
  sloBreachRoute,
  alertRoutesPage,
  alertRouteSaveRoute,
} from "./reliability-slo-pages.mjs";
import {
  createSlo,
  listSlos,
  evaluateSlos,
  listSloBreaches,
} from "../../../packages/commerce-core/src/reliability-slo.mjs";
import { listAlertRoutes } from "../../../packages/commerce-core/src/reliability-ops-alerts.mjs";

let ctx;
let orgId;
let storeId;
let ownerId;
let memberId;
let breachId;

const DAY = "2026-11-07";
const TS = "2026-11-07T10:00:00Z";
const url = (path) => new URL(`http://reliability-slo.example.test${path}`);

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "reliability-slo-pages-org", "Reliability SLO Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'reliability-slo-pages-brand', 'Reliability SLO Pages Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', 'active') RETURNING id",
      [orgId, brand.id, "reliability-slo-pages-store", "Reliability SLO Pages Store"],
    );
    storeId = store.id;
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "reliability-slo-pages-widget", "Reliability SLO Pages Widget"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 10000, 'USD', 'active') RETURNING id",
      [product.id, "RELIABILITY-SLO-PAGES-WIDGET"],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 10000, 'USD', now(), now() + interval '1 day') RETURNING id",
      [variant.id],
    );
    // One placed (unpaid) order: checkout actual 0 bps — breaches a 9000 bps target.
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, tokenHash("reliability-slo-pages-cart")],
    );
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
    const { rows: [cpq] } = await c.query(
      `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
       VALUES ($1, $2, $3, 'USD', 'US', 10000, 0, 0, 0, 10000, now() + interval '1 hour', $4) RETURNING id`,
      [orgId, checkout.id, store.id, tokenHash("reliability-slo-pages-cpq")],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, created_at, updated_at)
       VALUES ($1, $2, $3, 'placed', 'USD', 0, 0, 0, $4, $5, $5) RETURNING id`,
      [store.id, checkout.id, `ORD-reliability-slo-pages-${seq.n}`, cpq.id, TS],
    );
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 10000, 'USD')",
      [order.id, variant.id, quote.id],
    );
    await createSlo(c, orgId, { storeId: store.id, surface: "checkout", targetBps: 9000, windowDays: 30 });
    const { breaches } = await evaluateSlos(c, orgId, { date: DAY });
    breachId = breaches[0].id;
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerId = owner.id;
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, owner.id, sha256Hex(randomUUID())],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    memberId = member.id;
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(randomUUID())],
    );
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);

test("SLO page renders the SLO, its actual + exhausted budget, and the breach for the owner", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => sloPage(c, orgId, url(`/admin/reliability/slos?store=${storeId}&date=${DAY}`), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /SLOs &amp; Error Budgets/);
  assert.match(page.html, /checkout/);
  assert.match(page.html, /90\.00%/);
  assert.match(page.html, /0\.00%/);
  assert.match(page.html, /exhausted/, "the -9000 bps budget is shown as exhausted");
  assert.match(page.html, /Acknowledge/, "the open breach offers Acknowledge");
  assert.match(page.html, /\/admin\/reliability\/alert-routes/);
  assert.match(page.html, /\/admin\/bi\/health/);
  // The BI GET pattern: no memberId renders too (owner session gate already ran).
  const anon = await asOrgClient((c) => sloPage(c, orgId, url(`/admin/reliability/slos?store=${storeId}&date=${DAY}`)));
  assert.equal(anon.status, 200);
  // A plain member without reliability.slo.manage is denied on the view.
  const denied = await asOrgClient((c) => sloPage(c, orgId, url(`/admin/reliability/slos?store=${storeId}&date=${DAY}`), { memberId }));
  assert.equal(denied.status, 403);
});

test("SLO create route saves, rejects bad input, and members/null are denied", { skip: !hasDb && skipReason }, async () => {
  const deniedMember = await asOrgClient((c) => sloCreateRoute(c, orgId, {
    form: new URLSearchParams({ store_id: storeId, scope: "store", surface: "webhooks", target_bps: "9990", window_days: "30", enabled: "1" }),
    memberId, traceId: null,
  }));
  assert.equal(deniedMember.status, 403);
  const deniedNull = await asOrgClient((c) => sloCreateRoute(c, orgId, {
    form: new URLSearchParams({ store_id: storeId, scope: "store", surface: "webhooks", target_bps: "9990", window_days: "30", enabled: "1" }),
    memberId: null, traceId: null,
  }));
  assert.equal(deniedNull.status, 403);
  const before = await asOrgClient((c) => listSlos(c, orgId, {}));
  assert.equal(before.length, 1, "denied attempts created nothing");
  const saved = await asOrgClient((c) => sloCreateRoute(c, orgId, {
    form: new URLSearchParams({ store_id: storeId, scope: "store", surface: "webhooks", target_bps: "9990", window_days: "30", enabled: "1" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(saved.status, 303);
  assert.match(saved.redirect, /\/admin\/reliability\/slos\?store=/);
  const page = await asOrgClient((c) => sloPage(c, orgId, url(`/admin/reliability/slos?store=${storeId}`), { memberId: ownerId }));
  assert.match(page.html, /webhooks/);
  assert.match(page.html, /99\.90%/);
  const bad = await asOrgClient((c) => sloCreateRoute(c, orgId, {
    form: new URLSearchParams({ store_id: storeId, scope: "store", surface: "not_a_surface", target_bps: "9990", window_days: "30", enabled: "1" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(bad.status, 200, "bad input re-renders the page with the error, it does not redirect");
  assert.match(bad.html, /Invalid SLO/);
});

test("SLO breach route acknowledges then resolves; members and null memberId are denied", { skip: !hasDb && skipReason }, async () => {
  const deniedMember = await asOrgClient((c) => sloBreachRoute(c, orgId, { breachId, action: "acknowledge", memberId, traceId: null }));
  assert.equal(deniedMember.status, 403);
  const deniedNull = await asOrgClient((c) => sloBreachRoute(c, orgId, { breachId, action: "acknowledge", memberId: null, traceId: null }));
  assert.equal(deniedNull.status, 403);
  const stillOpen = await asOrgClient((c) => listSloBreaches(c, orgId, { storeId, status: "open" }));
  assert.equal(stillOpen.length, 1, "denied attempts changed nothing");
  const acked = await asOrgClient((c) => sloBreachRoute(c, orgId, { breachId, action: "acknowledge", memberId: ownerId, traceId: null }));
  assert.equal(acked.status, 303);
  const acknowledged = await asOrgClient((c) => listSloBreaches(c, orgId, { storeId, status: "acknowledged" }));
  assert.equal(acknowledged.length, 1);
  const resolved = await asOrgClient((c) => sloBreachRoute(c, orgId, { breachId, action: "resolve", memberId: ownerId, traceId: null }));
  assert.equal(resolved.status, 303);
  const done = await asOrgClient((c) => listSloBreaches(c, orgId, { storeId, status: "resolved" }));
  assert.equal(done.length, 1);
  assert.equal(done[0].resolvedBy, ownerId);
});

test("alert routes page renders and the save route saves; members and null are denied", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => alertRoutesPage(c, orgId, url("/admin/reliability/alert-routes"), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /Alert Routes/);
  assert.match(page.html, /critical/);
  const deniedMember = await asOrgClient((c) => alertRouteSaveRoute(c, orgId, {
    form: new URLSearchParams({ severity: "critical", channel: "email", enabled: "1" }),
    memberId, traceId: null,
  }));
  assert.equal(deniedMember.status, 403);
  const deniedNull = await asOrgClient((c) => alertRouteSaveRoute(c, orgId, {
    form: new URLSearchParams({ severity: "critical", channel: "email", enabled: "1" }),
    memberId: null, traceId: null,
  }));
  assert.equal(deniedNull.status, 403);
  const saved = await asOrgClient((c) => alertRouteSaveRoute(c, orgId, {
    form: new URLSearchParams({ severity: "critical", channel: "email", enabled: "1" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(saved.status, 303);
  assert.equal(saved.redirect, "/admin/reliability/alert-routes");
  const routes = await asOrgClient((c) => listAlertRoutes(c, orgId, { severity: "critical" }));
  assert.equal(routes.length, 1);
  assert.equal(routes[0].channel, "email");
  assert.equal(routes[0].enabled, true);
  const after = await asOrgClient((c) => alertRoutesPage(c, orgId, url("/admin/reliability/alert-routes"), { memberId: ownerId }));
  assert.match(after.html, /email/);
  const bad = await asOrgClient((c) => alertRouteSaveRoute(c, orgId, {
    form: new URLSearchParams({ severity: "fatal", channel: "email", enabled: "1" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(bad.status, 200);
  assert.match(bad.html, /Invalid alert route/);
  const deniedView = await asOrgClient((c) => alertRoutesPage(c, orgId, url("/admin/reliability/alert-routes"), { memberId }));
  assert.equal(deniedView.status, 403);
});
