// Real-Postgres tests for the Wave 0062 returns engine.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_cx_a npx node --test packages/commerce-core/src/cx-returns.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  getOrSeedReturnReasons,
  listReturnReasons,
  addReturnReason,
  setReturnReasonEnabled,
  createReturnRequest,
  transitionReturn,
  listReturns,
  getReturn,
  getReturnRates,
  mintRmaNumber,
  RETURN_REASONS,
} from "./cx-returns.mjs";

let ctx;
const orgA = randomUUID();
let storeA;
let customerA;
let orderA;
let lineA;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  await runAsOrg(orgA, async (c) => {
    const seeded = await seedOrgStore(c, orgA, "cx-returns-a");
    storeA = seeded.storeId;
    customerA = seeded.customerId;
    const v = await seedVariant(c, storeA, seeded.brandId, "cx-returns-a-v1", 2000);
    orderA = await seedOrder(c, { orgId: orgA, storeId: storeA, customerId: customerA, slug: "cx-returns-a-o1", variantId: v.variantId, quoteId: v.quoteId, qty: 3, unitPrice: 2000 });
    lineA = orderA.lineId;
  });
});

function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

async function seedOrgStore(client, orgId, slug, currency = "USD") {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query(
    "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}-brand`, `${slug} Brand`],
  );
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, 'US') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`, currency],
  );
  const { rows: [customer] } = await client.query(
    "INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}@example.test`, `${slug} Customer`],
  );
  return { brandId: brand.id, storeId: store.id, customerId: customer.id };
}

async function seedVariant(client, storeId, brandId, slug, priceMinor, currency = "USD") {
  const { rows: [product] } = await client.query(
    "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
    [storeId, brandId, `${slug}-product`, `${slug} Product`],
  );
  const { rows: [variant] } = await client.query(
    "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
    [product.id, `${slug}-SKU`, priceMinor, currency],
  );
  const { rows: [quote] } = await client.query(
    "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, $3, now(), now() + interval '1 day') RETURNING id",
    [variant.id, priceMinor, currency],
  );
  return { productId: product.id, variantId: variant.id, quoteId: quote.id };
}

async function seedOrder(client, { orgId, storeId, customerId, slug, variantId, quoteId, qty, unitPrice, currency = "USD" }) {
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, now() + interval '1 day') RETURNING id",
    [storeId, tokenHash(`${slug}-cart`), currency],
  );
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, $2, now() + interval '1 hour') RETURNING id",
    [cart.id, currency],
  );
  const totalMinor = qty * unitPrice;
  const { rows: [cpq] } = await client.query(
    `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
     VALUES ($1, $2, $3, $4, 'US', $5, 0, 0, 0, $5, now() + interval '1 hour', $6) RETURNING id`,
    [orgId, checkout.id, storeId, currency, totalMinor, tokenHash(`${slug}-cpq`)],
  );
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id, customer_id)
     VALUES ($1, $2, $3, 'placed', $4, 0, 0, 0, $5, $6) RETURNING id`,
    [storeId, checkout.id, `ORD-${slug}-${seq.n}`, currency, cpq.id, customerId],
  );
  const { rows: [line] } = await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
    [order.id, variantId, quoteId, qty, unitPrice, currency],
  );
  return { orderId: order.id, lineId: line.id, totalMinor };
}

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

test("taxonomy seeding is idempotent and returns the 8 canonical reasons in order", { skip: !hasDb && skipReason }, async () => {
  const first = await runAsOrg(orgA, (c) => getOrSeedReturnReasons(c, orgA));
  assert.equal(first.length, 8, "eight canonical reasons");
  assert.deepEqual(first.map((r) => r.reasonKey), RETURN_REASONS.map((r) => r.reasonKey), "canonical order");
  assert.deepEqual(first.map((r) => r.label), ["Defective", "Wrong item", "Size / fit", "Not as described", "Late delivery", "Changed my mind", "Damaged in transit", "Other"]);
  assert.ok(first.every((r) => r.enabled), "all enabled on seed");
  const second = await runAsOrg(orgA, (c) => getOrSeedReturnReasons(c, orgA));
  assert.equal(second.length, 8, "re-seeding inserts nothing");
  const count = await runAsOrg(orgA, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM cx_return_reasons WHERE org_id = $1", [orgA]);
    return row.n;
  });
  assert.equal(count, 8, "still exactly 8 rows");
});

test("owner taxonomy: add a reason, duplicate key refused, toggle works, bad keys refused", { skip: !hasDb && skipReason }, async () => {
  const added = await runAsOrg(orgA, (c) => addReturnReason(c, orgA, { reasonKey: "wrong_colour", label: "Wrong colour" }));
  assert.equal(added.reasonKey, "wrong_colour");
  assert.equal(added.enabled, true);
  await assert.rejects(
    runAsOrg(orgA, (c) => addReturnReason(c, orgA, { reasonKey: "wrong_colour", label: "Wrong colour again" })),
    (err) => err.code === "return_reason_exists",
    "duplicate key is a coded error",
  );
  await assert.rejects(
    runAsOrg(orgA, (c) => addReturnReason(c, orgA, { reasonKey: "Wrong Colour", label: "Bad key" })),
    (err) => err.code === "invalid_return_reason",
    "non-snake keys are refused",
  );
  await assert.rejects(
    runAsOrg(orgA, (c) => addReturnReason(c, orgA, { reasonKey: "defective", label: "Dup canonical" })),
    (err) => err.code === "return_reason_exists",
    "a canonical key cannot be re-added",
  );
  const disabled = await runAsOrg(orgA, (c) => setReturnReasonEnabled(c, orgA, "wrong_colour", false));
  assert.equal(disabled.enabled, false);
  const all = await runAsOrg(orgA, (c) => listReturnReasons(c, orgA));
  assert.equal(all.length, 9, "the custom reason is listed alongside the canonical 8");
  assert.equal(all.find((r) => r.reasonKey === "wrong_colour").enabled, false);
  await assert.rejects(
    runAsOrg(orgA, (c) => setReturnReasonEnabled(c, orgA, "no_such_reason", true)),
    (err) => err.code === "return_reason_not_found",
    "toggling an unknown key is a coded error",
  );
  // Re-enable so later tests see the full taxonomy.
  await runAsOrg(orgA, (c) => setReturnReasonEnabled(c, orgA, "wrong_colour", true));
});

test("unknown reason refused; RMA minted in RMA-000000 format and unique", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    runAsOrg(orgA, (c) => createReturnRequest(c, orgA, orderA.orderId, "Nope", { reasonKey: "not_a_reason" })),
    (err) => err.code === "return_reason_unknown",
    "an unknown reason key is refused",
  );
  const first = await runAsOrg(orgA, (c) => createReturnRequest(c, orgA, orderA.orderId, "Arrived broken", { reasonKey: "defective" }));
  assert.match(first.rmaNumber, /^RMA-\d{6}$/, "RMA is RMA- + six digits");
  assert.equal(first.status, "requested");
  assert.equal(first.reasonKey, "defective");
  // A second RMA from the sequence is strictly greater (the
  // sequence is shared across files in this DB, so no exact value
  // is asserted — only format and uniqueness).
  const secondRma = await runAsOrg(orgA, (c) => mintRmaNumber(c));
  assert.match(secondRma, /^RMA-\d{6}$/);
  assert.notEqual(secondRma, first.rmaNumber, "two minted RMAs differ");
  assert.ok(secondRma > first.rmaNumber, "sequence increases");
});

test("second open return still blocked", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    runAsOrg(orgA, (c) => createReturnRequest(c, orgA, orderA.orderId, "Changed my mind", { reasonKey: "changed_mind" })),
    (err) => err.code === "return_already_open",
    "the requested return from the previous test still blocks a second one",
  );
});

test("per-line quantities validated: over-quantity refused, foreign line refused, valid partial return recorded", { skip: !hasDb && skipReason }, async () => {
  const orgB = randomUUID();
  let orderB;
  let lineB;
  let foreignLine;
  await runAsOrg(orgB, async (c) => {
    const seeded = await seedOrgStore(c, orgB, "cx-returns-b");
    const v = await seedVariant(c, seeded.storeId, seeded.brandId, "cx-returns-b-v1", 1500);
    orderB = await seedOrder(c, { orgId: orgB, storeId: seeded.storeId, customerId: seeded.customerId, slug: "cx-returns-b-o1", variantId: v.variantId, quoteId: v.quoteId, qty: 2, unitPrice: 1500 });
    lineB = orderB.lineId;
    foreignLine = lineA; // belongs to orgA's order, not this order
    await getOrSeedReturnReasons(c, orgB);
  });
  await assert.rejects(
    runAsOrg(orgB, (c) => createReturnRequest(c, orgB, orderB.orderId, "Too many", {
      reasonKey: "defective",
      lines: [{ merchantOrderLineId: lineB, quantity: 3, reasonKey: "defective" }],
    })),
    (err) => err.code === "return_quantity_exceeds_ordered",
    "quantity 3 > ordered 2 is refused",
  );
  await assert.rejects(
    runAsOrg(orgB, (c) => createReturnRequest(c, orgB, orderB.orderId, "Foreign line", {
      reasonKey: "defective",
      lines: [{ merchantOrderLineId: foreignLine, quantity: 1, reasonKey: "defective" }],
    })),
    (err) => err.code === "return_line_invalid",
    "a line from another order is refused",
  );
  await assert.rejects(
    runAsOrg(orgB, (c) => createReturnRequest(c, orgB, orderB.orderId, "Zero qty", {
      reasonKey: "defective",
      lines: [{ merchantOrderLineId: lineB, quantity: 0, reasonKey: "defective" }],
    })),
    (err) => err.code === "return_line_invalid",
    "quantity 0 is refused",
  );
  const partial = await runAsOrg(orgB, (c) => createReturnRequest(c, orgB, orderB.orderId, "One of two is defective", {
    reasonKey: "defective",
    lines: [{ merchantOrderLineId: lineB, quantity: 1, reasonKey: "defective" }],
  }));
  assert.match(partial.rmaNumber, /^RMA-\d{6}$/);
  const detail = await runAsOrg(orgB, (c) => getReturn(c, orgB, partial.id));
  assert.equal(detail.lines.length, 1, "one line row recorded");
  assert.equal(detail.lines[0].quantity, 1);
  assert.equal(detail.lines[0].ordered_quantity, 2, "ordered quantity is shown alongside");
  assert.equal(detail.lines[0].reason_key, "defective");
});

test("every legal transition works; every illegal transition is refused naming from/to", { skip: !hasDb && skipReason }, async () => {
  const orgC = randomUUID();
  let orderC;
  let returnC;
  await runAsOrg(orgC, async (c) => {
    const seeded = await seedOrgStore(c, orgC, "cx-returns-c");
    const v = await seedVariant(c, seeded.storeId, seeded.brandId, "cx-returns-c-v1", 1000);
    orderC = await seedOrder(c, { orgId: orgC, storeId: seeded.storeId, customerId: seeded.customerId, slug: "cx-returns-c-o1", variantId: v.variantId, quoteId: v.quoteId, qty: 1, unitPrice: 1000 });
    await getOrSeedReturnReasons(c, orgC);
    returnC = await createReturnRequest(c, orgC, orderC.orderId, "Wrong size", { reasonKey: "size_fit" });
  });
  // requested -> completed is illegal (must go via approved/received).
  await assert.rejects(
    runAsOrg(orgC, (c) => transitionReturn(c, orgC, returnC.id, "completed")),
    (err) => err.code === "invalid_transition" && /requested/.test(err.message) && /completed/.test(err.message),
    "the illegal error names the from and to states",
  );
  // requested -> received is illegal too.
  await assert.rejects(
    runAsOrg(orgC, (c) => transitionReturn(c, orgC, returnC.id, "received")),
    (err) => err.code === "invalid_transition",
  );
  const approved = await runAsOrg(orgC, (c) => transitionReturn(c, orgC, returnC.id, "approved"));
  assert.equal(approved.status, "approved");
  // approved -> rejected is illegal (only received / cancelled).
  await assert.rejects(
    runAsOrg(orgC, (c) => transitionReturn(c, orgC, returnC.id, "rejected")),
    (err) => err.code === "invalid_transition" && /approved/.test(err.message) && /rejected/.test(err.message),
  );
  const received = await runAsOrg(orgC, (c) => transitionReturn(c, orgC, returnC.id, "received"));
  assert.equal(received.status, "received");
  // received -> approved / cancelled are illegal.
  await assert.rejects(
    runAsOrg(orgC, (c) => transitionReturn(c, orgC, returnC.id, "cancelled")),
    (err) => err.code === "invalid_transition",
  );
  const completed = await runAsOrg(orgC, (c) => transitionReturn(c, orgC, returnC.id, "completed"));
  assert.equal(completed.status, "completed");
  // Terminal: completed -> anything is illegal.
  await assert.rejects(
    runAsOrg(orgC, (c) => transitionReturn(c, orgC, returnC.id, "approved")),
    (err) => err.code === "invalid_transition" && /completed/.test(err.message),
  );
  await assert.rejects(
    runAsOrg(orgC, (c) => transitionReturn(c, orgC, returnC.id, "bogus")),
    (err) => err.code === "invalid_return_status",
    "an unknown target status is a coded error",
  );
  await assert.rejects(
    runAsOrg(orgC, (c) => transitionReturn(c, orgC, randomUUID(), "approved")),
    (err) => err.code === "return_not_found",
    "an unknown return id is a coded error",
  );

  // The other legal paths: requested -> rejected, requested ->
  // cancelled, approved -> cancelled.
  const orgD = randomUUID();
  await runAsOrg(orgD, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgD, "cx-returns-d", "cx-returns-d Org"]);
  });
  const makeRequested = async (slug) => {
    let req;
    await runAsOrg(orgD, async (c) => {
      const { rows: [brand] } = await c.query(
        "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
        [orgD, `${slug}-brand`, `${slug} Brand`],
      );
      const { rows: [store] } = await c.query(
        "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
        [orgD, brand.id, `${slug}-store`, `${slug} Store`],
      );
      const { rows: [customer] } = await c.query(
        "INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id",
        [orgD, `${slug}@example.test`, `${slug} Customer`],
      );
      const v = await seedVariant(c, store.id, brand.id, `${slug}-v1`, 1000);
      const order = await seedOrder(c, { orgId: orgD, storeId: store.id, customerId: customer.id, slug: `${slug}-o1`, variantId: v.variantId, quoteId: v.quoteId, qty: 1, unitPrice: 1000 });
      await getOrSeedReturnReasons(c, orgD);
      req = await createReturnRequest(c, orgD, order.orderId, "No longer wanted", { reasonKey: "changed_mind" });
    });
    return req;
  };
  const rejected = await makeRequested("cx-returns-d1");
  assert.equal((await runAsOrg(orgD, (c) => transitionReturn(c, orgD, rejected.id, "rejected"))).status, "rejected");
  const cancelled = await makeRequested("cx-returns-d2");
  assert.equal((await runAsOrg(orgD, (c) => transitionReturn(c, orgD, cancelled.id, "cancelled"))).status, "cancelled");
  const approvedThenCancelled = await makeRequested("cx-returns-d3");
  await runAsOrg(orgD, (c) => transitionReturn(c, orgD, approvedThenCancelled.id, "approved"));
  assert.equal((await runAsOrg(orgD, (c) => transitionReturn(c, orgD, approvedThenCancelled.id, "cancelled"))).status, "cancelled");
});

test("owner queue lists newest first with order + customer info", { skip: !hasDb && skipReason }, async () => {
  const rows = await runAsOrg(orgA, (c) => listReturns(c, orgA, {}));
  assert.ok(rows.length >= 1, "orgA has its return");
  assert.equal(rows[0].orderId, orderA.orderId);
  assert.match(rows[0].rmaNumber, /^RMA-\d{6}$/);
  assert.equal(rows[0].customerEmail, "cx-returns-a@example.test");
  const requested = await runAsOrg(orgA, (c) => listReturns(c, orgA, { status: "requested" }));
  assert.ok(requested.every((r) => r.status === "requested"), "status filter applies");
  const completed = await runAsOrg(orgA, (c) => listReturns(c, orgA, { status: "completed" }));
  assert.equal(completed.length, 0, "orgA has no completed return");
});

test("per-reason rates come from real rows, with the unrecorded bucket stated", { skip: !hasDb && skipReason }, async () => {
  const orgE = randomUUID();
  await runAsOrg(orgE, async (c) => {
    const seeded = await seedOrgStore(c, orgE, "cx-returns-e");
    await getOrSeedReturnReasons(c, orgE);
    const v = await seedVariant(c, seeded.storeId, seeded.brandId, "cx-returns-e-v1", 1000);
    // 2 defective, 1 size_fit, 1 with no reason_key at all.
    for (const [i, reasonKey] of [[1, "defective"], [2, "defective"], [3, "size_fit"], [4, null]]) {
      const order = await seedOrder(c, { orgId: orgE, storeId: seeded.storeId, customerId: seeded.customerId, slug: `cx-returns-e-o${i}`, variantId: v.variantId, quoteId: v.quoteId, qty: 1, unitPrice: 1000 });
      await createReturnRequest(c, orgE, order.orderId, `Return ${i}`, { reasonKey });
    }
  });
  const rates = await runAsOrg(orgE, (c) => getReturnRates(c, orgE, {}));
  assert.equal(rates.total, 4, "four real returns counted");
  const byKey = new Map(rates.rates.map((r) => [r.reasonKey, r]));
  assert.equal(byKey.get("defective").count, 2);
  assert.equal(byKey.get("defective").share, 0.5);
  assert.equal(byKey.get("size_fit").count, 1);
  assert.equal(byKey.get("size_fit").share, 0.25);
  assert.equal(byKey.get("unrecorded").count, 1, "the NULL reason_key return is counted, not hidden");
  assert.equal(byKey.get("unrecorded").share, 0.25);
  assert.equal(byKey.get("wrong_item").count, 0, "a reason with no returns still appears with count 0");
  assert.equal(rates.rates.reduce((s, r) => s + r.count, 0), 4, "buckets sum to the total");
  const empty = await runAsOrg(orgE, (c) => getReturnRates(c, orgE, { from: "2030-01-01", to: "2030-01-31" }));
  assert.equal(empty.total, 0, "a window with no returns totals zero");
  assert.ok(empty.rates.every((r) => r.share === 0), "shares are zero, never NaN, with no returns");
});
