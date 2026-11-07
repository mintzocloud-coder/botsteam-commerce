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
import { confirmPaidOrder, recordChargeback, resolveChargeback, pspWebhookEventSchema, setTraceId, webhookReceiptSchema } from "@botsteam-commerce/commerce-core";
import { recordEventSafe } from "@botsteam-commerce/commerce-core";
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

// Chargeback events (P3-07): the bank telling us money was taken
// (opened) or the dispute resolved (won / lost). They do NOT move the
// intent — they open / resolve a chargebacks row.
const CHARGEBACK_EVENT_TARGETS = {
  "chargeback.opened": "opened",
  "chargeback.won": "won",
  "chargeback.lost": "lost",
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
    const chargebackTarget = CHARGEBACK_EVENT_TARGETS[body.type];
    let applied = false;
    let applyError = null;
    if (chargebackTarget) {
      // A chargeback event is NOT an intent transition: the amount is
      // the disputed amount (not the intent total), so the amount
      // check below must not run. A failure is recorded, not fatal —
      // the provider said it, the event row keeps it.
      //
      // The branch runs behind a SAVEPOINT: a statement error inside
      // recordChargeback / resolveChargeback (e.g. a concurrent
      // redelivery hitting the UNIQUE index) aborts the Postgres
      // transaction, and the event INSERT below must still run.
      await client.query("SAVEPOINT chargeback_event");
      try {
        if (body.type === "chargeback.opened") {
          if (!body.chargeback_id) throw new Error("chargeback.opened needs a chargeback_id");
          await recordChargeback(client, intent.org_id, {
            providerIntentId: body.provider_intent_id,
            amountMinor: body.amount_minor,
            feeMinor: body.fee_minor ?? 0,
            reason: body.reason ?? "chargeback opened by the bank",
            providerChargebackId: body.chargeback_id,
          });
        } else {
          if (!body.chargeback_id) throw new Error(`${body.type} needs a chargeback_id`);
          const { rows: [cb] } = await client.query(
            "SELECT id FROM chargebacks WHERE provider_chargeback_id = $1",
            [body.chargeback_id],
          );
          if (!cb) throw new Error(`no recorded chargeback '${body.chargeback_id}' to resolve`);
          await resolveChargeback(client, intent.org_id, { chargebackId: cb.id, outcome: chargebackTarget });
        }
        applied = true;
        await client.query("RELEASE SAVEPOINT chargeback_event");
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT chargeback_event");
        applyError = `chargeback ${body.type} failed: ${err.message}`;
      }
    } else if (!target) {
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
        if (target === "captured" || target === "failed") {
          await recordEventSafe(client, intent.org_id, { type: target === "captured" ? "payment_captured" : "payment_failed", sourceEventId: `payment_event:${body.event_id}`, occurredAt: new Date(), payload: { providerIntentId: body.provider_intent_id, amountMinor: body.amount_minor, currency: body.currency } });
        }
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
      // Same SAVEPOINT shape as the chargeback branch above: a
      // statement error inside the confirmation must not abort the
      // transaction the event row still needs.
      await client.query("SAVEPOINT order_confirmation");
      try {
        await confirmPaidOrder(client, intent.org_id, { providerIntentId: body.provider_intent_id });
        await client.query("RELEASE SAVEPOINT order_confirmation");
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT order_confirmation");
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
