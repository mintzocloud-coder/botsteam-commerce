// Real-Postgres tests for the Wave 0066 DSAR engine
// (reliability-dsar.mjs).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66d node --test packages/commerce-core/src/reliability-dsar.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  createDsarRequest,
  startDsar,
  buildDsarExport,
  fulfillDsar,
  rejectDsar,
  eraseCustomerData,
  listDsarRequests,
} from "./reliability-dsar.mjs";

let ctx;
let orgId;
let storeId;
let customerId;
let customerEmail;
let otherCustomerId;

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  customerEmail = `dsar-${randomUUID().slice(0, 8)}@example.test`;
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "reliability-dsar-org", "Reliability DSAR Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'dsar-brand', 'DSAR Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', 'active') RETURNING id",
      [orgId, brand.id, "dsar-store", "DSAR Store"],
    );
    storeId = store.id;
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, phone) VALUES ($1, $2, 'Dana Subject', '+1-555-0100') RETURNING id",
      [orgId, customerEmail],
    );
    customerId = customer.id;
    const { rows: [other] } = await c.query(
      "INSERT INTO customers (org_id, email, name) VALUES ($1, $2, 'Other Person') RETURNING id",
      [orgId, `other-${randomUUID().slice(0, 8)}@example.test`],
    );
    otherCustomerId = other.id;
    // One real order chain (cart -> checkout -> order) + one
    // approved review, so the export has real review rows.
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "dsar-widget", "DSAR Widget"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 10000, 'USD', 'active') RETURNING id",
      [product.id, "DSAR-WIDGET"],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 10000, 'USD', now(), now() + interval '1 day') RETURNING id",
      [variant.id],
    );
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, tokenHash("dsar-cart")],
    );
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
    const { rows: [cpq] } = await c.query(
      `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
       VALUES ($1, $2, $3, 'USD', 'US', 10000, 0, 0, 0, 10000, now() + interval '1 hour', $4) RETURNING id`,
      [orgId, checkout.id, store.id, tokenHash("dsar-cpq")],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id)
       VALUES ($1, $2, $3, 'placed', 'USD', 0, 0, 0, $4) RETURNING id`,
      [store.id, checkout.id, `ORD-dsar-${seq.n}`, cpq.id],
    );
    await c.query("UPDATE merchant_orders SET status = 'paid' WHERE id = $1", [order.id]);
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 10000, 'USD')",
      [order.id, variant.id, quote.id],
    );
    await c.query(
      "INSERT INTO reviews (org_id, store_id, product_id, customer_id, order_id, rating, title, body, status) VALUES ($1, $2, $3, $4, $5, 5, 'Great widget', 'It works well.', 'approved')",
      [orgId, store.id, product.id, customer.id, order.id],
    );
    // Real loyalty + store-credit rows for the same customer.
    const { rows: [account] } = await c.query(
      "INSERT INTO loyalty_accounts (org_id, store_id, customer_id, points_balance, lifetime_points) VALUES ($1, $2, $3, 40, 40) RETURNING id",
      [orgId, store.id, customer.id],
    );
    await c.query(
      "INSERT INTO loyalty_ledger (org_id, store_id, loyalty_account_id, kind, points_delta, balance_after, reason) VALUES ($1, $2, $3, 'earn', 40, 40, 'order')",
      [orgId, store.id, account.id],
    );
    await c.query(
      "INSERT INTO store_credit_ledger (org_id, store_id, customer_id, kind, amount_minor, balance_after, source) VALUES ($1, $2, $3, 'grant', 500, 500, 'manual')",
      [orgId, store.id, customer.id],
    );
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);
const codeIs = (code) => (err) => err.code === code;

test("dsar: create validates type, email and customer", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    asOrgClient((c) => createDsarRequest(c, orgId, { customerId, requesterEmail: customerEmail, type: "portability" })),
    codeIs("dsar_bad_type"),
  );
  await assert.rejects(
    asOrgClient((c) => createDsarRequest(c, orgId, { customerId, requesterEmail: "not-an-email", type: "access" })),
    codeIs("dsar_bad_email"),
  );
  await assert.rejects(
    asOrgClient((c) => createDsarRequest(c, orgId, { customerId: randomUUID(), requesterEmail: customerEmail, type: "access" })),
    codeIs("dsar_customer_not_found"),
  );
  const created = await asOrgClient((c) => createDsarRequest(c, orgId, { customerId, requesterEmail: customerEmail, type: "access" }));
  assert.equal(created.status, "received");
  assert.equal(created.type, "access");
  // Fulfill refuses a request that was never started.
  await assert.rejects(
    asOrgClient((c) => fulfillDsar(c, orgId, created.id)),
    codeIs("dsar_not_in_progress"),
  );
  await asOrgClient((c) => rejectDsar(c, orgId, created.id, { reason: "test cleanup" }));
});

test("dsar: create -> start -> export (real rows only) -> fulfill stores the summary, export is returned", { skip: !hasDb && skipReason }, async () => {
  const created = await asOrgClient((c) => createDsarRequest(c, orgId, { customerId, requesterEmail: customerEmail, type: "access" }));
  const started = await asOrgClient((c) => startDsar(c, orgId, created.id));
  assert.equal(started.status, "in_progress");
  const exportJson = await asOrgClient((c) => buildDsarExport(c, orgId, customerId));
  assert.equal(exportJson.customer.email, customerEmail);
  assert.equal(exportJson.customer.name, "Dana Subject");
  assert.equal(exportJson.reviews.length, 1, "the real review is in the export");
  assert.equal(exportJson.reviews[0].rating, 5);
  assert.equal(exportJson.loyalty.accounts.length, 1);
  assert.equal(exportJson.loyalty.accounts[0].pointsBalance ?? exportJson.loyalty.accounts[0].points_balance, 40);
  assert.equal(exportJson.loyalty.ledger.length, 1);
  assert.equal(exportJson.credit.length, 1);
  assert.equal(Number(exportJson.credit[0].amount_minor), 500);
  assert.deepEqual(exportJson.orders, [], "orders cannot be attributed — merchant_orders has no customer_id");
  assert.deepEqual(exportJson.consent, [], "consent is keyed by visitor token, not by customer");
  assert.ok(exportJson.notes.length >= 2, "both unattributable sources are explained in notes");
  const { dsar, export: returned } = await asOrgClient((c) => fulfillDsar(c, orgId, created.id));
  assert.equal(dsar.status, "fulfilled");
  assert.ok(dsar.fulfilledAt);
  assert.deepEqual(returned.customer, exportJson.customer);
  assert.deepEqual(dsar.summary.keys, ["customer", "orders", "reviews", "loyalty", "credit", "consent"]);
  assert.equal(dsar.summary.counts.reviews, 1);
  assert.equal(dsar.summary.counts.loyaltyAccounts, 1);
  assert.equal(dsar.summary.counts.creditEntries, 1);
  assert.ok(dsar.summary.exportedAt, "only the summary is stored — the export itself is returned, never stored");
  // The stored row holds the summary, not the export.
  const stored = await asOrgClient((c) => c.query("SELECT summary FROM reliability_dsar_requests WHERE id = $1", [created.id]));
  assert.equal(stored.rows[0].summary.customer, undefined, "no customer PII is stored in the summary");
});

test("dsar: reject needs a reason; a rejected request stays rejected", { skip: !hasDb && skipReason }, async () => {
  const created = await asOrgClient((c) => createDsarRequest(c, orgId, { customerId: otherCustomerId, requesterEmail: "other@example.test", type: "access" }));
  await assert.rejects(
    asOrgClient((c) => rejectDsar(c, orgId, created.id, { reason: "   " })),
    codeIs("dsar_reason_required"),
  );
  const rejected = await asOrgClient((c) => rejectDsar(c, orgId, created.id, { reason: "duplicate of an earlier request" }));
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.rejectionReason, "duplicate of an earlier request");
  await assert.rejects(
    asOrgClient((c) => startDsar(c, orgId, created.id)),
    (err) => err.code === "invalid_transition",
    "a rejected request cannot be started",
  );
  const listed = await asOrgClient((c) => listDsarRequests(c, orgId, { status: "rejected" }));
  assert.ok(listed.some((r) => r.id === created.id));
});

test("dsar: erasure anonymizes PII and keeps the unique email valid", { skip: !hasDb && skipReason }, async () => {
  const created = await asOrgClient((c) => createDsarRequest(c, orgId, { customerId, requesterEmail: customerEmail, type: "erasure" }));
  // Erasing an access request is refused; erasing before start is refused.
  const access = await asOrgClient((c) => createDsarRequest(c, orgId, { customerId: otherCustomerId, requesterEmail: "other@example.test", type: "access" }));
  await asOrgClient((c) => startDsar(c, orgId, access.id));
  await assert.rejects(
    asOrgClient((c) => eraseCustomerData(c, orgId, access.id)),
    codeIs("dsar_not_erasure"),
  );
  await assert.rejects(
    asOrgClient((c) => eraseCustomerData(c, orgId, created.id)),
    codeIs("dsar_not_in_progress"),
  );
  await asOrgClient((c) => startDsar(c, orgId, created.id));
  const { dsar, anonymizedFields } = await asOrgClient((c) => eraseCustomerData(c, orgId, created.id));
  assert.deepEqual(anonymizedFields, ["name", "phone", "email"]);
  assert.equal(dsar.summary.anonymized.customerId, customerId);
  const after = await asOrgClient((c) => c.query("SELECT email, name, phone FROM customers WHERE id = $1", [customerId]));
  assert.equal(after.rows[0].email, `erased-${customerId}@invalid`);
  assert.equal(after.rows[0].name, null);
  assert.equal(after.rows[0].phone, null);
  // The freed email can be used again — uniqueness still holds.
  const { rows: [reused] } = await asOrgClient((c) =>
    c.query("INSERT INTO customers (org_id, email, name) VALUES ($1, $2, 'Dana Again') RETURNING id", [orgId, customerEmail]),
  );
  assert.ok(reused.id);
  // And the erasure request itself can still be fulfilled (the
  // customer row still exists, now anonymized).
  const { dsar: fulfilled, export: exportJson } = await asOrgClient((c) => fulfillDsar(c, orgId, created.id));
  assert.equal(fulfilled.status, "fulfilled");
  assert.equal(exportJson.customer.email, `erased-${customerId}@invalid`);
  assert.equal(fulfilled.summary.anonymized.customerId, customerId, "the erasure record survives fulfillment");
});
