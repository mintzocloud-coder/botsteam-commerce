// Real-Postgres tests for the Wave 0065 health-scoreboard admin
// pages (bi65-health-pages.mjs).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_b65a node --test apps/storefront/src/bi65-health-pages.test.mjs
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
  healthScoreboardPage,
  healthComputeRoute,
  healthThresholdRoute,
  healthThresholdRemoveRoute,
  healthBreachRoute,
} from "./bi65-health-pages.mjs";
import {
  computeHealthScore,
  setKpiThreshold,
  checkKpiBreaches,
  listKpiBreaches,
} from "../../../packages/commerce-core/src/bi-health.mjs";

let ctx;
let orgId;
let storeId;
let ownerId;
let memberId;
let breachId;
let savedPspSecret;

const DAY = "2026-11-07";
const TS = "2026-11-07T10:00:00Z";
const url = (path) => new URL(`http://bi65-health.example.test${path}`);

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  savedPspSecret = process.env.PSP_TEST_WEBHOOK_SECRET;
  process.env.PSP_TEST_WEBHOOK_SECRET = "test-secret-for-health-pages";
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "bi65-health-pages-org", "BI65 Health Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'bi65-health-pages-brand', 'BI65 Health Pages Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', 'active') RETURNING id",
      [orgId, brand.id, "bi65-health-pages-store", "BI65 Health Pages Store"],
    );
    storeId = store.id;
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "bi65-health-pages-widget", "BI65 Health Pages Widget"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 10000, 'USD', 'active') RETURNING id",
      [product.id, "BI65-HEALTH-PAGES-WIDGET"],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 10000, 'USD', now(), now() + interval '1 day') RETURNING id",
      [variant.id],
    );
    // Everything the probes need to pass, so the seeded score is 100.
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 500, 'USD')", [orgId, store.id]);
    await c.query("INSERT INTO inventory_records (org_id, variant_id, available_quantity, last_synced_at) VALUES ($1, $2, 10, now())", [orgId, variant.id]);
    await c.query(
      `INSERT INTO settlement_batches (org_id, provider, batch_id, range_start, range_end, currency, captured_minor, refunded_minor, fees_minor, payout_minor, settlement_count, status)
       VALUES ($1, 'test', $2, now() - interval '1 day', now(), 'USD', 0, 0, 0, 0, 0, 'matched')`,
      [orgId, `batch-${randomUUID()}`],
    );
    await computeHealthScore(c, orgId, { storeId: store.id, date: DAY });
    // One paid order, refunded in full: a 10000 bps refund rate.
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, tokenHash("bi65-health-pages-cart")],
    );
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
    const { rows: [cpq] } = await c.query(
      `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
       VALUES ($1, $2, $3, 'USD', 'US', 10000, 0, 0, 0, 10000, now() + interval '1 hour', $4) RETURNING id`,
      [orgId, checkout.id, store.id, tokenHash("bi65-health-pages-cpq")],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, created_at, updated_at)
       VALUES ($1, $2, $3, 'placed', 'USD', 0, 0, 0, $4, $5, $5) RETURNING id`,
      [store.id, checkout.id, `ORD-bi65-health-pages-${seq.n}`, cpq.id, TS],
    );
    await c.query("UPDATE merchant_orders SET status = 'paid' WHERE id = $1", [order.id]);
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 10000, 'USD')",
      [order.id, variant.id, quote.id],
    );
    const { rows: [intent] } = await c.query(
      "INSERT INTO payment_intents (order_id, provider, amount_minor, currency, status) VALUES ($1, 'stripe', 10000, 'USD', 'created') RETURNING id",
      [order.id],
    );
    await c.query("UPDATE payment_intents SET status = 'processing' WHERE id = $1", [intent.id]);
    await c.query("UPDATE payment_intents SET status = 'succeeded' WHERE id = $1", [intent.id]);
    const { rows: [refund] } = await c.query(
      "INSERT INTO refunds (order_id, payment_intent_id, amount_minor, currency, status, provider_refund_id, created_at, updated_at) VALUES ($1, $2, 10000, 'USD', 'pending', $3, $4, $4) RETURNING id",
      [order.id, intent.id, `re_${randomUUID()}`, TS],
    );
    await c.query("UPDATE refunds SET status = 'succeeded' WHERE id = $1", [refund.id]);
    await setKpiThreshold(c, orgId, { storeId: store.id, kpi: "refund_rate_bps", thresholdValue: 1000, comparison: "gt" });
    const { breaches } = await checkKpiBreaches(c, orgId, { storeId: store.id, date: DAY });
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
  if (savedPspSecret === undefined) delete process.env.PSP_TEST_WEBHOOK_SECRET;
  else process.env.PSP_TEST_WEBHOOK_SECRET = savedPspSecret;
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);

test("scoreboard page renders the score, trend, thresholds and breach for the owner", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => healthScoreboardPage(c, orgId, url(`/admin/bi/health?store=${storeId}&date=${DAY}`), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /Health Scoreboard/);
  assert.match(page.html, /100<\/strong> \/ 100/, "the seeded all-green score is shown");
  assert.match(page.html, /7 \/ 7 passed/, "the probe breakdown is named");
  assert.match(page.html, /refund_rate_bps/, "the seeded threshold is listed");
  assert.match(page.html, /100\.00%/, "the 10000 bps actual renders as a percent");
  assert.match(page.html, /Acknowledge/, "the open breach offers Acknowledge");
  assert.match(page.html, /\/admin\/ai\/health/, "the page links back to the AI Health page");
  assert.match(page.html, /\/admin\/bi\/leaks/, "the page links the other BI pages");
  // The BI GET pattern: no memberId renders too (owner session gate already ran).
  const anon = await asOrgClient((c) => healthScoreboardPage(c, orgId, url(`/admin/bi/health?store=${storeId}&date=${DAY}`)));
  assert.equal(anon.status, 200);
  // A plain member without bi.manage is denied on the view.
  const denied = await asOrgClient((c) => healthScoreboardPage(c, orgId, url(`/admin/bi/health?store=${storeId}&date=${DAY}`), { memberId }));
  assert.equal(denied.status, 403);
});

test("threshold route saves, rejects bad input, and removes", { skip: !hasDb && skipReason }, async () => {
  const saved = await asOrgClient((c) => healthThresholdRoute(c, orgId, {
    form: new URLSearchParams({ store_id: storeId, scope: "store", kpi: "stockout_count", threshold_value: "3", comparison: "gt", enabled: "1" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(saved.status, 303);
  assert.match(saved.redirect, /\/admin\/bi\/health\?store=/);
  const page = await asOrgClient((c) => healthScoreboardPage(c, orgId, url(`/admin/bi/health?store=${storeId}`), { memberId: ownerId }));
  assert.match(page.html, /stockout_count/);
  const bad = await asOrgClient((c) => healthThresholdRoute(c, orgId, {
    form: new URLSearchParams({ store_id: storeId, scope: "store", kpi: "not_a_kpi", threshold_value: "3", comparison: "gt", enabled: "1" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(bad.status, 200, "bad input re-renders the page with the error, it does not redirect");
  assert.match(bad.html, /Invalid threshold/);
  const removed = await asOrgClient((c) => healthThresholdRemoveRoute(c, orgId, {
    form: new URLSearchParams({ store_id: storeId, kpi: "stockout_count" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(removed.status, 303);
  const after = await asOrgClient((c) => healthScoreboardPage(c, orgId, url(`/admin/bi/health?store=${storeId}`), { memberId: ownerId }));
  assert.doesNotMatch(after.html, /name="kpi" value="stockout_count"/, "the removed threshold's row (and its remove form) is gone");
});

test("compute route scores the store and redirects", { skip: !hasDb && skipReason }, async () => {
  const res = await asOrgClient((c) => healthComputeRoute(c, orgId, {
    form: new URLSearchParams({ store_id: storeId, date: DAY }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(res.status, 303);
  assert.match(res.redirect, new RegExp(`store=${storeId}`));
  const page = await asOrgClient((c) => healthScoreboardPage(c, orgId, url(`/admin/bi/health?store=${storeId}&date=${DAY}`), { memberId: ownerId }));
  assert.match(page.html, /100<\/strong> \/ 100/);
});

test("breach route acknowledges then resolves; members and null memberId are denied", { skip: !hasDb && skipReason }, async () => {
  const deniedMember = await asOrgClient((c) => healthBreachRoute(c, orgId, { breachId, action: "acknowledge", memberId, traceId: null }));
  assert.equal(deniedMember.status, 403);
  const deniedNull = await asOrgClient((c) => healthBreachRoute(c, orgId, { breachId, action: "acknowledge", memberId: null, traceId: null }));
  assert.equal(deniedNull.status, 403);
  const stillOpen = await asOrgClient((c) => listKpiBreaches(c, orgId, { storeId, status: "open" }));
  assert.equal(stillOpen.length, 1, "denied attempts changed nothing");
  const acked = await asOrgClient((c) => healthBreachRoute(c, orgId, { breachId, action: "acknowledge", memberId: ownerId, traceId: null }));
  assert.equal(acked.status, 303);
  const acknowledged = await asOrgClient((c) => listKpiBreaches(c, orgId, { storeId, status: "acknowledged" }));
  assert.equal(acknowledged.length, 1);
  const resolved = await asOrgClient((c) => healthBreachRoute(c, orgId, { breachId, action: "resolve", memberId: ownerId, traceId: null }));
  assert.equal(resolved.status, 303);
  const done = await asOrgClient((c) => listKpiBreaches(c, orgId, { storeId, status: "resolved" }));
  assert.equal(done.length, 1);
  assert.equal(done[0].resolvedBy, ownerId);
});
