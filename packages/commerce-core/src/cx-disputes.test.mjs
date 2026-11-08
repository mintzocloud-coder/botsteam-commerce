// Real-Postgres tests for the Wave 0062 supplier-disputes engine.
// Every case is seeded from real rows — suppliers, purchases,
// orders, tracking events, refunds — never invented.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_cx_b npx node --test packages/commerce-core/src/cx-disputes.test.mjs
// Test files run serially; each scenario seeds its own org so
// scenarios cannot leak into each other.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  DISPUTE_TYPES,
  openDispute,
  addDisputeEvidence,
  transitionDispute,
  proposeResolution,
  resolveDispute,
  listDisputes,
  getDispute,
} from "./cx-disputes.mjs";

let ctx;
const TS = "2026-11-07T10:00:00Z";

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
  return { brandId: brand.id, storeId: store.id };
}

async function seedSupplier(client, orgId, slug) {
  const { rows: [supplier] } = await client.query(
    "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'cj') RETURNING id",
    [orgId, `${slug} Supplier`],
  );
  return supplier.id;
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

async function seedOrder(client, { orgId, storeId, slug, variantId, quoteId, qty = 1, unitPrice = 1000, currency = "USD", customerId = null, createdAt = TS }) {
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
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id, created_at, updated_at)
     VALUES ($1, $2, $3, 'placed', $4, $5, 0, 0, 0, $6, $7, $7) RETURNING id`,
    [storeId, checkout.id, `ORD-${slug}-${seq.n}`, currency, customerId, cpq.id, createdAt],
  );
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)",
    [order.id, variantId, quoteId, qty, unitPrice, currency],
  );
  return { orderId: order.id, totalMinor };
}

async function seedPurchase(client, { orderId, supplierId, costMinor = 500, currency = "USD" }) {
  const { rows: [purchase] } = await client.query(
    "INSERT INTO supplier_purchases (order_id, supplier_id, status, cost_minor, currency) VALUES ($1, $2, 'draft', $3, $4) RETURNING id",
    [orderId, supplierId, costMinor, currency],
  );
  await client.query("UPDATE supplier_purchases SET status = 'placed' WHERE id = $1", [purchase.id]);
  return purchase.id;
}

async function seedTracking(client, purchaseId, orderId) {
  const { rows: [fulfillment] } = await client.query(
    "INSERT INTO fulfillments (order_id, supplier_purchase_id, status) VALUES ($1, $2, 'pending') RETURNING id",
    [orderId, purchaseId],
  );
  await client.query("UPDATE fulfillments SET status = 'packed' WHERE id = $1", [fulfillment.id]);
  await client.query("UPDATE fulfillments SET status = 'shipped' WHERE id = $1", [fulfillment.id]);
  const { rows: [event] } = await client.query(
    "INSERT INTO tracking_events (fulfillment_id, event_type, occurred_at) VALUES ($1, 'in_transit', now()) RETURNING id",
    [fulfillment.id],
  );
  return event.id;
}

async function seedRefund(client, { orderId, totalMinor, amountMinor = 500, currency = "USD" }) {
  const { rows: [intent] } = await client.query(
    "INSERT INTO payment_intents (order_id, provider, amount_minor, currency, status) VALUES ($1, 'stripe', $2, $3, 'created') RETURNING id",
    [orderId, totalMinor, currency],
  );
  await client.query("UPDATE payment_intents SET status = 'processing' WHERE id = $1", [intent.id]);
  await client.query("UPDATE payment_intents SET status = 'succeeded' WHERE id = $1", [intent.id]);
  const { rows: [refund] } = await client.query(
    "INSERT INTO refunds (order_id, payment_intent_id, amount_minor, currency, status) VALUES ($1, $2, $3, $4, 'pending') RETURNING id",
    [orderId, intent.id, amountMinor, currency],
  );
  return refund.id;
}

async function seedScenario(slug) {
  const orgId = randomUUID();
  let ids;
  await runAsOrg(orgId, async (c) => {
    const { brandId, storeId } = await seedOrgStore(c, orgId, slug);
    const supplierId = await seedSupplier(c, orgId, slug);
    const { variantId, quoteId } = await seedVariant(c, storeId, brandId, slug, 1000);
    const { orderId, totalMinor } = await seedOrder(c, { orgId, storeId, slug, variantId, quoteId });
    const purchaseId = await seedPurchase(c, { orderId, supplierId });
    const trackingId = await seedTracking(c, purchaseId, orderId);
    const refundId = await seedRefund(c, { orderId, totalMinor });
    ids = { orgId, storeId, supplierId, orderId, purchaseId, trackingId, refundId };
  });
  return ids;
}

async function openCase(ids, overrides = {}) {
  let dispute;
  await runAsOrg(ids.orgId, async (c) => {
    dispute = await openDispute(c, ids.orgId, {
      storeId: ids.storeId,
      supplierId: ids.supplierId,
      supplierPurchaseId: ids.purchaseId,
      orderId: ids.orderId,
      disputeType: "damaged",
      amountMinor: 500,
      currency: "USD",
      summary: "Two units arrived damaged.",
      ...overrides,
    });
  });
  return dispute;
}

test("disputes: open starts in 'opened' with the given fields", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedScenario("cxd-open");
  const dispute = await openCase(ids);
  assert.equal(dispute.status, "opened");
  assert.equal(dispute.disputeType, "damaged");
  assert.equal(dispute.amountMinor, 500);
  assert.equal(dispute.currency, "USD");
  assert.equal(dispute.summary, "Two units arrived damaged.");
  assert.equal(dispute.supplierId, ids.supplierId);
  assert.equal(dispute.orderId, ids.orderId);
  assert.equal(dispute.supplierPurchaseId, ids.purchaseId);
});

test("disputes: open validation — bad type, negative amount, empty summary, foreign supplier", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedScenario("cxd-open-bad");
  const base = {
    storeId: ids.storeId, supplierId: ids.supplierId, disputeType: "damaged", summary: "Bad goods.",
  };
  await runAsOrg(ids.orgId, async (c) => {
    await assert.rejects(
      openDispute(c, ids.orgId, { ...base, disputeType: "rude" }),
      (err) => err.code === "invalid_dispute_type",
    );
    await assert.rejects(
      openDispute(c, ids.orgId, { ...base, amountMinor: -1 }),
      (err) => err.code === "invalid_amount",
    );
    await assert.rejects(
      openDispute(c, ids.orgId, { ...base, currency: "usd" }),
      (err) => err.code === "invalid_currency",
    );
    await assert.rejects(
      openDispute(c, ids.orgId, { ...base, summary: "   " }),
      (err) => err.code === "invalid_summary",
    );
    await assert.rejects(
      openDispute(c, ids.orgId, { ...base, supplierId: randomUUID() }),
      (err) => err.code === "invalid_supplier",
    );
    await assert.rejects(
      openDispute(c, ids.orgId, { ...base, orderId: randomUUID() }),
      (err) => err.code === "invalid_order",
    );
    await assert.rejects(
      openDispute(c, ids.orgId, { ...base, supplierPurchaseId: randomUUID() }),
      (err) => err.code === "invalid_purchase",
    );
  });
  for (const type of DISPUTE_TYPES) {
    const other = await seedScenario(`cxd-type-${type}`);
    const d = await openCase(other, { disputeType: type, summary: `A ${type} case.` });
    assert.equal(d.disputeType, type, `type ${type} opens`);
  }
});

test("disputes: evidence — missing reference refused, valid references accepted, opened→evidence auto-move", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedScenario("cxd-evidence");
  const dispute = await openCase(ids);
  await runAsOrg(ids.orgId, async (c) => {
    await assert.rejects(
      addDisputeEvidence(c, ids.orgId, dispute.id, { evidenceType: "order", referenceId: randomUUID(), note: "ghost order" }),
      (err) => err.code === "dispute_evidence_reference_missing",
    );
    await assert.rejects(
      addDisputeEvidence(c, ids.orgId, dispute.id, { evidenceType: "purchase", referenceId: randomUUID() }),
      (err) => err.code === "dispute_evidence_reference_missing",
    );
    await assert.rejects(
      addDisputeEvidence(c, ids.orgId, dispute.id, { evidenceType: "tracking", referenceId: randomUUID() }),
      (err) => err.code === "dispute_evidence_reference_missing",
    );
    await assert.rejects(
      addDisputeEvidence(c, ids.orgId, dispute.id, { evidenceType: "refund", referenceId: randomUUID() }),
      (err) => err.code === "dispute_evidence_reference_missing",
    );
    await assert.rejects(
      addDisputeEvidence(c, ids.orgId, dispute.id, { evidenceType: "photo", note: "x" }),
      (err) => err.code === "invalid_evidence_type",
    );
    await assert.rejects(
      addDisputeEvidence(c, ids.orgId, dispute.id, { evidenceType: "note", referenceId: randomUUID(), note: "x" }),
      (err) => err.code === "invalid_evidence_reference",
    );
  });
  // First valid evidence moves opened -> evidence.
  let first;
  await runAsOrg(ids.orgId, async (c) => {
    first = await addDisputeEvidence(c, ids.orgId, dispute.id, { evidenceType: "order", referenceId: ids.orderId, note: "The order itself.", createdBy: "owner-1" });
  });
  assert.equal(first.dispute.status, "evidence", "first evidence moves opened to evidence");
  assert.equal(first.evidence.evidenceType, "order");
  assert.equal(first.evidence.referenceId, ids.orderId);
  // The remaining reference types are all accepted on the same case.
  await runAsOrg(ids.orgId, async (c) => {
    const purchase = await addDisputeEvidence(c, ids.orgId, dispute.id, { evidenceType: "purchase", referenceId: ids.purchaseId, note: "Purchase record." });
    assert.equal(purchase.dispute.status, "evidence", "later evidence leaves the status at evidence");
    const tracking = await addDisputeEvidence(c, ids.orgId, dispute.id, { evidenceType: "tracking", referenceId: ids.trackingId, note: "Carrier scan." });
    assert.equal(tracking.evidence.evidenceType, "tracking");
    const refund = await addDisputeEvidence(c, ids.orgId, dispute.id, { evidenceType: "refund", referenceId: ids.refundId, note: "Linked refund." });
    assert.equal(refund.evidence.evidenceType, "refund");
    const note = await addDisputeEvidence(c, ids.orgId, dispute.id, { evidenceType: "note", note: "Supplier admitted the damage on a call." });
    assert.equal(note.evidence.evidenceType, "note");
    assert.equal(note.evidence.referenceId, null);
  });
  const full = await runAsOrg(ids.orgId, async (c) => getDispute(c, ids.orgId, dispute.id));
  assert.equal(full.evidence.length, 5, "all five evidence rows are stored");
  assert.equal(full.status, "evidence");
});

test("disputes: every legal transition succeeds", { skip: !hasDb && skipReason }, async () => {
  // opened -> closed
  const a = await seedScenario("cxd-legal-a");
  const da = await openCase(a);
  const closedA = await runAsOrg(a.orgId, async (c) => transitionDispute(c, a.orgId, da.id, "closed"));
  assert.equal(closedA.status, "closed");
  // opened -> evidence -> closed
  const b = await seedScenario("cxd-legal-b");
  const db = await openCase(b);
  await runAsOrg(b.orgId, async (c) => {
    const moved = await transitionDispute(c, b.orgId, db.id, "evidence");
    assert.equal(moved.status, "evidence");
    const closed = await transitionDispute(c, b.orgId, db.id, "closed");
    assert.equal(closed.status, "closed");
  });
  // opened -> evidence -> proposed -> resolved -> closed (full path)
  const cIds = await seedScenario("cxd-legal-c");
  const dc = await openCase(cIds);
  await runAsOrg(cIds.orgId, async (c) => {
    await addDisputeEvidence(c, cIds.orgId, dc.id, { evidenceType: "note", note: "Photos attached." });
    const proposed = await proposeResolution(c, cIds.orgId, dc.id, "Supplier replaces both units.");
    assert.equal(proposed.status, "proposed");
    assert.equal(proposed.resolution, "Supplier replaces both units.");
    const resolved = await resolveDispute(c, cIds.orgId, dc.id, { amountMinor: 1000, currency: "USD", resolution: "Agreed: replace both units, $10.00 credit." });
    assert.equal(resolved.status, "resolved");
    assert.equal(resolved.amountMinor, 1000);
    const closed = await transitionDispute(c, cIds.orgId, dc.id, "closed");
    assert.equal(closed.status, "closed");
  });
  // proposed -> closed
  const dIds = await seedScenario("cxd-legal-d");
  const dd = await openCase(dIds);
  await runAsOrg(dIds.orgId, async (c) => {
    await addDisputeEvidence(c, dIds.orgId, dd.id, { evidenceType: "note", note: "n" });
    await proposeResolution(c, dIds.orgId, dd.id, "Replace.");
    const closed = await transitionDispute(c, dIds.orgId, dd.id, "closed");
    assert.equal(closed.status, "closed");
  });
});

test("disputes: every illegal transition is refused with a named from/to error", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedScenario("cxd-illegal");
  const dispute = await openCase(ids);
  await runAsOrg(ids.orgId, async (c) => {
    // opened -> proposed / resolved are not edges.
    await assert.rejects(
      transitionDispute(c, ids.orgId, dispute.id, "proposed"),
      (err) => err.code === "invalid_transition" && /opened/.test(err.message) && /proposed/.test(err.message),
    );
    await assert.rejects(
      transitionDispute(c, ids.orgId, dispute.id, "resolved"),
      (err) => err.code === "invalid_transition" && /opened/.test(err.message) && /resolved/.test(err.message),
    );
    // propose / resolve from 'opened' are refused the same way.
    await assert.rejects(
      proposeResolution(c, ids.orgId, dispute.id, "Replace."),
      (err) => err.code === "invalid_transition" && /opened/.test(err.message) && /proposed/.test(err.message),
    );
    await assert.rejects(
      resolveDispute(c, ids.orgId, dispute.id, { amountMinor: 100, currency: "USD" }),
      (err) => err.code === "invalid_transition" && /opened/.test(err.message) && /resolved/.test(err.message),
    );
    // evidence -> resolved is not an edge.
    await addDisputeEvidence(c, ids.orgId, dispute.id, { evidenceType: "note", note: "n" });
    await assert.rejects(
      transitionDispute(c, ids.orgId, dispute.id, "resolved"),
      (err) => err.code === "invalid_transition" && /evidence/.test(err.message) && /resolved/.test(err.message),
    );
    // resolved -> evidence / proposed is not an edge.
    await proposeResolution(c, ids.orgId, dispute.id, "Replace.");
    await resolveDispute(c, ids.orgId, dispute.id, { amountMinor: 100, currency: "USD" });
    await assert.rejects(
      transitionDispute(c, ids.orgId, dispute.id, "evidence"),
      (err) => err.code === "invalid_transition" && /resolved/.test(err.message) && /evidence/.test(err.message),
    );
    await assert.rejects(
      addDisputeEvidence(c, ids.orgId, dispute.id, { evidenceType: "note", note: "too late" }),
      (err) => err.code === "invalid_transition" && /resolved/.test(err.message),
    );
    // closed is terminal.
    await transitionDispute(c, ids.orgId, dispute.id, "closed");
    await assert.rejects(
      transitionDispute(c, ids.orgId, dispute.id, "opened"),
      (err) => err.code === "invalid_transition" && /closed/.test(err.message) && /opened/.test(err.message),
    );
    // Unknown target status.
    await assert.rejects(
      transitionDispute(c, ids.orgId, dispute.id, "vanished"),
      (err) => err.code === "invalid_status",
    );
    // Unknown dispute.
    await assert.rejects(
      transitionDispute(c, ids.orgId, randomUUID(), "closed"),
      (err) => err.code === "dispute_not_found",
    );
  });
});

test("disputes: propose requires resolution text", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedScenario("cxd-propose");
  const dispute = await openCase(ids);
  await runAsOrg(ids.orgId, async (c) => {
    await addDisputeEvidence(c, ids.orgId, dispute.id, { evidenceType: "note", note: "n" });
    for (const bad of ["", "   ", null, undefined]) {
      await assert.rejects(
        proposeResolution(c, ids.orgId, dispute.id, bad),
        (err) => err.code === "invalid_resolution",
      );
    }
    const { rows: [row] } = await c.query("SELECT status FROM cx_supplier_disputes WHERE id = $1", [dispute.id]);
    assert.equal(row.status, "evidence", "failed proposals leave the status untouched");
  });
});

test("disputes: resolve records amounts without moving money (ledger unchanged)", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedScenario("cxd-resolve");
  const dispute = await openCase(ids);
  const countLedger = async (c) => {
    const { rows: [j] } = await c.query("SELECT COUNT(*)::int AS n FROM ledger_journals");
    const { rows: [e] } = await c.query("SELECT COUNT(*)::int AS n FROM ledger_entries");
    const { rows: [r] } = await c.query("SELECT COUNT(*)::int AS n FROM refunds");
    return { journals: j.n, entries: e.n, refunds: r.n };
  };
  let before;
  await runAsOrg(ids.orgId, async (c) => { before = await countLedger(c); });
  let resolved;
  await runAsOrg(ids.orgId, async (c) => {
    await addDisputeEvidence(c, ids.orgId, dispute.id, { evidenceType: "note", note: "n" });
    await proposeResolution(c, ids.orgId, dispute.id, "Supplier credits $10.00.");
    resolved = await resolveDispute(c, ids.orgId, dispute.id, { amountMinor: 1000, currency: "USD", resolution: "Agreed: $10.00 credit." });
  });
  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.amountMinor, 1000);
  assert.equal(resolved.currency, "USD");
  assert.equal(resolved.resolution, "Agreed: $10.00 credit.");
  const after = await runAsOrg(ids.orgId, async (c) => countLedger(c));
  assert.deepEqual(after, before, "resolving a dispute writes no ledger journal, no ledger entry, no refund");
});

test("disputes: list filters and getDispute with evidence", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedScenario("cxd-list");
  const otherSupplier = await runAsOrg(ids.orgId, async (c) => seedSupplier(c, ids.orgId, "cxd-list-other"));
  const d1 = await openCase(ids);
  const d2 = await openCase(ids, { supplierId: otherSupplier, disputeType: "billing", summary: "Overcharged freight." });
  await runAsOrg(ids.orgId, async (c) => {
    await transitionDispute(c, ids.orgId, d2.id, "closed");
    const all = await listDisputes(c, ids.orgId, {});
    assert.equal(all.length, 2);
    const bySupplier = await listDisputes(c, ids.orgId, { supplierId: otherSupplier });
    assert.deepEqual(bySupplier.map((d) => d.id), [d2.id]);
    const byStatus = await listDisputes(c, ids.orgId, { status: "closed" });
    assert.deepEqual(byStatus.map((d) => d.id), [d2.id]);
    const byStore = await listDisputes(c, ids.orgId, { storeId: ids.storeId });
    assert.equal(byStore.length, 2);
    const limited = await listDisputes(c, ids.orgId, { limit: 1 });
    assert.equal(limited.length, 1);
    await assert.rejects(
      listDisputes(c, ids.orgId, { status: "nope" }),
      (err) => err.code === "invalid_status",
    );
    const full = await getDispute(c, ids.orgId, d1.id);
    assert.equal(full.id, d1.id);
    assert.deepEqual(full.evidence, []);
    await assert.rejects(
      getDispute(c, ids.orgId, randomUUID()),
      (err) => err.code === "dispute_not_found",
    );
  });
});
