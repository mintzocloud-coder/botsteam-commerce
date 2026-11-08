// Direct-call tests for the Wave 0062 CX admin pages module
// (cx-disputes-fraud-pages.mjs): dispute queue/detail, fraud
// queue/detail, and every POST action, plus RBAC enforcement
// (cx.disputes.manage / cx.fraud.review) and the
// permission_denied code for a non-owner member.
//
// NOTE: these tests call the page/action functions directly with
// a database client, not over HTTP. The routes do not exist in
// admin.mjs yet — the integrator wires dispatch, nav and routes
// into handleAdmin later. The owner-session and CSRF gates live
// in server.mjs / handleAdmin around those functions (the same
// layer that gates the BI pages), so they are exercised once the
// wiring lands; what is verified here is everything this module
// owns: rendering, the POST actions, and the permission checks.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_cx_b npx node --test apps/storefront/src/cx-disputes-fraud-pages.test.mjs
// Test files run serially; each scenario seeds its own org so
// scenarios cannot leak into each other.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { requirePermission } from "../../../packages/commerce-core/src/rbac.mjs";
import { openDispute, addDisputeEvidence, getDispute } from "../../../packages/commerce-core/src/cx-disputes.mjs";
import { scoreOrder } from "../../../packages/commerce-core/src/cx-fraud.mjs";
import {
  disputesQueuePage,
  disputeDetailPage,
  fraudQueuePage,
  fraudReviewDetailPage,
  disputeCreateRoute,
  disputeEvidenceRoute,
  disputeProposeRoute,
  disputeResolveRoute,
  disputeTransitionRoute,
  fraudScoreRoute,
  fraudRuleRoute,
  fraudReviewTransitionRoute,
} from "./cx-disputes-fraud-pages.mjs";

let ctx;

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

function urlWith(params = {}) {
  return { searchParams: new URLSearchParams(params) };
}

async function seedBase(slug) {
  const orgId = randomUUID();
  let ids;
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query(
      "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
      [orgId, `${slug}-brand`, `${slug} Brand`],
    );
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [supplier] } = await c.query(
      "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'cj') RETURNING id",
      [orgId, `${slug} Supplier`],
    );
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    ids = { orgId, storeId: store.id, supplierId: supplier.id, ownerId: owner.id, memberId: member.id };
  });
  return ids;
}

async function seedDispute(ids, overrides = {}) {
  return runAsOrg(ids.orgId, async (c) => openDispute(c, ids.orgId, {
    storeId: ids.storeId,
    supplierId: ids.supplierId,
    disputeType: "damaged",
    amountMinor: 500,
    currency: "USD",
    summary: "Two units arrived damaged.",
    ...overrides,
  }));
}

// Minimal order seeder (copied pattern from the core fraud tests):
// one customer, one order, enough for scoreOrder to run.
async function seedScorableOrder(ids, slug, { count = 6, failedBefore = 3, email = "buyer@example.com" } = {}) {
  let lastOrderId;
  await runAsOrg(ids.orgId, async (c) => {
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id",
      [ids.orgId, email, "Test Customer"],
    );
    const { rows: [brand] } = await c.query("SELECT id FROM brands WHERE org_id = $1 LIMIT 1", [ids.orgId]);
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [ids.storeId, brand.id, `${slug}-product`, `${slug} Product`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1000, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-SKU`],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1000, 'USD', now(), now() + interval '1 day') RETURNING id",
      [variant.id],
    );
    for (let i = 0; i < count; i += 1) {
      const hour = String(5 + i).padStart(2, "0");
      const createdAt = `2026-11-07T${hour}:00:00Z`;
      const { rows: [cart] } = await c.query(
        "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
        [ids.storeId, tokenHash(`${slug}-cart-${i}`)],
      );
      const { rows: [checkout] } = await c.query(
        "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
        [cart.id],
      );
      const { rows: [cpq] } = await c.query(
        `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, expires_at, hash)
         VALUES ($1, $2, $3, 'USD', 'US', 1000, 0, 0, 0, 1000, now() + interval '1 hour', $4) RETURNING id`,
        [ids.orgId, checkout.id, ids.storeId, tokenHash(`${slug}-cpq-${i}`)],
      );
      const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
      const { rows: [order] } = await c.query(
        `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id, created_at, updated_at)
         VALUES ($1, $2, $3, 'placed', 'USD', $4, 0, 0, 0, $5, $6, $6) RETURNING id`,
        [ids.storeId, checkout.id, `ORD-${slug}-${i}-${seq.n}`, customer.id, cpq.id, createdAt],
      );
      await c.query(
        "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1000, 'USD')",
        [order.id, variant.id, quote.id],
      );
      if (i < failedBefore) {
        const { rows: [intent] } = await c.query(
          "INSERT INTO payment_intents (order_id, provider, amount_minor, currency, status, created_at, updated_at) VALUES ($1, 'stripe', 1000, 'USD', 'created', $2, $2) RETURNING id",
          [order.id, createdAt],
        );
        await c.query("UPDATE payment_intents SET status = 'failed' WHERE id = $1", [intent.id]);
      }
      lastOrderId = order.id;
    }
  });
  return lastOrderId;
}

test("cx pages: dispute queue and detail render for the owner", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("cxp-queue");
  const dispute = await seedDispute(ids);
  const queue = await runAsOrg(ids.orgId, async (c) => disputesQueuePage(c, ids.orgId, urlWith()));
  assert.equal(queue.status, 200);
  assert.match(queue.html, /Supplier Disputes/);
  assert.match(queue.html, /Two units arrived damaged/);
  assert.match(queue.html, /damaged/);
  assert.match(queue.html, /\$5\.00/, "the dispute amount renders formatted");
  assert.match(queue.html, /\/admin\/cx\/fraud/, "the queue links the fraud queue");
  const detail = await runAsOrg(ids.orgId, async (c) => disputeDetailPage(c, ids.orgId, dispute.id));
  assert.equal(detail.status, 200);
  assert.match(detail.html, /Supplier Dispute/);
  assert.match(detail.html, /Two units arrived damaged/);
  assert.match(detail.html, /moves no money/, "the detail page states resolve moves no money");
  const missing = await runAsOrg(ids.orgId, async (c) => disputeDetailPage(c, ids.orgId, randomUUID()));
  assert.equal(missing.status, 200);
  assert.match(missing.html, /No such dispute/);
});

test("cx pages: fraud queue and detail render, with rules and the mismatch caveat", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("cxp-fraud");
  const orderId = await seedScorableOrder(ids, "cxp-fraud");
  const scored = await runAsOrg(ids.orgId, async (c) => scoreOrder(c, ids.orgId, orderId));
  assert.ok(scored.review, "the seeded order crosses the threshold");
  const queue = await runAsOrg(ids.orgId, async (c) => fraudQueuePage(c, ids.orgId, urlWith()));
  assert.equal(queue.status, 200);
  assert.match(queue.html, /Fraud Reviews/);
  assert.match(queue.html, /never auto-cancels an order/, "the queue states scoring never cancels or blocks");
  assert.match(queue.html, /velocity_orders/, "the rules table names the velocity rule");
  assert.match(queue.html, /billing_shipping_mismatch/, "the rules table names the mismatch rule");
  assert.match(queue.html, /60/, "the review score is shown");
  assert.match(queue.html, /flagged/);
  const detail = await runAsOrg(ids.orgId, async (c) => fraudReviewDetailPage(c, ids.orgId, scored.review.id));
  assert.equal(detail.status, 200);
  assert.match(detail.html, /Fraud Review/);
  assert.match(detail.html, /velocity_orders/);
  assert.match(detail.html, /repeated_failed_payments/);
  assert.match(detail.html, /cancels no order/, "the detail page states confirming fraud cancels nothing");
  const missing = await runAsOrg(ids.orgId, async (c) => fraudReviewDetailPage(c, ids.orgId, randomUUID()));
  assert.match(missing.html, /No such review/);
});

test("cx pages: dispute POST actions work end to end for the owner", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("cxp-actions");
  const created = await runAsOrg(ids.orgId, async (c) => disputeCreateRoute(c, ids.orgId, {
    form: new URLSearchParams({
      store_id: ids.storeId, supplier_id: ids.supplierId, dispute_type: "late_delivery", summary: "Three weeks late.",
    }),
    memberId: ids.ownerId, traceId: "cxp-actions-1",
  }));
  assert.equal(created.status, 303);
  assert.match(created.redirect, /\/admin\/cx\/disputes\//);
  const disputeId = created.redirect.split("/").pop();
  const evidenced = await runAsOrg(ids.orgId, async (c) => disputeEvidenceRoute(c, ids.orgId, {
    disputeId, form: new URLSearchParams({ evidence_type: "note", note: "Carrier confirmed the delay." }),
    memberId: ids.ownerId, traceId: "cxp-actions-2",
  }));
  assert.equal(evidenced.status, 303);
  let dispute = await runAsOrg(ids.orgId, async (c) => getDispute(c, ids.orgId, disputeId));
  assert.equal(dispute.status, "evidence");
  assert.equal(dispute.evidence.length, 1);
  const proposed = await runAsOrg(ids.orgId, async (c) => disputeProposeRoute(c, ids.orgId, {
    disputeId, form: new URLSearchParams({ resolution: "Supplier refunds the freight." }),
    memberId: ids.ownerId, traceId: "cxp-actions-3",
  }));
  assert.equal(proposed.status, 303);
  const resolved = await runAsOrg(ids.orgId, async (c) => disputeResolveRoute(c, ids.orgId, {
    disputeId, form: new URLSearchParams({ amount_minor: "2500", currency: "USD", resolution: "Agreed: $25.00 freight credit." }),
    memberId: ids.ownerId, traceId: "cxp-actions-4",
  }));
  assert.equal(resolved.status, 303);
  dispute = await runAsOrg(ids.orgId, async (c) => getDispute(c, ids.orgId, disputeId));
  assert.equal(dispute.status, "resolved");
  assert.equal(dispute.amountMinor, 2500);
  const closed = await runAsOrg(ids.orgId, async (c) => disputeTransitionRoute(c, ids.orgId, {
    disputeId, toStatus: "closed", memberId: ids.ownerId, traceId: "cxp-actions-5",
  }));
  assert.equal(closed.status, 303);
  dispute = await runAsOrg(ids.orgId, async (c) => getDispute(c, ids.orgId, disputeId));
  assert.equal(dispute.status, "closed");
  const audits = await runAsOrg(ids.orgId, async (c) => {
    const { rows } = await c.query("SELECT action FROM audit_events WHERE org_id = $1 AND entity_type LIKE 'cx_%' ORDER BY created_at", [ids.orgId]);
    return rows.map((r) => r.action);
  });
  assert.ok(audits.includes("cx_dispute_opened"), "the open is audited");
  assert.ok(audits.includes("cx_dispute_evidence_added"), "the evidence add is audited");
  assert.ok(audits.includes("cx_dispute_resolved"), "the resolve is audited");
});

test("cx pages: fraud POST actions work end to end for the owner", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("cxp-fraud-actions");
  const orderId = await seedScorableOrder(ids, "cxp-fraud-actions");
  const scored = await runAsOrg(ids.orgId, async (c) => fraudScoreRoute(c, ids.orgId, {
    form: new URLSearchParams({ order_id: orderId }), memberId: ids.ownerId, traceId: "cxp-fraud-1",
  }));
  assert.equal(scored.status, 303);
  assert.match(scored.redirect, /\/admin\/cx\/fraud\//);
  const reviewId = scored.redirect.split("/").pop();
  const ruled = await runAsOrg(ids.orgId, async (c) => fraudRuleRoute(c, ids.orgId, {
    form: new URLSearchParams({ rule_key: "disposable_email", weight: "20", enabled: "1" }),
    memberId: ids.ownerId, traceId: "cxp-fraud-2",
  }));
  assert.equal(ruled.status, 303);
  assert.equal(ruled.redirect, "/admin/cx/fraud");
  const weight = await runAsOrg(ids.orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT weight FROM cx_fraud_rules WHERE org_id = $1 AND rule_key = 'disposable_email'", [ids.orgId]);
    return Number(row.weight);
  });
  assert.equal(weight, 20, "the rule weight persists");
  const reviewing = await runAsOrg(ids.orgId, async (c) => fraudReviewTransitionRoute(c, ids.orgId, {
    reviewId, toStatus: "reviewing", memberId: ids.ownerId, traceId: "cxp-fraud-3",
  }));
  assert.equal(reviewing.status, 303);
  const confirmed = await runAsOrg(ids.orgId, async (c) => fraudReviewTransitionRoute(c, ids.orgId, {
    reviewId, toStatus: "confirmed_fraud", memberId: ids.ownerId, traceId: "cxp-fraud-4",
  }));
  assert.equal(confirmed.status, 303);
  const review = await runAsOrg(ids.orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM cx_fraud_reviews WHERE id = $1", [reviewId]);
    return row;
  });
  assert.equal(review.status, "confirmed_fraud");
  const order = await runAsOrg(ids.orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [orderId]);
    return row;
  });
  assert.equal(order.status, "placed", "confirming fraud leaves the order untouched");
});

test("cx pages: a member without the permission gets permission_denied and nothing is written", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("cxp-denied");
  const dispute = await seedDispute(ids);
  const orderId = await seedScorableOrder(ids, "cxp-denied");
  await runAsOrg(ids.orgId, async (c) => {
    await assert.rejects(
      requirePermission(c, ids.orgId, ids.memberId, "cx.disputes.manage"),
      (err) => err.code === "permission_denied",
    );
    await assert.rejects(
      requirePermission(c, ids.orgId, ids.memberId, "cx.fraud.review"),
      (err) => err.code === "permission_denied",
    );
    await assert.rejects(
      requirePermission(c, ids.orgId, null, "cx.disputes.manage"),
      (err) => err.code === "permission_denied",
    );
  });
  const denied = await runAsOrg(ids.orgId, async (c) => [
    await disputeCreateRoute(c, ids.orgId, {
      form: new URLSearchParams({ supplier_id: ids.supplierId, dispute_type: "billing", summary: "Nope." }),
      memberId: ids.memberId, traceId: "cxp-denied-1",
    }),
    await disputeEvidenceRoute(c, ids.orgId, {
      disputeId: dispute.id, form: new URLSearchParams({ evidence_type: "note", note: "Nope." }),
      memberId: ids.memberId, traceId: "cxp-denied-2",
    }),
    await disputeProposeRoute(c, ids.orgId, {
      disputeId: dispute.id, form: new URLSearchParams({ resolution: "Nope." }),
      memberId: ids.memberId, traceId: "cxp-denied-3",
    }),
    await disputeResolveRoute(c, ids.orgId, {
      disputeId: dispute.id, form: new URLSearchParams({ amount_minor: "1", currency: "USD" }),
      memberId: ids.memberId, traceId: "cxp-denied-4",
    }),
    await disputeTransitionRoute(c, ids.orgId, {
      disputeId: dispute.id, toStatus: "closed", memberId: ids.memberId, traceId: "cxp-denied-5",
    }),
    await fraudScoreRoute(c, ids.orgId, {
      form: new URLSearchParams({ order_id: orderId }), memberId: ids.memberId, traceId: "cxp-denied-6",
    }),
    await fraudRuleRoute(c, ids.orgId, {
      form: new URLSearchParams({ rule_key: "velocity_orders", weight: "99", enabled: "1" }),
      memberId: ids.memberId, traceId: "cxp-denied-7",
    }),
  ]);
  for (const res of denied) assert.equal(res.status, 403, "an unprivileged member is refused");
  const untouched = await runAsOrg(ids.orgId, async (c) => {
    const { rows: [d] } = await c.query("SELECT status FROM cx_supplier_disputes WHERE id = $1", [dispute.id]);
    const { rows: [ev] } = await c.query("SELECT COUNT(*)::int AS n FROM cx_dispute_evidence WHERE org_id = $1", [ids.orgId]);
    const { rows: [all] } = await c.query("SELECT COUNT(*)::int AS n FROM cx_supplier_disputes WHERE org_id = $1", [ids.orgId]);
    const { rows: [rev] } = await c.query("SELECT COUNT(*)::int AS n FROM cx_fraud_reviews WHERE org_id = $1", [ids.orgId]);
    const { rows: [rule] } = await c.query("SELECT weight FROM cx_fraud_rules WHERE org_id = $1 AND rule_key = 'velocity_orders'", [ids.orgId]);
    return { dispute: d, evidence: ev.n, disputes: all.n, reviews: rev.n, velocityWeight: rule ? Number(rule.weight) : null };
  });
  assert.equal(untouched.dispute.status, "opened", "the refused transitions wrote nothing");
  assert.equal(untouched.evidence, 0, "the refused evidence wrote nothing");
  assert.equal(untouched.disputes, 1, "the refused create wrote nothing");
  assert.equal(untouched.reviews, 0, "the refused scoring wrote nothing");
  assert.notEqual(untouched.velocityWeight, 99, "the refused rule change wrote nothing");
});
