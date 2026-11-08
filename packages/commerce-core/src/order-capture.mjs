// @botsteam-commerce/commerce-core — P3-05 capture verification +
// order creation/outbox.
//
// The last mile of the payment flow. The PSP (P3-01 test adapter
// today, a real adapter from P3-04) authorizes and captures funds;
// THIS module is what turns a capture into a paid order, and it
// verifies before it trusts:
//
//   1. The intent belongs to this order, and its status is PAID —
//      captured/succeeded only. An authorized-only intent is NOT
//      paid (P3-01's isPaidState rule; the list below must match it).
//   2. The captured amount equals the order total, minor unit for
//      minor unit. The caller can never supply a price — the amount
//      comes from the order row, and the order total is
//      trigger-maintained from its lines.
//   3. The priced quote behind the order still verifies: verifyQuote
//      recomputes the tamper-evident hash against the checkout's
//      CURRENT lines, so a quote that changed (or expired) after
//      placement refuses confirmation instead of confirming a stale
//      price.
//
// On success, in the SAME transaction: the order walks
// placed -> paid (the table-driven machine validates the edge),
// one `order.paid` outbox message is enqueued for downstream
// (supplier purchase, fulfillment — the relay is P1-05), and an
// audit row records it. Idempotent: confirming an already-paid
// order returns the existing order and writes nothing twice (the
// outbox insert is ON CONFLICT DO NOTHING on
// (org_id, idempotency_key) as the backstop).
//
// The function is the single confirmation path, called by:
//   (a) the PSP webhook hook (P3-03) when a captured event applies;
//   (b) the P3-04 checkout return flow (when it lands);
//   (c) P3-06 recovery (failed/expired/authorized-only/mismatched).
// It is NOT an API route: no buyer or owner endpoint confirms an
// order directly. If the webhook's confirmation fails (e.g. the
// quote no longer verifies), the intent stays captured, the order
// stays placed, and the failure is recorded in the payment event's
// payload — P3-06's recovery re-runs confirmation, it is not
// retried by a webhook redelivery (a redelivery is a duplicate and
// skips).
//
// The order-status gate lives here too: createPaymentSession
// refuses to start a payment for any order that is not 'placed',
// so a paid order can never be charged twice. The DB partial
// unique index (one active intent per order, P3-01) backstops it.

import { verifyQuote } from "./pricing.mjs";
import { recordEventSafe } from "./funnel.mjs";

// Must match isPaidState() in @botsteam-commerce/psp (captured /
// succeeded only). Kept as a local list on purpose: commerce-core
// cannot import the psp package (psp imports commerce-core).
const PAID_INTENT_STATUSES = ["captured", "succeeded"];

function captureError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export async function confirmPaidOrder(client, orgId, { providerIntentId, orderId = null }) {
  const { rows: [intent] } = await client.query(
    "SELECT id, order_id, provider, provider_intent_id, amount_minor, currency, status FROM payment_intents WHERE provider_intent_id = $1 FOR UPDATE",
    [providerIntentId],
  );
  if (!intent) throw captureError("payment_not_found", "no such payment intent");
  const { rows: [order] } = await client.query(
    "SELECT id, checkout_id, order_number, status, total_minor, currency, price_quote_id FROM merchant_orders WHERE id = $1 FOR UPDATE",
    [orderId ?? intent.order_id],
  );
  if (!order) throw captureError("order_not_found", "no such order in this org");
  if (order.id !== intent.order_id) {
    throw captureError("intent_order_mismatch", "this payment intent belongs to a different order");
  }
  if (order.status === "paid") {
    return {
      order: { id: order.id, orderNumber: order.order_number, status: order.status, totalMinor: order.total_minor, currency: order.currency },
      alreadyPaid: true,
    };
  }
  if (order.status !== "placed") {
    throw captureError("order_not_payable", `a ${order.status} order cannot be confirmed from a capture`);
  }
  if (!PAID_INTENT_STATUSES.includes(intent.status)) {
    throw captureError("payment_not_captured", `the payment is ${intent.status} — authorize and capture it first; authorized alone is not paid`);
  }
  if (intent.amount_minor !== order.total_minor || intent.currency !== order.currency) {
    throw captureError("amount_mismatch", `captured ${intent.amount_minor} ${intent.currency} does not match the order total ${order.total_minor} ${order.currency}`);
  }
  if (!order.price_quote_id) {
    throw captureError("quote_missing", "the order has no priced quote to verify against");
  }
  const check = await verifyQuote(client, { quoteId: order.price_quote_id });
  if (!check.valid) {
    throw captureError("quote_mismatch", `the priced quote no longer verifies (${check.reason}) — the order cannot be confirmed at a stale price`);
  }
  await markOrderPaid(client, orgId, order, { providerIntentId, provider: intent.provider, actorRef: providerIntentId });
  return {
    order: { id: order.id, orderNumber: order.order_number, status: "paid", totalMinor: order.total_minor, currency: order.currency },
    alreadyPaid: false,
  };
}

/**
 * The single shared paid-marking: the tail of confirmPaidOrder,
 * factored out so no second paid writer exists. In the SAME
 * transaction it walks placed -> paid, records the order_paid
 * analytics event, enqueues the order.paid outbox message
 * (idempotent on order_paid:<orderId>) and writes the order_paid
 * audit row. Callers supply the payment reference that paid the
 * order: a captured intent's providerIntentId + provider, or
 * null + "zero_due" for a zero-due order (no PSP session exists),
 * or null + "test" for a gift-card purchase order whose capture
 * the caller already verified. It performs NO amount or quote
 * checks itself — the calling confirm function owns those.
 */
export async function markOrderPaid(client, orgId, order, { providerIntentId = null, provider = "zero_due", actorRef = null } = {}) {
  await client.query("UPDATE merchant_orders SET status = 'paid' WHERE id = $1", [order.id]);
  await recordEventSafe(client, orgId, { type: "order_paid", sourceEventId: `order_paid:${order.id}`, occurredAt: new Date(), payload: { orderId: order.id, totalMinor: order.total_minor } });
  await client.query(
    `INSERT INTO outbox_messages (org_id, destination, event_type, payload, idempotency_key)
     VALUES ($1, 'supplier-fulfillment', 'order.paid', $2::jsonb, $3)
     ON CONFLICT (org_id, idempotency_key) DO NOTHING`,
    [
      orgId,
      JSON.stringify({
        order_id: order.id,
        order_number: order.order_number,
        total_minor: order.total_minor,
        currency: order.currency,
        payment_intent_id: providerIntentId,
        provider,
      }),
      `order_paid:${order.id}`,
    ],
  );
  const traceId = await client.query("SELECT current_setting('app.trace_id', true) AS t");
  await client.query(
    `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details, trace_id)
     VALUES ($1, 'system', $2, 'merchant_orders', $3, 'order_paid', $4::jsonb, $5)`,
    [
      orgId,
      actorRef ?? providerIntentId ?? provider,
      order.id,
      JSON.stringify({ order_number: order.order_number, total_minor: order.total_minor, provider_intent_id: providerIntentId, provider }),
      traceId.rows[0].t || null,
    ],
  );
  return {
    order: { id: order.id, orderNumber: order.order_number, status: "paid", totalMinor: order.total_minor, currency: order.currency },
  };
}

/**
 * Wave 0063 Gap #1 — the zero-due paid path. A fully-covered
 * order (points + gift card + store credit = full total) ends at
 * total 0 still `placed`: there is no PSP session to capture, and
 * createPaymentSession on a 0 total would invent a payment. This
 * marks it paid WITHOUT a PSP session, through the same shared
 * markOrderPaid above — the same status walk, order_paid event,
 * outbox message and audit row a capture produces. It still
 * verifies the priced quote (verifyQuote) so a stale price can
 * never be confirmed paid, and it refuses any non-zero total
 * (`zero_due_amount_not_zero`). Idempotent: an already-paid order
 * returns { alreadyPaid: true } and writes nothing twice.
 */
export async function confirmZeroDueOrderPaid(client, orgId, { orderId }) {
  const { rows: [order] } = await client.query(
    "SELECT id, checkout_id, order_number, status, total_minor, currency, price_quote_id FROM merchant_orders WHERE id = $1 FOR UPDATE",
    [orderId],
  );
  if (!order) throw captureError("order_not_found", "no such order in this org");
  if (order.status === "paid") {
    return {
      order: { id: order.id, orderNumber: order.order_number, status: order.status, totalMinor: order.total_minor, currency: order.currency },
      alreadyPaid: true,
    };
  }
  if (order.status !== "placed") {
    throw captureError("order_not_payable", `a ${order.status} order cannot be confirmed paid`);
  }
  if (Number(order.total_minor) !== 0) {
    throw captureError("zero_due_amount_not_zero", `only a zero-total order can be marked paid without a payment (this order totals ${order.total_minor} ${order.currency})`);
  }
  if (!order.price_quote_id) {
    throw captureError("quote_missing", "the order has no priced quote to verify against");
  }
  const check = await verifyQuote(client, { quoteId: order.price_quote_id });
  if (!check.valid) {
    throw captureError("quote_mismatch", `the priced quote no longer verifies (${check.reason}) — the order cannot be confirmed at a stale price`);
  }
  await markOrderPaid(client, orgId, order, { providerIntentId: null, provider: "zero_due", actorRef: "zero_due" });
  return {
    order: { id: order.id, orderNumber: order.order_number, status: "paid", totalMinor: order.total_minor, currency: order.currency },
    alreadyPaid: false,
  };
}

// Start a payment for an order — gated on the order's status. Only a
// 'placed' order may start a payment; a paid, cancelled or refunded
// order is refused outright, so a paid order can never be charged
// twice. The provider does the session creation; the gate is business
// logic, so it lives here, not in the adapter.
export async function createPaymentSession(client, orgId, provider, { orderId, buyer }) {
  const { rows: [order] } = await client.query(
    "SELECT id, status FROM merchant_orders WHERE id = $1 FOR UPDATE",
    [orderId],
  );
  if (!order) throw captureError("order_not_found", "no such order in this org");
  if (order.status !== "placed") {
    throw captureError("order_not_payable", `a ${order.status} order cannot start a payment`);
  }
  return provider.createCheckoutSession(client, { orderId, buyer });
}
