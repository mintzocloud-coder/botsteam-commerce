// @botsteam-commerce/api — PSP webhook inbox (P3-03).
//
// POST /webhooks/psp/:provider is the one unauthenticated API route:
// there is no Bearer <redacted> the provider signs with the secret instead.
// The flow, in order:
//
//   1. The provider must be one the system knows (only 'test' until
//      P3-04 wires a real PSP in test mode) — anything else is a 404.
//   2. The signature is verified on the UNALTERED raw body with the
//      P3-01 primitive (HMAC-SHA256, 5-minute replay tolerance, event
//      id required). A failure is a 401 that says nothing about which
//      check failed. The secret comes from the environment
//      (PSP_TEST_WEBHOOK_SECRET — vault-injected in production, never
//      from the DB, never logged).
//   3. The body is parsed and validated against pspWebhookEventSchema
//      (the allowlist — unknown fields are stripped before storage),
//      and the header event id must equal the body's event id.
//   4. The intent is resolved by provider ref through the SECURITY
//      DEFINER resolver (the webhook knows the ref, not the org).
//   5. Inside the intent's org transaction, with the intent row
//      locked: a redelivery (same intent + event id) returns 200 with
//      duplicate: true and writes nothing; otherwise the event is
//      recorded in payment_events and applied to the intent ONLY when
//      its type drives a legal transition from the CURRENT status AND
//      its amount/currency match the intent. Anything else is still
//      recorded (the provider said it — keep it) with applied=false
//      and apply_error naming the reason, and the intent does not
//      move. Mismatched-amount recovery is P3-06's job. P3-05: a
//      captured event that applies ALSO confirms the order in the
//      same transaction (confirmPaidOrder); a confirmation failure
//      is recorded in the event payload and never changes the
//      receipt.
//
// The endpoint always answers 200 for a verified event the system
// received — even one it refused to apply — so the provider stops
// retrying a delivery it will never accept. Only verification and
// routing failures are 4xx/5xx.

import { withTransaction } from "@botsteam-commerce/db";
import { confirmPaidOrder, pspWebhookEventSchema, setTraceId, webhookReceiptSchema } from "@botsteam-commerce/commerce-core";
import { createTestProvider } from "@botsteam-commerce/psp";
import { ApiError, setOrg } from "./auth.mjs";

// Event types that drive a payment-intent transition, and the status
// each one targets. intent_created / refunded are record-only: the
// first is written by the session flow itself, the second is driven
// by the refund flow (P3-07).
const INTENT_EVENT_TARGETS = {
  authorized: "authorized",
  captured: "captured",
  failed: "failed",
  cancelled: "cancelled",
};

function receipt({ applied, duplicate, reason }) {
  return webhookReceiptSchema.parse({ received: true, applied, duplicate, reason: reason ?? null });
}

export async function handlePspWebhook(pool, { provider, rawBody, headers, traceId }) {
  if (provider !== "test") {
    throw new ApiError(404, "webhook_not_found", `no webhook endpoint for provider '${provider}'`);
  }
  const secret = process.env.PSP_TEST_WEBHOOK_SECRET;
  if (typeof secret !== "string" || secret.length === 0) {
    throw new ApiError(500, "webhook_not_configured", "PSP_TEST_WEBHOOK_SECRET is not set");
  }
  const testProvider = createTestProvider({ webhookSecret: secret });
  const check = testProvider.verifyCallbackSignature(rawBody, headers);
  if (!check.verified) {
    throw new ApiError(401, "webhook_unauthorized", "webhook signature verification failed");
  }
  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    throw new ApiError(400, "invalid_json", "webhook body is not valid JSON");
  }
  const parsed = pspWebhookEventSchema.safeParse(event);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new ApiError(400, "validation_error", `${first.path.join(".")}: ${first.message}`);
  }
  const body = parsed.data;
  if (body.event_id !== check.eventId) {
    throw new ApiError(401, "webhook_unauthorized", "webhook event id does not match the signed header");
  }
  const { rows: [intent] } = await pool.query("SELECT * FROM resolve_payment_intent_by_ref($1, $2)", [
    provider,
    body.provider_intent_id,
  ]);
  if (!intent) {
    throw new ApiError(404, "webhook_not_found", "no payment intent for this provider reference");
  }

  return withTransaction(pool, async (client) => {
    await setOrg(client, intent.org_id);
    if (traceId) await setTraceId(client, traceId);
    // Lock the intent row: no concurrent transition can interleave
    // between the legality check and the UPDATE below.
    const { rows: [locked] } = await client.query(
      "SELECT id, status, amount_minor, currency FROM payment_intents WHERE id = $1 FOR UPDATE",
      [intent.intent_id],
    );
    if (!locked) throw new ApiError(404, "webhook_not_found", "payment intent no longer exists");
    // Dedup fast path: the UNIQUE (payment_intent_id, provider_event_id)
    // is the backstop for a concurrent redelivery (see the INSERT below).
    const { rows: [existing] } = await client.query(
      "SELECT id FROM payment_events WHERE payment_intent_id = $1 AND provider_event_id = $2",
      [locked.id, body.event_id],
    );
    if (existing) return receipt({ applied: false, duplicate: true, reason: "duplicate delivery" });

    const target = INTENT_EVENT_TARGETS[body.type];
    let applied = false;
    let applyError = null;
    if (!target) {
      applyError = `event type '${body.type}' does not drive a payment-intent transition`;
    } else if (body.amount_minor !== locked.amount_minor || body.currency !== locked.currency) {
      applyError = `event amount ${body.amount_minor} ${body.currency} does not match the intent ${locked.amount_minor} ${locked.currency}`;
    } else {
      const { rows: [legal] } = await client.query(
        "SELECT 1 FROM state_transitions WHERE entity = 'payment_intents' AND from_status = $1 AND to_status = $2",
        [locked.status, target],
      );
      if (!legal) {
        applyError = `illegal status transition ${locked.status} -> ${target} for payment_intents`;
      } else {
        // The machine trigger re-checks this UPDATE; if the check above
        // and the trigger ever disagreed, the trigger wins (500 = a bug).
        await client.query("UPDATE payment_intents SET status = $1 WHERE id = $2", [target, locked.id]);
        applied = true;
      }
    }
    const payload = { ...body, provider_timestamp: headers["x-test-timestamp"] ?? headers["X-Test-Timestamp"] ?? null };
    // P3-05: a captured event also confirms the order, in the same
    // transaction — the intent move and the order confirmation are
    // atomic. A confirmation failure must NOT fail the webhook and
    // must NOT change the receipt (the provider said the capture
    // happened; the intent already moved): it is recorded in the
    // event payload and left for P3-06 recovery, while the order
    // stays 'placed'.
    let orderConfirmationError = null;
    if (applied && target === "captured") {
      try {
        await confirmPaidOrder(client, intent.org_id, { providerIntentId: body.provider_intent_id });
      } catch (err) {
        orderConfirmationError = `order confirmation failed: ${err.message}`;
      }
    }
    if (orderConfirmationError) payload.order_confirmation_error = orderConfirmationError;
    let duplicate = false;
    await client
      .query(
        `INSERT INTO payment_events (payment_intent_id, event_type, provider_event_id, amount_minor, currency, payload, applied, apply_error)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
        [locked.id, body.type, body.event_id, body.amount_minor, body.currency, JSON.stringify(payload), applied, applyError],
      )
      .catch((err) => {
        if (err.code === "23505") {
          // A concurrent redelivery inserted first: the first one won.
          // (The legality check above already prevented a second
          // transition — the row lock serializes the two deliveries.)
          duplicate = true;
          return;
        }
        throw err;
      });
    if (duplicate) return receipt({ applied: false, duplicate: true, reason: "duplicate delivery" });
    return receipt({ applied, duplicate: false, reason: applyError });
  });
}
