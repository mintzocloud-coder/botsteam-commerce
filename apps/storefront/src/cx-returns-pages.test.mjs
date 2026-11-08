// Real-Postgres tests for the Wave 0062 returns admin pages +
// customer /returns page.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_cx_a npx node --test apps/storefront/src/cx-returns-pages.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
//
// NOTE on scope: the admin dispatch (handleAdmin in admin.mjs)
// and the GET /returns route (server.mjs) are wired by the
// integrator — this file does not edit either. So these tests
// drive the exported page + route functions directly with a real
// org-scoped client, exactly as handleAdmin would after its
// session + CSRF checks. The no-session case is covered at the
// route layer (memberId null -> 403, write never runs); the
// CSRF gate itself lives in handleAdmin and is already covered
// by the BI pages tests for the routes wired through it.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { requirePermission } from "../../../packages/commerce-core/src/rbac.mjs";
import { getOrSeedReturnReasons, createReturnRequest } from "../../../packages/commerce-core/src/cx-returns.mjs";
import {
  returnsQueuePage,
  returnDetailPage,
  returnReasonsPage,
  returnActionRoute,
  addReturnReasonRoute,
  toggleReturnReasonRoute,
  customerReturnsPage,
} from "./cx-returns-pages.mjs";

let ctx;
let orgId;
let storeId;
let customerId;
let ownerId;
let memberId;
let returnId;
let lineId;
let rmaNumber;

const url = (path) => new URL(`http://cx-returns.example.test${path}`);

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "cx-returns-pages-org", "CX Returns Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'cx-returns-pages-brand', 'CX Returns Pages Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "cx-returns-pages-store", "CX Returns Pages Store"],
    );
    storeId = store.id;
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id",
      [orgId, "cx-returns-pages@example.test", "CX Returns Pages Customer"],
    );
    customerId = customer.id;
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "cx-returns-pages-widget", "CX Returns Pages Widget"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, "CX-RETURNS-PAGES-WIDGET"],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 day') RETURNING id",
      [variant.id],
    );
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, tokenHash("cx-returns-pages-cart")],
    );
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
      [cart.id],
    );
    const { rows: [cpq] } = await c.query(
      `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
       VALUES ($1, $2, $3, 'USD', 'US', 3998, 0, 0, 0, 3998, now() + interval '1 hour', $4) RETURNING id`,
      [orgId, checkout.id, store.id, "cx-returns-pages-cpq-hash"],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, customer_id)
       VALUES ($1, $2, $3, 'placed', 'USD', 0, 0, 0, $4, $5) RETURNING id`,
      [store.id, checkout.id, `ORD-cx-returns-pages-${seq.n}`, cpq.id, customer.id],
    );
    const { rows: [line] } = await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, 'USD') RETURNING id",
      [order.id, variant.id, quote.id],
    );
    lineId = line.id;
    await getOrSeedReturnReasons(c, orgId);
    const request = await createReturnRequest(c, orgId, order.id, "One widget is defective", {
      reasonKey: "defective",
      lines: [{ merchantOrderLineId: line.id, quantity: 1, reasonKey: "defective" }],
    });
    returnId = request.id;
    rmaNumber = request.rmaNumber;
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

test("returns pages: queue, detail and reasons render for the owner", { skip: !hasDb && skipReason }, async () => {
  const queue = await asOrgClient((c) => returnsQueuePage(c, orgId, url("/admin/cx/returns")));
  assert.equal(queue.status, 200, "the queue page renders");
  assert.match(queue.html, /Returns/);
  assert.match(queue.html, new RegExp(rmaNumber), "the seeded return's RMA is shown");
  assert.match(queue.html, /defective/, "the reason is shown");
  assert.match(queue.html, /cx-returns-pages@example\.test/, "the customer is shown");
  assert.match(queue.html, /Return reasons/, "the queue links the reasons page");
  assert.match(queue.html, /No refund recorded|Refunds/, "the queue is honest that it records no money");

  const detail = await asOrgClient((c) => returnDetailPage(c, orgId, returnId, url(`/admin/cx/returns/${returnId}`)));
  assert.equal(detail.status, 200, "the detail page renders");
  assert.match(detail.html, new RegExp(rmaNumber));
  assert.match(detail.html, /CX Returns Pages Widget/, "the returned line's product is shown");
  assert.match(detail.html, /Whole-order return|Returned/, "the line breakdown is shown");
  assert.match(detail.html, /Approve/, "the requested return offers Approve");
  assert.match(detail.html, /Reject/, "the requested return offers Reject");

  const reasons = await asOrgClient((c) => returnReasonsPage(c, orgId, url("/admin/cx/returns/reasons")));
  assert.equal(reasons.status, 200, "the reasons page renders");
  assert.match(reasons.html, /Defective/);
  assert.match(reasons.html, /Wrong item/);
  assert.match(reasons.html, /Size \/ fit/);
  assert.match(reasons.html, /Add a reason/);
});

test("returns pages: approve, receive and complete POSTs work through the page actions", { skip: !hasDb && skipReason }, async () => {
  const approved = await asOrgClient((c) => returnActionRoute(c, orgId, { returnId, action: "approve", memberId: ownerId, traceId: null }));
  assert.equal(approved.status, 303, "approve redirects");
  assert.match(approved.redirect, new RegExp(`/admin/cx/returns/${returnId}`), "approve redirects to the detail page");
  const mid = await asOrgClient(async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM return_requests WHERE id = $1", [returnId]);
    return row.status;
  });
  assert.equal(mid, "approved", "the return is approved");
  const detail = await asOrgClient((c) => returnDetailPage(c, orgId, returnId, url(`/admin/cx/returns/${returnId}`)));
  assert.match(detail.html, /Receive/, "an approved return offers Receive");
  assert.doesNotMatch(detail.html, /Approve/, "an approved return no longer offers Approve");

  const received = await asOrgClient((c) => returnActionRoute(c, orgId, { returnId, action: "receive", memberId: ownerId, traceId: null }));
  assert.equal(received.status, 303, "receive redirects");
  const completed = await asOrgClient((c) => returnActionRoute(c, orgId, { returnId, action: "complete", memberId: ownerId, traceId: null }));
  assert.equal(completed.status, 303, "complete redirects");
  const end = await asOrgClient(async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM return_requests WHERE id = $1", [returnId]);
    return row.status;
  });
  assert.equal(end, "completed", "the return is completed");
  const audit = await asOrgClient(async (c) => {
    const { rows } = await c.query(
      "SELECT action FROM audit_events WHERE org_id = $1 AND entity_type = 'return_requests' AND entity_id = $2 ORDER BY created_at",
      [orgId, returnId],
    );
    return rows.map((r) => r.action);
  });
  assert.deepEqual(audit, ["cx_return_approve", "cx_return_receive", "cx_return_complete"], "each transition is audited");
});

test("returns pages: an illegal transition through the page action is refused, not written", { skip: !hasDb && skipReason }, async () => {
  // The seeded return is now completed (previous test): approve is illegal from completed.
  const res = await asOrgClient((c) => returnActionRoute(c, orgId, { returnId, action: "approve", memberId: ownerId, traceId: null }));
  assert.equal(res.status, 200, "an illegal transition re-renders the detail page with an error");
  assert.match(res.html, /cannot move from completed to approved/, "the error names the from/to states");
  const status = await asOrgClient(async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM return_requests WHERE id = $1", [returnId]);
    return row.status;
  });
  assert.equal(status, "completed", "the refused transition wrote nothing");
});

test("returns pages: reject works on a fresh return; add + toggle reason work", { skip: !hasDb && skipReason }, async () => {
  let secondId;
  await asOrgClient(async (c) => {
    const { rows: [order] } = await c.query(
      "SELECT id FROM merchant_orders WHERE customer_id = $1 LIMIT 1", [customerId],
    );
    // A second order is needed: the first order's return is completed,
    // so a fresh return on it is allowed — but use a new order to keep
    // the reject path independent of the completed one.
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [storeId, tokenHash("cx-returns-pages-cart-2")],
    );
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
      [cart.id],
    );
    const { rows: [cpq] } = await c.query(
      `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
       VALUES ($1, $2, $3, 'USD', 'US', 1999, 0, 0, 0, 1999, now() + interval '1 hour', $4) RETURNING id`,
      [orgId, checkout.id, storeId, "cx-returns-pages-cpq-2"],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order2] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, customer_id)
       VALUES ($1, $2, $3, 'placed', 'USD', 0, 0, 0, $4, $5) RETURNING id`,
      [storeId, checkout.id, `ORD-cx-returns-pages-2-${seq.n}`, cpq.id, customerId],
    );
    const { rows: [variant] } = await c.query("SELECT id FROM product_variants WHERE sku = 'CX-RETURNS-PAGES-WIDGET'");
    const { rows: [quote] } = await c.query("SELECT id FROM price_quotes WHERE variant_id = $1", [variant.id]);
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')",
      [order2.id, variant.id, quote.id],
    );
    const request = await createReturnRequest(c, orgId, order2.id, "Changed my mind", { reasonKey: "changed_mind" });
    secondId = request.id;
    void order;
  });
  const rejected = await asOrgClient((c) => returnActionRoute(c, orgId, { returnId: secondId, action: "reject", memberId: ownerId, traceId: null }));
  assert.equal(rejected.status, 303, "reject redirects");
  const status = await asOrgClient(async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM return_requests WHERE id = $1", [secondId]);
    return row.status;
  });
  assert.equal(status, "rejected", "the second return is rejected");

  const added = await asOrgClient((c) => addReturnReasonRoute(c, orgId, {
    form: new URLSearchParams({ reason_key: "wrong_colour", label: "Wrong colour" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(added.status, 303, "adding a reason redirects");
  assert.equal(added.redirect, "/admin/cx/returns/reasons");
  const dup = await asOrgClient((c) => addReturnReasonRoute(c, orgId, {
    form: new URLSearchParams({ reason_key: "wrong_colour", label: "Wrong colour again" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(dup.status, 200, "a duplicate reason re-renders the reasons page with an error");
  assert.match(dup.html, /already exists/, "the duplicate error is shown");

  const toggled = await asOrgClient((c) => toggleReturnReasonRoute(c, orgId, {
    form: new URLSearchParams({ reason_key: "wrong_colour", enabled: "0" }),
    memberId: ownerId, traceId: null,
  }));
  assert.equal(toggled.status, 303, "toggling a reason redirects");
  const enabled = await asOrgClient(async (c) => {
    const { rows: [row] } = await c.query("SELECT enabled FROM cx_return_reasons WHERE org_id = $1 AND reason_key = 'wrong_colour'", [orgId]);
    return row.enabled;
  });
  assert.equal(enabled, false, "the reason is disabled");
});

test("returns pages: a member without cx.returns.manage gets permission_denied and nothing is written", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    asOrgClient((c) => requirePermission(c, orgId, memberId, "cx.returns.manage")),
    (err) => err.code === "permission_denied",
    "requirePermission throws permission_denied for the unprivileged member",
  );
  const denied = [
    await asOrgClient((c) => returnActionRoute(c, orgId, { returnId, action: "cancel", memberId, traceId: null })),
    await asOrgClient((c) => addReturnReasonRoute(c, orgId, { form: new URLSearchParams({ reason_key: "should_not_exist", label: "Nope" }), memberId, traceId: null })),
    await asOrgClient((c) => toggleReturnReasonRoute(c, orgId, { form: new URLSearchParams({ reason_key: "defective", enabled: "0" }), memberId, traceId: null })),
  ];
  for (const res of denied) assert.equal(res.status, 403, "an unprivileged member is refused");
  const untouched = await asOrgClient(async (c) => {
    const { rows: [ret] } = await c.query("SELECT status FROM return_requests WHERE id = $1", [returnId]);
    const { rows: [bad] } = await c.query("SELECT COUNT(*)::int AS n FROM cx_return_reasons WHERE org_id = $1 AND reason_key = 'should_not_exist'", [orgId]);
    const { rows: [def] } = await c.query("SELECT enabled FROM cx_return_reasons WHERE org_id = $1 AND reason_key = 'defective'", [orgId]);
    return { status: ret.status, bad: bad.n, defectiveEnabled: def.enabled };
  });
  assert.equal(untouched.status, "completed", "the refused cancel wrote nothing");
  assert.equal(untouched.bad, 0, "the refused add wrote nothing");
  assert.equal(untouched.defectiveEnabled, true, "the refused toggle wrote nothing");
});

test("returns pages: a POST with no member (no session) fails closed with 403", { skip: !hasDb && skipReason }, async () => {
  const res = await asOrgClient((c) => returnActionRoute(c, orgId, { returnId, action: "cancel", memberId: null, traceId: null }));
  assert.equal(res.status, 403, "a write with no session member is forbidden");
  const status = await asOrgClient(async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM return_requests WHERE id = $1", [returnId]);
    return row.status;
  });
  assert.equal(status, "completed", "the no-session write changed nothing");
});

test("customer /returns page: the signed-in customer sees only their own returns", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => customerReturnsPage(c, storeId, customerId));
  assert.equal(page.status, 200, "the customer returns page renders");
  assert.match(page.html, /My returns/);
  assert.match(page.html, new RegExp(rmaNumber), "the customer's RMA is listed");
  assert.match(page.html, /completed/, "the return status is shown");
  assert.match(page.html, new RegExp(`/account/orders/`), "each return links its order");
  const other = await asOrgClient((c) => customerReturnsPage(c, storeId, randomUUID()));
  assert.equal(other.status, 200);
  assert.match(other.html, /no returns yet/, "another customer sees none of these returns");
  void lineId;
});
