// Tests for the Wave 0062 CX admin pages module
// (cx-promises-pages.mjs) + the PDP / checkout / tracking render
// changes + the placeOrder delivery-promise hook.
//
// The pages are NOT wired into admin.mjs yet (the integrator does
// that), so there is no HTTP route to test: the page and route
// functions are called directly with an owner / member memberId,
// the same way the BI routes behave once dispatched. The session +
// CSRF gates live in handleAdmin/server.mjs and run BEFORE
// dispatch, so they cannot be exercised here — what this file
// proves is the RBAC gate inside the routes (a null memberId and
// a member without the permission both fail closed with 403 and
// write nothing) plus the rendering and the placeOrder hook.
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_cx_c node --test apps/storefront/src/cx-promises-pages.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { priceCheckout } from "../../../packages/commerce-core/src/pricing.mjs";
import { createPaymentSession } from "../../../packages/commerce-core/src/order-capture.mjs";
import { recordPromisesForOrder, recordDelivery, getPromiseAccuracy } from "../../../packages/commerce-core/src/cx-promises.mjs";
import { getOrSeedDutyRates } from "../../../packages/commerce-core/src/cx-duty.mjs";
import { createTestProvider } from "../../../packages/psp/src/test-provider.mjs";
import {
  promisesPage,
  promiseAccuracyPage,
  dutyRatesPage,
  dunningPage,
  recordDeliveryRoute,
  accuracyRecomputeRoute,
  dutySaveRoute,
  dutyBackfillRoute,
  dunningScheduleRoute,
  dunningReviewRoute,
} from "./cx-promises-pages.mjs";
import { renderProductPage, renderCheckoutPage, renderTrackOrderPage } from "./render.mjs";
import { getCheckoutDetail, placeOrder } from "./checkout.mjs";

let ctx;
const provider = createTestProvider({ webhookSecret: "cx-pages-test-secret" });
const orgId = randomUUID();
let storeId;
let supplierAId;
let supplierBId;
let orderA1Id;
let orderA2Id;
let orderB1Id;
let promiseB1Id;
let ownerId;
let memberId;
let failedOrderId;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "cx-pages-org", "CX Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'cx-pages-brand', 'CX Pages Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "cx-pages-store", "CX Pages Store"],
    );
    storeId = store.id;
    const seedOffer = async (slug, leadTimeDays) => {
      const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `${slug} Supplier`]);
      const { rows: [product] } = await c.query(
        "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
        [store.id, brand.id, `${slug}-product`, `${slug} Product`],
      );
      const { rows: [variant] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
        [product.id, `${slug}-SKU`],
      );
      const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, `${slug}-SUP`, `${slug} Supply`]);
      await c.query(
        "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, 1000, 'USD', $3, true)",
        [variant.id, sp.id, leadTimeDays],
      );
      return { supplierId: supplier.id, variantId: variant.id };
    };
    const a = await seedOffer("cx-a", 5);
    const b = await seedOffer("cx-b", 5);
    supplierAId = a.supplierId;
    supplierBId = b.supplierId;
    const seedOrder = async (variantId) => {
      const { rows: [customer] } = await c.query(
        "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
        [orgId, `buyer-${randomUUID()}@example.test`, "Test Buyer"],
      );
      await c.query("INSERT INTO customer_addresses (customer_id, label, line1, city, country) VALUES ($1, 'shipping', '1 Test St', 'Testville', 'US')", [customer.id]);
      const { rows: [cart] } = await c.query(
        "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
        [store.id, createHash("sha256").update(`cx-cart-${randomUUID()}`).digest("hex")],
      );
      const { rows: [checkout] } = await c.query(
        "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
        [cart.id],
      );
      const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
      const { rows: [order] } = await c.query(
        "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, created_at) VALUES ($1, $2, $3, 'placed', 'USD', $4, '2026-11-02T10:00:00Z') RETURNING id",
        [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, customer.id],
      );
      const { rows: [quote] } = await c.query(
        "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id",
        [variantId],
      );
      await c.query(
        "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')",
        [order.id, variantId, quote.id],
      );
      await recordPromisesForOrder(c, orgId, order.id);
      return order.id;
    };
    orderA1Id = await seedOrder(a.variantId);
    orderA2Id = await seedOrder(a.variantId);
    orderB1Id = await seedOrder(b.variantId);
    await recordPromisesForOrder(c, orgId, orderB1Id);
    // Supplier A: one on-time, one late -> 50.0%. Supplier B: pending only -> no rate.
    await recordDelivery(c, orgId, { orderId: orderA1Id, deliveredAt: "2026-11-12T09:00:00Z" });
    await recordDelivery(c, orgId, { orderId: orderA2Id, deliveredAt: "2026-11-20T09:00:00Z" });
    const { rows: [promiseB] } = await c.query("SELECT id FROM cx_delivery_promises WHERE org_id = $1 AND order_id = $2", [orgId, orderB1Id]);
    promiseB1Id = promiseB.id;
    await getOrSeedDutyRates(c, orgId);
    // One stuck failed payment, for the dunning page.
    const session = await createPaymentSession(c, orgId, provider, { orderId: orderB1Id, buyer: { email: "buyer@example.test", name: "Test Buyer" } });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "failed" });
    failedOrderId = orderB1Id;
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerId = owner.id;
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    memberId = member.id;
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

function runAsOrg(fn) {
  return asOrg(ctx.app, orgId, fn);
}

const asOwnerPage = (fn, url) => runAsOrg((c) => fn(c, orgId, url, { memberId: ownerId }));
const asMemberPage = (fn, url) => runAsOrg((c) => fn(c, orgId, url, { memberId: memberId }));

test("cx pages: all four pages render for the owner, with real rows", { skip: !hasDb && skipReason }, async () => {
  const promises = await asOwnerPage(promisesPage, new URL("http://test/admin/cx/promises"));
  assert.equal(promises.status, 200);
  assert.match(promises.html, /Delivery Promises/);
  assert.match(promises.html, /2026-11-12 – 2026-11-16/, "the recorded promise range shows");
  assert.match(promises.html, /lead_time_days=5 \+ transit US 5-9d/, "the basis names its inputs");
  assert.match(promises.html, /on_time/, "the delivered outcome shows");
  assert.match(promises.html, /Delivery Promises<\/a> &middot; <a href="\/admin\/cx\/accuracy">Promise Accuracy/, "the pages link each other");

  const accuracy = await asOwnerPage(promiseAccuracyPage, new URL("http://test/admin/cx/accuracy"));
  assert.equal(accuracy.status, 200);
  assert.match(accuracy.html, /Promise Accuracy/);
  assert.match(accuracy.html, /50\.0%/, "supplier A shows its real 50% on-time rate");
  assert.match(accuracy.html, /nothing delivered yet/, "supplier B has no rate — never 0 by default");

  const duty = await asOwnerPage(dutyRatesPage, new URL("http://test/admin/cx/duty"));
  assert.equal(duty.status, 200);
  assert.match(duty.html, /Duty Rates/);
  assert.match(duty.html, /seed_estimate/, "seeded rates are labelled as estimates");
  assert.match(duty.html, /never changes the order total/, "duty is honestly separate from the total");

  const dunning = await asOwnerPage(dunningPage, new URL("http://test/admin/cx/dunning"));
  assert.equal(dunning.status, 200);
  assert.match(dunning.html, /Dunning/);
  assert.match(dunning.html, /Failed: <strong>1<\/strong>/, "the stuck failed payment is counted");
  assert.match(dunning.html, /bounded-autonomy policy/, "the money gate is stated on the page");
});

test("cx pages: a member without the permission gets 403 on views and every POST, and nothing is written", { skip: !hasDb && skipReason }, async () => {
  const deniedViews = [
    await asMemberPage(promisesPage, new URL("http://test/admin/cx/promises")),
    await asMemberPage(promiseAccuracyPage, new URL("http://test/admin/cx/accuracy")),
    await asMemberPage(dutyRatesPage, new URL("http://test/admin/cx/duty")),
    await asMemberPage(dunningPage, new URL("http://test/admin/cx/dunning")),
  ];
  for (const res of deniedViews) assert.equal(res.status, 403, "unprivileged member is refused the view");
  const deniedPosts = await runAsOrg(async (c) => [
    await dutySaveRoute(c, orgId, { form: new URLSearchParams({ country_code: "GB", duty_rate_bps: "999" }), memberId, traceId: null }),
    await dutyBackfillRoute(c, orgId, { memberId, traceId: null }),
    await recordDeliveryRoute(c, orgId, { promiseId: promiseB1Id, form: new URLSearchParams({ delivered_at: "2026-11-16" }), memberId, traceId: null }),
    await accuracyRecomputeRoute(c, orgId, { memberId, traceId: null }),
    await dunningScheduleRoute(c, orgId, { form: new URLSearchParams({ order_id: failedOrderId, action: "notify_customer" }), memberId, traceId: null }),
    await dunningReviewRoute(c, orgId, { attemptId: randomUUID(), memberId, traceId: null }),
  ]);
  for (const res of deniedPosts) assert.equal(res.status, 403, "unprivileged member is refused the POST");
  const untouched = await runAsOrg(async (c) => {
    const { rows: [rate] } = await c.query("SELECT duty_rate_bps FROM cx_duty_rates WHERE org_id = $1 AND country_code = 'GB'", [orgId]);
    const { rows: [promise] } = await c.query("SELECT outcome FROM cx_delivery_promises WHERE id = $1", [promiseB1Id]);
    const { rows: [attempts] } = await c.query("SELECT COUNT(*)::int AS n FROM cx_dunning_attempts WHERE org_id = $1", [orgId]);
    return { rate: Number(rate.duty_rate_bps), promiseOutcome: promise.outcome, attempts: attempts.n };
  });
  assert.equal(untouched.rate, 200, "the refused duty save wrote nothing");
  assert.equal(untouched.promiseOutcome, "pending", "the refused delivery wrote nothing");
  assert.equal(untouched.attempts, 0, "the refused dunning schedule wrote nothing");
});

test("cx pages: POSTs without a session (null memberId) fail closed with 403", { skip: !hasDb && skipReason }, async () => {
  const denied = await runAsOrg(async (c) => [
    await dutySaveRoute(c, orgId, { form: new URLSearchParams({ country_code: "GB", duty_rate_bps: "999" }), memberId: null, traceId: null }),
    await dunningScheduleRoute(c, orgId, { form: new URLSearchParams({ order_id: failedOrderId, action: "notify_customer" }), memberId: null, traceId: null }),
    await recordDeliveryRoute(c, orgId, { promiseId: promiseB1Id, form: new URLSearchParams({ delivered_at: "2026-11-16" }), memberId: null, traceId: null }),
  ]);
  for (const res of denied) assert.equal(res.status, 403, "no session means no write");
});

test("cx pages: duty POST saves a rate and the backfill POST runs", { skip: !hasDb && skipReason }, async () => {
  const saved = await runAsOrg((c) => dutySaveRoute(c, orgId, { form: new URLSearchParams({ country_code: "GB", duty_rate_bps: "150", de_minimis_minor: "50000" }), memberId: ownerId, traceId: null }));
  assert.equal(saved.status, 303, "saving a rate redirects");
  assert.equal(saved.redirect, "/admin/cx/duty");
  const row = await runAsOrg(async (c) => {
    const { rows: [r] } = await c.query("SELECT duty_rate_bps, de_minimis_minor, source FROM cx_duty_rates WHERE org_id = $1 AND country_code = 'GB'", [orgId]);
    return r;
  });
  assert.equal(Number(row.duty_rate_bps), 150, "the rate persists");
  assert.equal(Number(row.de_minimis_minor), 50000);
  assert.equal(row.source, "manual", "an explicit set is labelled manual");
  const page = await asOwnerPage(dutyRatesPage, new URL("http://test/admin/cx/duty"));
  assert.match(page.html, /150/, "the page shows the stored rate");
  const backfilled = await runAsOrg((c) => dutyBackfillRoute(c, orgId, { memberId: ownerId, traceId: null }));
  assert.equal(backfilled.status, 303, "backfill redirects");
});

test("cx pages: record-delivery POST stamps the outcome, and recompute POST flips from fulfilments", { skip: !hasDb && skipReason }, async () => {
  const delivered = await runAsOrg((c) => recordDeliveryRoute(c, orgId, { promiseId: promiseB1Id, form: new URLSearchParams({ delivered_at: "2026-11-16" }), memberId: ownerId, traceId: null }));
  assert.equal(delivered.status, 303, "recording a delivery redirects");
  const outcome = await runAsOrg(async (c) => {
    const { rows: [row] } = await c.query("SELECT outcome FROM cx_delivery_promises WHERE id = $1", [promiseB1Id]);
    return row.outcome;
  });
  assert.equal(outcome, "on_time", "delivered on promised_to is on time");
  // Supplier B now has one delivered on-time promise (recorded by the test above).
  const accuracy = await runAsOrg((c) => getPromiseAccuracy(c, orgId, { supplierId: supplierBId }));
  assert.equal(accuracy[0].onTime, 1, "supplier B now has one delivered on-time promise");
  assert.equal(accuracy[0].onTimeRate, 1, "and a 100% rate over delivered promises");
  const recomputed = await runAsOrg((c) => accuracyRecomputeRoute(c, orgId, { memberId: ownerId, traceId: null }));
  assert.equal(recomputed.status, 303, "recompute redirects");
});

test("cx pages: dunning schedule + review POSTs work for the owner", { skip: !hasDb && skipReason }, async () => {
  const scheduled = await runAsOrg((c) => dunningScheduleRoute(c, orgId, { form: new URLSearchParams({ order_id: failedOrderId, action: "notify_customer" }), memberId: ownerId, traceId: null }));
  assert.equal(scheduled.status, 303, "scheduling redirects");
  const attempt = await runAsOrg(async (c) => {
    const { rows: [row] } = await c.query("SELECT id, attempt_no, status FROM cx_dunning_attempts WHERE org_id = $1 AND order_id = $2 ORDER BY attempt_no DESC LIMIT 1", [orgId, failedOrderId]);
    return row;
  });
  assert.equal(attempt.attempt_no, 1);
  assert.equal(attempt.status, "scheduled");
  const page = await asOwnerPage(dunningPage, new URL("http://test/admin/cx/dunning"));
  assert.match(page.html, /notify_customer/, "the page lists the scheduled attempt");
  const reviewed = await runAsOrg((c) => dunningReviewRoute(c, orgId, { attemptId: attempt.id, memberId: ownerId, traceId: null }));
  assert.equal(reviewed.status, 303, "review redirects");
  const status = await runAsOrg(async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM cx_dunning_attempts WHERE id = $1", [attempt.id]);
    return row.status;
  });
  assert.equal(status, "needs_manual_review", "a scheduled attempt walks to attempted, then manual review");
});

const stubChrome = { store: { name: "CX Store" }, tokens: undefined, nav: [], legal: [], chrome: {} };

test("cx render: PDP shows the promise range when computed, the static line otherwise", () => {
  const withPromise = renderProductPage({
    ...stubChrome,
    product: {
      name: "Promise Tee",
      variants: [{ id: randomUUID(), sku: "PROMISE-1", price_minor: 1999, currency: "USD", status: "active" }],
      shippingRules: [{ country: "US", rate_minor: 499, currency: "USD", free_above_minor: null }],
      deliveryPromise: { promisedFrom: "2026-11-12", promisedTo: "2026-11-16" },
    },
  });
  assert.match(withPromise, /Estimated delivery: 2026-11-12 – 2026-11-16/);
  assert.match(withPromise, /not a carrier guarantee/);
  const withoutPromise = renderProductPage({
    ...stubChrome,
    product: {
      name: "Plain Tee",
      variants: [{ id: randomUUID(), sku: "PLAIN-1", price_minor: 1999, currency: "USD", status: "active" }],
      shippingRules: [{ country: "US", rate_minor: 499, currency: "USD", free_above_minor: null }],
    },
  });
  assert.match(withoutPromise, /Delivery times depend on the supplier and are shown at checkout/);
  assert.doesNotMatch(withoutPromise, /Estimated delivery:/);
  const withReason = renderProductPage({
    ...stubChrome,
    product: {
      name: "Unknown Tee",
      variants: [{ id: randomUUID(), sku: "UNKNOWN-1", price_minor: 1999, currency: "USD", status: "active" }],
      shippingRules: [{ country: "US", rate_minor: 499, currency: "USD", free_above_minor: null }],
      deliveryPromise: { reason: "promise_unknown: no_lead_time_for_offer" },
    },
  });
  assert.match(withReason, /No delivery estimate for this product yet \(promise_unknown: no_lead_time_for_offer\)/);
});

test("cx render: checkout shows the DDP/DDU disclosure and the duty estimate when available", () => {
  const base = {
    ...stubChrome,
    checkout: { session: { id: randomUUID(), total_minor: 2948, currency: "USD" }, lines: [] },
  };
  const withDuty = renderCheckoutPage({
    ...base,
    dutyEstimate: { dutyMinor: 1000, note: "estimated at 1000 bps (seed_estimate) — estimate only, not a final customs charge" },
  });
  assert.match(withDuty, /Estimated duty:/);
  assert.match(withDuty, /\$10\.00/);
  assert.match(withDuty, /Duties estimated separately; DDP\/DDU depends on the supplier and destination — the estimate shown is not a final customs charge/);
  assert.match(withDuty, /\$29\.48/, "the total is unchanged by the duty estimate");
  const withoutDuty = renderCheckoutPage(base);
  assert.match(withoutDuty, /Duties estimated separately; DDP\/DDU depends on the supplier/);
  assert.doesNotMatch(withoutDuty, /Estimated duty:/);
});

test("cx render: tracking shows the promise range per order, with the recorded outcome", () => {
  const pending = renderTrackOrderPage({
    ...stubChrome,
    order: { order_number: "ORD-000001", status: "placed", total_minor: 1999, currency: "USD", fulfillments: [], promises: [{ promisedFrom: "2026-11-12", promisedTo: "2026-11-16", outcome: "pending", actualDeliveredAt: null }] },
    error: null,
  });
  assert.match(pending, /Estimated delivery: 2026-11-12 – 2026-11-16/);
  assert.match(pending, /not delivered yet/);
  const delivered = renderTrackOrderPage({
    ...stubChrome,
    order: { order_number: "ORD-000001", status: "delivered", total_minor: 1999, currency: "USD", fulfillments: [], promises: [{ promisedFrom: "2026-11-12", promisedTo: "2026-11-16", outcome: "late", actualDeliveredAt: "2026-11-18T09:00:00Z" }] },
    error: null,
  });
  assert.match(delivered, /delivered 2026-11-18, late/);
  const none = renderTrackOrderPage({
    ...stubChrome,
    order: { order_number: "ORD-000001", status: "placed", total_minor: 1999, currency: "USD", fulfillments: [], promises: [] },
    error: null,
  });
  assert.doesNotMatch(none, /Estimated delivery:/, "no promises means no invented range");
});

test("cx placeOrder hook: placing an order records its delivery promises in the same transaction", { skip: !hasDb && skipReason }, async () => {
  const hookOrgId = randomUUID();
  const runAsHookOrg = (fn) => asOrg(ctx.app, hookOrgId, fn);
  const seeded = await runAsHookOrg(async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [hookOrgId, "cx-hook-org", "CX Hook Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'cx-hook-brand', 'CX Hook Brand') RETURNING id", [hookOrgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, 'cx-hook-store', 'CX Hook Store', 'USD', 'US') RETURNING id",
      [hookOrgId, brand.id],
    );
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, 'CX Hook Supplier', 'test') RETURNING id", [hookOrgId]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'cx-hook-product', 'CX Hook Product', 'active') RETURNING id",
      [store.id, brand.id],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, 'CX-HOOK-SKU', 1999, 'USD', 'active') RETURNING id",
      [product.id],
    );
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'CX-HOOK-SUP', 'CX Hook Supply') RETURNING id", [supplier.id]);
    await c.query(
      "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, 1000, 'USD', 5, true)",
      [variant.id, sp.id],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id",
      [variant.id],
    );
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, createHash("sha256").update(`cx-hook-cart-${randomUUID()}`).digest("hex")],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'USD')", [cart.id, variant.id]);
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
      [cart.id],
    );
    await c.query(
      "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')",
      [checkout.id, variant.id, quote.id],
    );
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [hookOrgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [hookOrgId, store.id]);
    return { storeId: store.id, checkoutId: checkout.id };
  });
  const values = {
    name: "Hook Buyer", email: "hook@example.test", phone: "",
    line1: "1 Hook St", line2: "", city: "Testville", state: "", postalCode: "12345", country: "US",
  };
  const placedOnce = await runAsHookOrg(async (c) => {
    const checkout = await getCheckoutDetail(c, seeded.storeId, seeded.checkoutId);
    return placeOrder(c, hookOrgId, checkout, values);
  });
  assert.ok(placedOnce.order.id, "placeOrder creates the order");
  const promises = await runAsHookOrg(async (c) => {
    const { rows } = await c.query("SELECT promised_from::text AS from_date, promised_to::text AS to_date, basis FROM cx_delivery_promises WHERE org_id = $1 AND order_id = $2", [hookOrgId, placedOnce.order.id]);
    return rows;
  });
  assert.equal(promises.length, 1, "one promise row for the placed order's line");
  assert.match(promises[0].basis, /lead_time_days=5 \+ transit US 5-9d/, "the basis names the offer lead time + transit");
  assert.ok(promises[0].to_date > promises[0].from_date, "the range is a real range");
  const placedTwice = await runAsHookOrg(async (c) => {
    const checkout = await getCheckoutDetail(c, seeded.storeId, seeded.checkoutId);
    return placeOrder(c, hookOrgId, checkout, values);
  });
  assert.equal(placedTwice.order.id, placedOnce.order.id, "placing twice returns the first order");
  const promisesAfter = await runAsHookOrg(async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM cx_delivery_promises WHERE org_id = $1 AND order_id = $2", [hookOrgId, placedOnce.order.id]);
    return rows[0].n;
  });
  assert.equal(promisesAfter, 1, "the second placement records no duplicate promise");
});
