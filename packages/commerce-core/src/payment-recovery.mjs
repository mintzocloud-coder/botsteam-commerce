// @botsteam-commerce/commerce-core — P3-06 failed / expired /
// authorized-only / mismatched payment recovery.
//
// Definition of done (master plan): "No false supplier purchase".
// No recovery path ever confirms an order that is not truly paid,
// so the `order.paid` outbox message — which drives the supplier
// purchase — only ever fires from P3-05's verified confirmation.
// Every action below either confirms through P3-05, releases a
// hold, cancels a stale order, or refuses and reports.
//
// The four stuck states:
//
//   failed — the intent failed (the customer payment failed, or
//     the capture failed — see simulateCaptureFailure on the test
//     provider). Terminal. The order stays 'placed' and the buyer
//     retries with a NEW session: the gate (P3-05) allows it
//     because no active intent remains. Recovery is a check, not
//     a change: `retry` verifies the path is open and says so.
//   expired — the priced quote behind the order expired (or the
//     checkout did), so P3-05 refuses confirmation. Recovery
//     cancels the stale order (audited, reason quote_expired) so
//     the buyer re-places from the cart at fresh prices. It NEVER
//     silently re-prices an order the buyer already saw, and it
//     refuses when the quote still verifies — a payable order is
//     never cancelled by recovery.
//   authorized-only — funds held, never captured. The authorized
//     intent also blocks a new session (the one-active index
//     treats authorized as active, 0018), so the buyer cannot
//     simply retry. Recovery is capture-or-release: capture the
//     hold (then P3-05 confirms, same transaction — a failed
//     confirmation rolls the capture back too) or release it
//     (intent -> cancelled) so the buyer can start again.
//   mismatched — captured money does not equal the order total.
//     NEVER auto-resolved: a captured intent cannot be
//     "released" (the money is taken, not held), and confirming
//     it would be a false purchase. It goes to ops with the
//     numbers; an over-capture is refunded by P3-07, a shortfall
//     is collected or released by hand. Every recovery action on
//     a mismatched intent refuses with needs_manual_review.
//
// findStuckPayments is the ops view over all four states (+ stale
// quotes). recoverPayment is the single action entry point; every
// action is audited (actor 'system').

import { verifyQuote } from "./pricing.mjs";
import { confirmPaidOrder } from "./order-capture.mjs";

function recoveryError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function audit(client, orgId, entityType, entityId, action, details, actorRef) {
  const traceId = await client.query("SELECT current_setting('app.trace_id', true) AS t");
  await client.query(
    `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details, trace_id)
     VALUES ($1, 'system', $2, $3, $4, $5, $6::jsonb, $7)`,
    [orgId, actorRef ?? null, entityType, entityId, action, JSON.stringify(details), traceId.rows[0].t || null],
  );
}

function row(r) {
  return {
    orderId: r.order_id,
    orderNumber: r.order_number,
    intentId: r.intent_id,
    providerIntentId: r.provider_intent_id,
    intentStatus: r.intent_status,
    orderStatus: r.order_status,
    amountMinor: r.amount_minor,
    orderTotalMinor: r.order_total_minor,
    currency: r.currency,
    updatedAt: r.updated_at,
  };
}

// The ops view: every stuck payment, grouped by state. Stale quotes
// are placed orders whose priced quote no longer verifies — checked
// one order at a time (admin list, capped).
export async function findStuckPayments(client, orgId) {
  const { rows: intents } = await client.query(
    `SELECT pi.id AS intent_id, pi.provider_intent_id, pi.status AS intent_status,
            pi.amount_minor, pi.currency, pi.updated_at,
            mo.id AS order_id, mo.order_number, mo.status AS order_status, mo.total_minor AS order_total_minor
       FROM payment_intents pi JOIN merchant_orders mo ON mo.id = pi.order_id
      WHERE pi.status IN ('failed', 'authorized', 'captured', 'succeeded')
      ORDER BY pi.updated_at DESC LIMIT 100`,
  );
  const failed = [];
  const authorizedOnly = [];
  const capturedUnconfirmed = [];
  const mismatched = [];
  for (const r of intents) {
    const entry = row(r);
    if (r.intent_status === "failed" && r.order_status === "placed") failed.push(entry);
    if (r.intent_status === "authorized" && r.order_status === "placed") authorizedOnly.push(entry);
    if ((r.intent_status === "captured" || r.intent_status === "succeeded") && r.order_status === "placed") {
      capturedUnconfirmed.push(entry);
      if (r.amount_minor !== r.order_total_minor) {
        mismatched.push({ ...entry, deltaMinor: r.amount_minor - r.order_total_minor });
      }
    }
  }
  const { rows: placed } = await client.query(
    `SELECT id, order_number, price_quote_id FROM merchant_orders WHERE status = 'placed' AND price_quote_id IS NOT NULL ORDER BY created_at DESC LIMIT 50`,
  );
  const staleQuotes = [];
  for (const order of placed) {
    const check = await verifyQuote(client, { quoteId: order.price_quote_id });
    if (!check.valid) staleQuotes.push({ orderId: order.id, orderNumber: order.order_number, reason: check.reason });
  }
  return { failed, authorizedOnly, capturedUnconfirmed, mismatched, staleQuotes };
}

export async function recoverPayment(client, orgId, provider, { providerIntentId = null, action, orderId = null }) {
  let intent = null;
  if (providerIntentId) {
    const { rows: [found] } = await client.query(
      "SELECT id, order_id, provider, provider_intent_id, amount_minor, currency, status FROM payment_intents WHERE provider_intent_id = $1 FOR UPDATE",
      [providerIntentId],
    );
    if (!found) throw recoveryError("payment_not_found", "no such payment intent");
    intent = found;
  }
  const { rows: [order] } = await client.query(
    "SELECT id, checkout_id, order_number, status, total_minor, currency, price_quote_id FROM merchant_orders WHERE id = $1 FOR UPDATE",
    [orderId ?? intent?.order_id],
  );
  if (!order) throw recoveryError("order_not_found", "no such order in this org");
  if (intent && order.id !== intent.order_id) {
    throw recoveryError("intent_order_mismatch", "this payment intent belongs to a different order");
  }
  // A mismatched capture is never auto-resolved — the money is taken,
  // not held, and confirming it would be a false supplier purchase.
  const isMismatch =
    intent &&
    (intent.status === "captured" || intent.status === "succeeded") &&
    intent.amount_minor !== order.total_minor;
  if (isMismatch) {
    throw recoveryError(
      "needs_manual_review",
      `captured ${intent.amount_minor} ${intent.currency} does not match the order total ${order.total_minor} ${order.currency} — ops must resolve this by hand (over-capture: refund via P3-07; shortfall: collect or release)`,
    );
  }
  if (!intent && action !== "cancel-stale-order") {
    throw recoveryError("payment_not_found", "this recovery action needs a payment intent");
  }

  if (action === "capture") {
    if (intent.status !== "authorized") {
      throw recoveryError("recovery_not_applicable", `only an authorized-only payment can be captured (this one is ${intent.status})`);
    }
    if (order.status !== "placed") {
      throw recoveryError("recovery_not_applicable", `only a placed order can be confirmed (this one is ${order.status})`);
    }
    await provider.capturePayment(client, { providerIntentId });
    const confirmed = await confirmPaidOrder(client, orgId, { providerIntentId });
    await audit(client, orgId, "merchant_orders", order.id, "payment_recovered", {
      action: "capture", provider_intent_id: providerIntentId, order_number: order.order_number,
    }, providerIntentId);
    return { recovered: "captured", order: confirmed.order, alreadyPaid: confirmed.alreadyPaid };
  }

  if (action === "confirm") {
    // Re-run P3-05's confirmation for a captured-but-unconfirmed
    // order (the webhook's confirmation failed earlier, or the
    // capture arrived without one). Still fully verified — a stale
    // quote or an amount mismatch refuses here exactly as in P3-05,
    // so this can never create a false supplier purchase.
    if (intent.status !== "captured" && intent.status !== "succeeded") {
      throw recoveryError("recovery_not_applicable", `only a captured payment can be confirmed (this one is ${intent.status})`);
    }
    if (order.status !== "placed") {
      throw recoveryError("recovery_not_applicable", `only a placed order can be confirmed (this one is ${order.status})`);
    }
    const confirmed = await confirmPaidOrder(client, orgId, { providerIntentId });
    await audit(client, orgId, "merchant_orders", order.id, "payment_recovered", {
      action: "confirm", provider_intent_id: providerIntentId, order_number: order.order_number,
    }, providerIntentId);
    return { recovered: "confirmed", order: confirmed.order, alreadyPaid: confirmed.alreadyPaid };
  }

  if (action === "release") {
    if (intent.status !== "authorized") {
      throw recoveryError("recovery_not_applicable", `only an authorized-only payment can be released (this one is ${intent.status})`);
    }
    // The void is provider-specific (a real PSP voids the hold via
    // its API). Fail closed when the provider cannot void — never
    // silently drop a hold the PSP still thinks it has.
    if (!provider || typeof provider.voidAuthorization !== "function") {
      throw recoveryError("provider_cannot_void", "this provider cannot void a held authorization");
    }
    await provider.voidAuthorization(client, { providerIntentId });
    await audit(client, orgId, "payment_intents", intent.id, "payment_recovered", {
      action: "release", provider_intent_id: providerIntentId, order_number: order.order_number,
    }, providerIntentId);
    return { recovered: "released", orderId: order.id };
  }

  if (action === "cancel-stale-order") {
    if (order.status !== "placed") {
      throw recoveryError("recovery_not_applicable", `only a placed order can be cancelled as stale (this one is ${order.status})`);
    }
    if (!order.price_quote_id) {
      throw recoveryError("recovery_not_applicable", "this order has no priced quote to check for staleness");
    }
    const check = await verifyQuote(client, { quoteId: order.price_quote_id });
    if (check.valid) {
      throw recoveryError("recovery_not_applicable", "the quote still verifies — do not cancel a payable order");
    }
    // A 'created' intent on the order is cancelled with it; a
    // 'processing' intent cannot be machine-cancelled, so it is left
    // to resolve via its own path (webhook / timeout).
    const { rows: [active] } = await client.query(
      "SELECT id, provider_intent_id, status, amount_minor, currency FROM payment_intents WHERE order_id = $1 AND status IN ('created', 'requires_action', 'processing', 'authorized') ORDER BY created_at DESC LIMIT 1",
      [order.id],
    );
    if (active && active.status === "created") {
      await client.query("UPDATE payment_intents SET status = 'cancelled' WHERE id = $1", [active.id]);
      await client.query(
        "INSERT INTO payment_events (payment_intent_id, event_type, provider_event_id, amount_minor, currency, payload) VALUES ($1, 'cancelled', $2, $3, $4, $5::jsonb) ON CONFLICT DO NOTHING",
        [active.id, `system_cancelled_${active.provider_intent_id}`, active.amount_minor, active.currency, JSON.stringify({ reason: "stale-order-recovery" })],
      );
    }
    await client.query("UPDATE merchant_orders SET status = 'cancelled' WHERE id = $1", [order.id]);
    await audit(client, orgId, "merchant_orders", order.id, "order_cancelled", {
      action: "cancel-stale-order", reason: check.reason, provider_intent_id: providerIntentId, order_number: order.order_number,
    }, providerIntentId);
    return { recovered: "stale-order-cancelled", orderId: order.id, reason: check.reason };
  }

  if (action === "retry") {
    if (intent.status !== "failed") {
      throw recoveryError("recovery_not_applicable", `only a failed payment can be retried this way (this one is ${intent.status})`);
    }
    if (order.status !== "placed") {
      throw recoveryError("recovery_not_applicable", `only a placed order can be retried (this one is ${order.status})`);
    }
    const { rows: [active] } = await client.query(
      "SELECT id FROM payment_intents WHERE order_id = $1 AND status IN ('created', 'requires_action', 'processing', 'authorized') LIMIT 1",
      [order.id],
    );
    if (active) {
      throw recoveryError("recovery_not_applicable", "an active payment intent still exists for this order — release it first");
    }
    return { recovered: "retry-ready", orderId: order.id, canRetry: true };
  }

  throw recoveryError("unknown_recovery_action", `unknown recovery action: ${action}`);
}
