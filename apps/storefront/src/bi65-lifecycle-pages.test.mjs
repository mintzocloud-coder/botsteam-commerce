import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import {
  lifecyclePage,
  lifecycleActionRequestRoute,
  lifecycleActionDecideRoute,
  lifecycleActionExecuteRoute,
  lifecycleActionCancelRoute,
  returnsPreventionPage,
  recommendationDecideRoute,
} from "./bi65-lifecycle-pages.mjs";
import {
  requestLifecycleAction,
  decideLifecycleAction,
} from "../../../packages/commerce-core/src/bi-lifecycle.mjs";
import {
  generatePreventionRecommendations,
  listRecommendations,
} from "../../../packages/commerce-core/src/bi-returns-prevention.mjs";

// Wave 0065 lifecycle + returns-prevention pages — direct-call
// tests (the routes are not wired into server.mjs yet — the
// integrator adds the dispatch — so these tests call the page and
// route functions directly with a DB client, the way the admin
// dispatch will). Run alone:
//   TEST_DATABASE_URL=... node --test apps/storefront/src/bi65-lifecycle-pages.test.mjs

let ctx;
const NOW = new Date();
const daysAgo = (n) => new Date(NOW.getTime() - n * 24 * 3600 * 1000).toISOString();
const emptyUrl = () => ({ searchParams: new URLSearchParams() });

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

async function seedMembers(client, orgId) {
  const { rows: [owner] } = await client.query(
    "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
    [orgId, randomUUID()],
  );
  const { rows: [member] } = await client.query(
    "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
    [orgId, randomUUID()],
  );
  return { ownerId: owner.id, memberId: member.id };
}

async function seedWorld(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const { brandId, storeId } = await (async () => {
    const { rows: [brand] } = await client.query(
      "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
      [orgId, `${slug}-brand`, `${slug} Brand`],
    );
    const { rows: [store] } = await client.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { brandId: brand.id, storeId: store.id };
  })();
  const members = await seedMembers(client, orgId);
  const { rows: [product] } = await client.query(
    "INSERT INTO products (store_id, brand_id, slug, name, description, status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id",
    [storeId, brandId, `${slug}-product`, `${slug} Product`, "A product."],
  );
  const { rows: [variant] } = await client.query(
    "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
    [product.id, `${slug}-SKU`, 1999],
  );
  const { rows: [quote] } = await client.query(
    "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 day') RETURNING id",
    [variant.id],
  );
  return { storeId, brandId, productId: product.id, variantId: variant.id, quoteId: quote.id, ...members };
}

async function seedOrder(client, orgId, storeId, variantId, quoteId, qty) {
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
    [storeId, tokenHash(randomUUID())],
  );
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
    [cart.id],
  );
  const { rows: [cpq] } = await client.query(
    `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
     VALUES ($1, $2, $3, 'USD', 'US', $4, 0, 0, 0, $4, now() + interval '1 hour', $5) RETURNING id`,
    [orgId, checkout.id, storeId, qty * 1999, tokenHash(randomUUID())],
  );
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, created_at, updated_at)
     VALUES ($1, $2, $3, 'placed', 'USD', 0, 0, 0, $4, $5, $5) RETURNING id`,
    [storeId, checkout.id, `ORD-${randomUUID().slice(0, 8)}-${seq.n}`, cpq.id, daysAgo(5)],
  );
  const { rows: [line] } = await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 1999, 'USD') RETURNING id",
    [order.id, variantId, quoteId, qty],
  );
  return { orderId: order.id, lineId: line.id };
}

async function seedReturn(client, orgId, orderId, lineId, reasonKey, qty) {
  const { rows: [{ n }] } = await client.query("SELECT nextval('cx_rma_number_seq') AS n");
  const { rows: [req] } = await client.query(
    `INSERT INTO return_requests (order_id, reason, reason_key, rma_number, requested_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'customer', $5, $5) RETURNING id`,
    [orderId, `Returned: ${reasonKey}`, reasonKey, `RMA-${String(n).padStart(6, "0")}`, daysAgo(4)],
  );
  await client.query(
    "INSERT INTO return_request_lines (org_id, return_request_id, merchant_order_line_id, quantity, reason_key) VALUES ($1, $2, $3, $4, $5)",
    [orgId, req.id, lineId, qty, reasonKey],
  );
}

test("lifecycle pages: stage table shows evidence; EOL product offers the request form", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const world = await seedWorld(c, orgId, "pg-lc");
    await c.query(
      `INSERT INTO bi_lifecycle_stages (org_id, store_id, product_id, stage, evidence)
       VALUES ($1, $2, $3, 'end_of_life', $4::jsonb)`,
      [orgId, world.storeId, world.productId, JSON.stringify({ rule: "eol_declining_low_quality", velocityRecent: 0, velocityEarlier: 0, qualityScore: 30 })],
    );
    return world;
  });
  const page = await runAsOrg(orgId, (c) => lifecyclePage(c, orgId, emptyUrl()));
  assert.equal(page.status, 200);
  assert.match(page.html, /Product Lifecycle/);
  assert.match(page.html, /pg-lc Product/);
  assert.match(page.html, /end_of_life/);
  assert.match(page.html, /eol_declining_low_quality/, "the evidence rule is shown, not just the stage");
  assert.match(page.html, /Request an end-of-life action/);
  assert.match(page.html, /name="reason"/);
});

test("lifecycle pages: request -> approve -> execute archives the product (owner)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const world = await seedWorld(c, orgId, "pg-lc2");
    await c.query(
      `INSERT INTO bi_lifecycle_stages (org_id, store_id, product_id, stage, evidence)
       VALUES ($1, $2, $3, 'end_of_life', '{}'::jsonb)`,
      [orgId, world.storeId, world.productId],
    );
    return world;
  });
  const requested = await runAsOrg(orgId, (c) => lifecycleActionRequestRoute(c, orgId, {
    form: new Map([["store_id", ids.storeId], ["product_id", ids.productId], ["action", "delist"], ["reason", "dead stock"]]),
    memberId: ids.ownerId, traceId: "test-trace",
  }));
  assert.equal(requested.status, 303);
  assert.equal(requested.redirect, "/admin/bi/lifecycle");
  const [action] = await runAsOrg(orgId, (c) => c.query("SELECT * FROM bi_lifecycle_actions WHERE org_id = $1", [orgId]).then((r) => r.rows));
  assert.equal(action.status, "requested");
  const decided = await runAsOrg(orgId, (c) => lifecycleActionDecideRoute(c, orgId, { actionId: action.id, decision: "approved", memberId: ids.ownerId, traceId: "test-trace" }));
  assert.equal(decided.status, 303);
  const executed = await runAsOrg(orgId, (c) => lifecycleActionExecuteRoute(c, orgId, { actionId: action.id, memberId: ids.ownerId, traceId: "test-trace" }));
  assert.equal(executed.status, 303);
  const { rows: [{ status }] } = await runAsOrg(orgId, (c) => c.query("SELECT status FROM products WHERE id = $1", [ids.productId]));
  assert.equal(status, "archived");
});

test("lifecycle pages: liquidate execution is refused on the page, honestly", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const world = await seedWorld(c, orgId, "pg-lc3");
    await c.query(
      `INSERT INTO bi_lifecycle_stages (org_id, store_id, product_id, stage, evidence)
       VALUES ($1, $2, $3, 'end_of_life', '{}'::jsonb)`,
      [orgId, world.storeId, world.productId],
    );
    const { action, approvalId } = await requestLifecycleAction(c, orgId, { storeId: world.storeId, productId: world.productId, action: "liquidate", reason: "clear it" });
    await decideLifecycleAction(c, orgId, action.id, "approved", "owner", { approvalId });
    return { ...world, actionId: action.id };
  });
  const res = await runAsOrg(orgId, (c) => lifecycleActionExecuteRoute(c, orgId, { actionId: ids.actionId, memberId: ids.ownerId, traceId: "test-trace" }));
  assert.equal(res.status, 200, "the refusal re-renders the page, it is not a redirect");
  assert.match(res.html, /no existing execution path/);
  const { rows: [{ status }] } = await runAsOrg(orgId, (c) => c.query("SELECT status FROM products WHERE id = $1", [ids.productId]));
  assert.equal(status, "active");
});

test("lifecycle pages: a member without bi.manage gets 403 on every POST and nothing is written", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const world = await seedWorld(c, orgId, "pg-lc4");
    await c.query(
      `INSERT INTO bi_lifecycle_stages (org_id, store_id, product_id, stage, evidence)
       VALUES ($1, $2, $3, 'end_of_life', '{}'::jsonb)`,
      [orgId, world.storeId, world.productId],
    );
    return world;
  });
  const denied = await runAsOrg(orgId, (c) => lifecycleActionRequestRoute(c, orgId, {
    form: new Map([["store_id", ids.storeId], ["product_id", ids.productId], ["action", "delist"], ["reason", "nope"]]),
    memberId: ids.memberId, traceId: "test-trace",
  }));
  assert.equal(denied.status, 403);
  const deniedNull = await runAsOrg(orgId, (c) => lifecycleActionRequestRoute(c, orgId, {
    form: new Map([["store_id", ids.storeId], ["product_id", ids.productId], ["action", "delist"], ["reason", "nope"]]),
    memberId: null, traceId: "test-trace",
  }));
  assert.equal(deniedNull.status, 403, "a null member fails closed");
  const { rows: [{ n }] } = await runAsOrg(orgId, (c) => c.query("SELECT COUNT(*)::int AS n FROM bi_lifecycle_actions WHERE org_id = $1", [orgId]));
  assert.equal(n, 0, "the refused writes wrote nothing");
});

test("lifecycle pages: cancel route cancels an approved action", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const world = await seedWorld(c, orgId, "pg-lc5");
    await c.query(
      `INSERT INTO bi_lifecycle_stages (org_id, store_id, product_id, stage, evidence)
       VALUES ($1, $2, $3, 'end_of_life', '{}'::jsonb)`,
      [orgId, world.storeId, world.productId],
    );
    const { action, approvalId } = await requestLifecycleAction(c, orgId, { storeId: world.storeId, productId: world.productId, action: "delist", reason: "maybe" });
    await decideLifecycleAction(c, orgId, action.id, "approved", "owner", { approvalId });
    return { ...world, actionId: action.id };
  });
  const res = await runAsOrg(orgId, (c) => lifecycleActionCancelRoute(c, orgId, { actionId: ids.actionId, memberId: ids.ownerId, traceId: "test-trace" }));
  assert.equal(res.status, 303);
  const { rows: [{ status }] } = await runAsOrg(orgId, (c) => c.query("SELECT status FROM bi_lifecycle_actions WHERE id = $1", [ids.actionId]));
  assert.equal(status, "cancelled");
});

test("returns pages: rates table + recommendations with accept/dismiss/implement", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await runAsOrg(orgId, async (c) => {
    const world = await seedWorld(c, orgId, "pg-rp");
    const orders = [];
    for (let i = 0; i < 10; i++) orders.push(await seedOrder(c, orgId, world.storeId, world.variantId, world.quoteId, 1));
    await seedReturn(c, orgId, orders[0].orderId, orders[0].lineId, "size_fit", 1);
    await seedReturn(c, orgId, orders[1].orderId, orders[1].lineId, "size_fit", 1);
    await generatePreventionRecommendations(c, orgId, { storeId: world.storeId, now: NOW });
    return world;
  });
  const page = await runAsOrg(orgId, (c) => returnsPreventionPage(c, orgId, { searchParams: new URLSearchParams([["store", ids.storeId]]) }));
  assert.equal(page.status, 200);
  assert.match(page.html, /Returns Prevention/);
  assert.match(page.html, /size_fit/);
  assert.match(page.html, /20\.0%/);
  assert.match(page.html, /Link the published size chart/);
  assert.match(page.html, /Accept/);
  const [rec] = await runAsOrg(orgId, (c) => listRecommendations(c, orgId, { storeId: ids.storeId, productId: ids.productId }));
  const accepted = await runAsOrg(orgId, (c) => recommendationDecideRoute(c, orgId, { recommendationId: rec.id, decision: "accept", memberId: ids.ownerId, traceId: "test-trace" }));
  assert.equal(accepted.status, 303);
  const implemented = await runAsOrg(orgId, (c) => recommendationDecideRoute(c, orgId, { recommendationId: rec.id, decision: "implement", memberId: ids.ownerId, traceId: "test-trace" }));
  assert.equal(implemented.status, 303);
  const [kept] = await runAsOrg(orgId, (c) => listRecommendations(c, orgId, { storeId: ids.storeId, productId: ids.productId }));
  assert.equal(kept.status, "implemented");
  const denied = await runAsOrg(orgId, (c) => recommendationDecideRoute(c, orgId, { recommendationId: rec.id, decision: "dismiss", memberId: ids.memberId, traceId: "test-trace" }));
  assert.equal(denied.status, 403);
});
