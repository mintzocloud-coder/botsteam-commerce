// Direct-import tests for the Wave 0065 price-experiment admin
// pages + POST routes (bi65-pricing-pages.mjs): rendering, the
// bi.manage RBAC gate (null member fails closed, owner passes),
// and the full route flow create -> start -> outcome -> conclude
// -> request approval -> approve -> apply.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_b65e node --test apps/storefront/src/bi65-pricing-pages.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { setPolicy, decideApproval } from "../../../packages/commerce-core/src/ai-manager.mjs";
import {
  priceExperimentsPage,
  priceExperimentCreateRoute,
  priceExperimentStartRoute,
  priceExperimentOutcomeRoute,
  priceExperimentConcludeRoute,
  priceExperimentRequestApprovalRoute,
  priceExperimentApplyRoute,
  priceExperimentCancelRoute,
} from "./bi65-pricing-pages.mjs";

let ctx;
const TS = "2026-11-08T10:00:00Z";

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

function form(fields) {
  return new URLSearchParams(fields);
}

async function seedScenario(orgId, slug) {
  let storeId;
  let variant;
  let ownerMemberId;
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query(
      "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
      [orgId, `${slug}-brand`, `${slug} Brand`],
    );
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, 'IN') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`, "INR"],
    );
    storeId = store.id;
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [storeId, brand.id, `${slug}-product`, `${slug} Product`],
    );
    const { rows: [v] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [product.id, `${slug}-SKU`, 1500, "INR"],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, $3, now(), now() + interval '1 day') RETURNING id",
      [v.id, 1500, "INR"],
    );
    const { rows: [supplier] } = await c.query(
      "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'custom_url') RETURNING id",
      [orgId, `${slug} Supplier`],
    );
    const { rows: [sProduct] } = await c.query(
      "INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id",
      [supplier.id, `${slug}-SUP-SKU`, `${slug} Supplier Product`],
    );
    await c.query(
      "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1000, 'INR', true)",
      [v.id, sProduct.id],
    );
    await setPolicy(c, orgId, { authorityMode: "bounded_autonomy", marginFloorBps: 1000, dailyAdBudgetMinor: 0 });
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, 'owner-user', 'owner') RETURNING id",
      [orgId],
    );
    ownerMemberId = member.id;
    variant = { variantId: v.id, quoteId: quote.id };
  });
  return { storeId, variant, ownerMemberId };
}

async function seedPaidOrder(client, { orgId, storeId, slug, variantId, quoteId, unitPrice }) {
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'INR', now() + interval '1 day') RETURNING id",
    [storeId, tokenHash(`${slug}-cart`)],
  );
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'INR', now() + interval '1 hour') RETURNING id",
    [cart.id],
  );
  const { rows: [cpq] } = await client.query(
    `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
     VALUES ($1, $2, $3, 'INR', 'IN', $4, 0, 0, 0, $4, now() + interval '1 hour', $5) RETURNING id`,
    [orgId, checkout.id, storeId, unitPrice, tokenHash(`${slug}-cpq`)],
  );
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, created_at, updated_at)
     VALUES ($1, $2, $3, 'placed', 'INR', 0, 0, 0, $4, $5, $5) RETURNING id`,
    [storeId, checkout.id, `ORD-${slug}-${seq.n}`, cpq.id, TS],
  );
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, 'INR')",
    [order.id, variantId, quoteId, unitPrice],
  );
  const { rows: [intent] } = await client.query(
    "INSERT INTO payment_intents (order_id, provider, amount_minor, currency, status) VALUES ($1, 'stripe', $2, 'INR', 'created') RETURNING id",
    [order.id, unitPrice],
  );
  await client.query("UPDATE payment_intents SET status = 'processing' WHERE id = $1", [intent.id]);
  await client.query("UPDATE payment_intents SET status = 'succeeded' WHERE id = $1", [intent.id]);
  const eventRef = `evt-${slug}`;
  await client.query(
    `INSERT INTO payment_events (payment_intent_id, event_type, provider_event_id, amount_minor, currency, received_at, created_at)
     VALUES ($1, 'captured', $2, $3, 'INR', $4, $4)`,
    [intent.id, eventRef, unitPrice, TS],
  );
  const { rows: [batch] } = await client.query(
    `INSERT INTO settlement_batches (org_id, provider, batch_id, range_start, range_end, currency, captured_minor, refunded_minor, fees_minor, payout_minor, settlement_count)
     VALUES ($1, 'stripe', $2, '2026-11-08', '2026-11-09', 'INR', $3, 0, 0, $3, 1) RETURNING id`,
    [orgId, `batch-${slug}`, unitPrice],
  );
  await client.query(
    "INSERT INTO settlement_lines (batch_id, org_id, ref_type, ref, amount_minor, fee_minor) VALUES ($1, $2, 'capture', $3, $4, 0)",
    [batch.id, orgId, eventRef, unitPrice],
  );
  return order.id;
}

test("pricing pages: the list renders and the create route enforces bi.manage", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, variant, ownerMemberId } = await seedScenario(orgId, "pg-price");
  const page = await runAsOrg(orgId, async (c) =>
    priceExperimentsPage(c, orgId, new URL("http://test/admin/bi/price-experiments")),
  );
  assert.equal(page.status, 200);
  assert.ok(page.html.includes("Price Experiments"));
  assert.ok(page.html.includes("margin per visitor"));
  // No member on a POST fails closed.
  const denied = await runAsOrg(orgId, async (c) =>
    priceExperimentCreateRoute(c, orgId, { form: form({ store_id: storeId, variant_id: variant.variantId, price_a_minor: "1500", price_b_minor: "1800", currency: "INR" }), memberId: null, traceId: "t1" }),
  );
  assert.equal(denied.status, 403);
  // A below-floor price re-renders the page with the error.
  const bad = await runAsOrg(orgId, async (c) =>
    priceExperimentCreateRoute(c, orgId, { form: form({ store_id: storeId, variant_id: variant.variantId, price_a_minor: "1000", price_b_minor: "1800", currency: "INR" }), memberId: ownerMemberId, traceId: "t1" }),
  );
  assert.equal(bad.status, 200);
  assert.ok(bad.html.includes("below the margin floor"));
  const created = await runAsOrg(orgId, async (c) =>
    priceExperimentCreateRoute(c, orgId, { form: form({ store_id: storeId, variant_id: variant.variantId, price_a_minor: "1500", price_b_minor: "1800", currency: "INR" }), memberId: ownerMemberId, traceId: "t1" }),
  );
  assert.equal(created.status, 303);
  assert.ok(created.redirect.includes("/admin/bi/price-experiments?store="));
  const after = await runAsOrg(orgId, async (c) =>
    priceExperimentsPage(c, orgId, new URL("http://test/admin/bi/price-experiments")),
  );
  assert.ok(after.html.includes("15.00"), "the created experiment lists its prices");
});

test("pricing pages: outcome + conclude through routes, then apply through the approval route", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, variant, ownerMemberId } = await seedScenario(orgId, "pg-apply");
  let experimentId;
  await runAsOrg(orgId, async (c) => {
    const created = await priceExperimentCreateRoute(c, orgId, { form: form({ store_id: storeId, variant_id: variant.variantId, price_a_minor: "1500", price_b_minor: "1800", currency: "INR" }), memberId: ownerMemberId, traceId: "t1" });
    experimentId = new URL(`http://test${created.redirect}`).searchParams.get("experiment");
  });
  const started = await runAsOrg(orgId, async (c) =>
    priceExperimentStartRoute(c, orgId, { experimentId, memberId: ownerMemberId, traceId: "t1" }),
  );
  assert.equal(started.status, 303);
  // Real paid orders per arm so the margin is known: A 12 x 500,
  // B 10 x 800 — B wins on margin per visitor.
  const aOrders = [];
  const bOrders = [];
  await runAsOrg(orgId, async (c) => {
    for (let i = 0; i < 12; i++) aOrders.push(await seedPaidOrder(c, { orgId, storeId, slug: `pg-a${i}`, variantId: variant.variantId, quoteId: variant.quoteId, unitPrice: 1500 }));
    for (let i = 0; i < 10; i++) bOrders.push(await seedPaidOrder(c, { orgId, storeId, slug: `pg-b${i}`, variantId: variant.variantId, quoteId: variant.quoteId, unitPrice: 1800 }));
  });
  await runAsOrg(orgId, async (c) => {
    const r1 = await priceExperimentOutcomeRoute(c, orgId, { experimentId, form: form({ variant: "a", visitors: "120", conversions: "12", revenue_minor: "18000", order_ids: aOrders.join(",") }), memberId: ownerMemberId, traceId: "t1" });
    assert.equal(r1.status, 303);
    const r2 = await priceExperimentOutcomeRoute(c, orgId, { experimentId, form: form({ variant: "b", visitors: "120", conversions: "10", revenue_minor: "18000", order_ids: bOrders.join(",") }), memberId: ownerMemberId, traceId: "t1" });
    assert.equal(r2.status, 303);
  });
  const concluded = await runAsOrg(orgId, async (c) =>
    priceExperimentConcludeRoute(c, orgId, { experimentId, memberId: ownerMemberId, traceId: "t1" }),
  );
  assert.equal(concluded.status, 303);
  const detail = await runAsOrg(orgId, async (c) =>
    priceExperimentsPage(c, orgId, new URL(`http://test/admin/bi/price-experiments?store=${storeId}&experiment=${experimentId}`)),
  );
  assert.ok(detail.html.includes("Price B"), "the winner is shown as price B");
  assert.ok(detail.html.includes("higher_margin_per_visitor"));
  // Apply without an approval id re-renders with the gate error.
  const blocked = await runAsOrg(orgId, async (c) =>
    priceExperimentApplyRoute(c, orgId, { experimentId, form: form({ approval_id: "" }), memberId: ownerMemberId, traceId: "t1" }),
  );
  assert.equal(blocked.status, 200);
  assert.ok(blocked.html.includes("approved approval"));
  // Request the approval through its route, approve it as owner,
  // then apply through the route: the variant price moves to 1800.
  let approvalId;
  const requested = await runAsOrg(orgId, async (c) =>
    priceExperimentRequestApprovalRoute(c, orgId, { experimentId, memberId: ownerMemberId, traceId: "t1" }),
  );
  assert.equal(requested.status, 200);
  const match = requested.html.match(/Approval requested — ID ([0-9a-f-]{36})/);
  assert.ok(match, "the request route shows the approval id");
  approvalId = match[1];
  await runAsOrg(orgId, async (c) => { await decideApproval(c, orgId, approvalId, "approved"); });
  const applied = await runAsOrg(orgId, async (c) =>
    priceExperimentApplyRoute(c, orgId, { experimentId, form: form({ approval_id: approvalId }), memberId: ownerMemberId, traceId: "t1" }),
  );
  assert.equal(applied.status, 303);
  const { rows: [after] } = await runAsOrg(orgId, async (c) => c.query("SELECT price_minor FROM product_variants WHERE id = $1", [variant.variantId]));
  assert.equal(after.price_minor, 1800);
});

test("pricing pages: cancel route moves a running experiment to cancelled", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, variant, ownerMemberId } = await seedScenario(orgId, "pg-cancel");
  let experimentId;
  await runAsOrg(orgId, async (c) => {
    const created = await priceExperimentCreateRoute(c, orgId, { form: form({ store_id: storeId, variant_id: variant.variantId, price_a_minor: "1500", price_b_minor: "1800", currency: "INR" }), memberId: ownerMemberId, traceId: "t1" });
    experimentId = new URL(`http://test${created.redirect}`).searchParams.get("experiment");
    await priceExperimentStartRoute(c, orgId, { experimentId, memberId: ownerMemberId, traceId: "t1" });
  });
  const cancelled = await runAsOrg(orgId, async (c) =>
    priceExperimentCancelRoute(c, orgId, { experimentId, memberId: ownerMemberId, traceId: "t1" }),
  );
  assert.equal(cancelled.status, 303);
  const detail = await runAsOrg(orgId, async (c) =>
    priceExperimentsPage(c, orgId, new URL(`http://test/admin/bi/price-experiments?store=${storeId}&experiment=${experimentId}`)),
  );
  assert.ok(detail.html.includes("cancelled"));
});
