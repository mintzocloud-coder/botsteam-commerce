// @botsteam-commerce/psp — test-mode PSP adapter (P3-01).
//
// A REAL adapter, not a mock: it implements the full PaymentProvider
// interface against the real payment_intents / payment_events / refunds
// tables, walks the real table-driven state machine, and enforces the real
// DB fences (intent amount = order total, cumulative refunds <= order
// total, one active intent per order). What it does NOT do is touch a live
// PSP: there is no network call, no real money, and every provider ref is
// prefixed `test_`, so a test intent can never be confused with a
// razorpay/stripe intent.
//
// The adapter is also the stand-in the rest of the system is built against
// until P3-04 wires a real PSP in test mode: the API, the storefront and
// the workflows call the interface, never the test provider directly.
//
// Test-only simulation: a real PSP's customer action (pay / fail / 3DS)
// happens on the provider's hosted page. The test provider exposes
// `simulateCustomerPayment` so tests can drive the same transitions without
// a hosted page. It is NOT part of the interface, it is never exposed via
// any API route, and a real adapter does not have it.
//
// Money: integer minor units everywhere; the amount and currency always come
// from the order row in the DB — the caller can never supply a price.
// Secrets: the webhook secret is passed in by the caller (vault/env in
// production wiring, a test value in tests). It is never read from or
// written to the DB.

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  buyerContextSchema,
  paymentAuthoritativeStateSchema,
  paymentSessionSchema,
  refundAuthoritativeStateSchema,
  settlementBatchSchema,
  verifiedCallbackSchema,
} from "../../commerce-core/src/validation.mjs";
import { isPaidState } from "./index.mjs";

const SIGNATURE_HEADER = "x-test-signature";
const TIMESTAMP_HEADER = "x-test-timestamp";
const EVENT_ID_HEADER = "x-test-event-id";
// Stripe/Razorpay both use a 5-minute replay tolerance; the test provider
// matches it so P3-03's replay tests exercise the real rule.
const REPLAY_TOLERANCE_SECONDS = 300;

function pspError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function header(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === "function") return headers.get(name) ?? undefined;
  return headers[name];
}

async function findIntent(client, providerIntentId) {
  const { rows } = await client.query(
    "SELECT id, order_id, provider, provider_intent_id, amount_minor, currency, status FROM payment_intents WHERE provider_intent_id = $1 FOR UPDATE",
    [providerIntentId],
  );
  return rows[0] ?? null;
}

function authoritativeState(intent) {
  return paymentAuthoritativeStateSchema.parse({
    provider: "test",
    providerIntentId: intent.provider_intent_id,
    orderId: intent.order_id,
    status: intent.status,
    amountMinor: intent.amount_minor,
    currency: intent.currency,
    capturedAmountMinor: isPaidState(intent.status) ? intent.amount_minor : 0,
  });
}

async function insertEvent(client, intent, eventType, providerEventId) {
  await client.query(
    "INSERT INTO payment_events (payment_intent_id, event_type, provider_event_id, amount_minor, currency, payload) VALUES ($1, $2, $3, $4, $5, $6::jsonb) ON CONFLICT DO NOTHING",
    [intent.id, eventType, providerEventId, intent.amount_minor, intent.currency, JSON.stringify({ provider: "test" })],
  );
}

export function createTestProvider({ webhookSecret }) {
  if (typeof webhookSecret !== "string" || webhookSecret.length === 0) {
    throw pspError("psp_config", "test provider needs a webhook secret (passed in, never from the DB)");
  }

  return {
    provider: "test",

    // Create a checkout session for an order. The amount and currency come
    // from the order row — the buyer context carries identity only, never a
    // price. A second session for the same order fails while one is active
    // (DB partial unique index).
    async createCheckoutSession(client, { orderId, buyer }) {
      // Buyer identity only — the price never comes from the caller.
      buyerContextSchema.parse(buyer);
      const { rows } = await client.query(
        "SELECT id, total_minor, currency FROM merchant_orders WHERE id = $1",
        [orderId],
      );
      const order = rows[0];
      if (!order) throw pspError("order_not_found", "no such order in this org");
      const providerIntentId = `test_pi_${randomUUID()}`;
      const { rows: intentRows } = await client.query(
        "INSERT INTO payment_intents (order_id, provider, provider_intent_id, amount_minor, currency, status) VALUES ($1, 'test', $2, $3, $4, 'created') RETURNING id, order_id, provider, provider_intent_id, amount_minor, currency, status",
        [orderId, providerIntentId, order.total_minor, order.currency],
      );
      const intent = intentRows[0];
      await insertEvent(client, intent, "intent_created", `test_evt_intent_created_${providerIntentId}`);
      return paymentSessionSchema.parse({
        provider: "test",
        providerIntentId,
        orderId,
        amountMinor: order.total_minor,
        currency: order.currency,
        status: "created",
      });
    },

    // Test-only: drive the customer side of the payment, the way a real
    // PSP's hosted page would. outcome 'authorized' walks
    // created/requires_action -> processing -> authorized; 'failed' walks to
    // failed; 'requires_action' walks created -> requires_action. Never
    // exposed via any API route. P3-06 extends this with capture failures.
    async simulateCustomerPayment(client, { providerIntentId, outcome }) {
      const intent = await findIntent(client, providerIntentId);
      if (!intent) throw pspError("payment_not_found", "no such payment intent");
      if (intent.status === "authorized" && outcome === "authorized") {
        return authoritativeState(intent);
      }
      if (intent.status === "requires_action" && outcome === "requires_action") {
        return authoritativeState(intent);
      }
      const preAuthorized = ["created", "requires_action", "processing"];
      if (!preAuthorized.includes(intent.status)) {
        throw pspError("payment_not_payable", `cannot simulate ${outcome} from ${intent.status}`);
      }
      if (outcome === "requires_action") {
        if (intent.status !== "created") {
          throw pspError("payment_not_payable", `cannot simulate requires_action from ${intent.status}`);
        }
        await client.query("UPDATE payment_intents SET status = 'requires_action', updated_at = now() WHERE id = $1", [intent.id]);
        return authoritativeState({ ...intent, status: "requires_action" });
      }
      if (outcome === "failed") {
        await client.query("UPDATE payment_intents SET status = 'failed', updated_at = now() WHERE id = $1", [intent.id]);
        await insertEvent(client, intent, "failed", `test_evt_failed_${providerIntentId}`);
        return authoritativeState({ ...intent, status: "failed" });
      }
      if (outcome === "authorized") {
        // Walk the machine one legal step at a time; the trigger validates each.
        if (intent.status === "created" || intent.status === "requires_action") {
          await client.query("UPDATE payment_intents SET status = 'processing', updated_at = now() WHERE id = $1", [intent.id]);
        }
        await client.query("UPDATE payment_intents SET status = 'authorized', updated_at = now() WHERE id = $1", [intent.id]);
        await insertEvent(client, intent, "authorized", `test_evt_authorized_${providerIntentId}`);
        return authoritativeState({ ...intent, status: "authorized" });
      }
      throw pspError("payment_not_payable", `unknown simulation outcome: ${outcome}`);
    },

    // Test-only: void a held authorization, the way a real PSP's void
    // call would. NOT part of the interface — P3-06's recovery
    // refuses to release when the provider cannot void (fail-closed).
    async voidAuthorization(client, { providerIntentId }) {
      const intent = await findIntent(client, providerIntentId);
      if (!intent) throw pspError("payment_not_found", "no such payment intent");
      if (intent.status === "cancelled") return authoritativeState(intent);
      if (intent.status !== "authorized") {
        throw pspError("payment_not_voidable", `cannot void a ${intent.status} intent — only an authorized hold can be voided`);
      }
      await client.query("UPDATE payment_intents SET status = 'cancelled', updated_at = now() WHERE id = $1", [intent.id]);
      await insertEvent(client, intent, "cancelled", `test_evt_voided_${providerIntentId}`);
      return authoritativeState({ ...intent, status: "cancelled" });
    },

    // Test-only: the capture itself fails (issuer declines at
    // capture, PSP error). Walks authorized -> failed. P3-06's
    // capture-failure simulation, promised by P3-01.
    async simulateCaptureFailure(client, { providerIntentId }) {
      const intent = await findIntent(client, providerIntentId);
      if (!intent) throw pspError("payment_not_found", "no such payment intent");
      if (intent.status !== "authorized") {
        throw pspError("payment_not_capturable", `cannot fail a capture from ${intent.status} — authorize first`);
      }
      await client.query("UPDATE payment_intents SET status = 'failed', updated_at = now() WHERE id = $1", [intent.id]);
      await insertEvent(client, intent, "failed", `test_evt_capture_failed_${providerIntentId}`);
      return authoritativeState({ ...intent, status: "failed" });
    },

    // The authoritative state, read from our own intent row. A real adapter
    // asks the PSP; the test provider IS the PSP, so the row is the truth.
    async queryPayment(client, { providerIntentId }) {
      const intent = await findIntent(client, providerIntentId);
      if (!intent) throw pspError("payment_not_found", "no such payment intent");
      return authoritativeState(intent);
    },

    // Capture held funds. Idempotent: capturing an already-captured (or
    // succeeded) intent returns its current state and writes no second
    // event. Capturing anything that is not authorized is refused — an
    // authorized-only intent must never be treated as captured.
    async capturePayment(client, { providerIntentId }) {
      const intent = await findIntent(client, providerIntentId);
      if (!intent) throw pspError("payment_not_found", "no such payment intent");
      if (intent.status === "captured" || intent.status === "succeeded") {
        return authoritativeState(intent);
      }
      if (intent.status !== "authorized") {
        throw pspError("payment_not_authorized", `cannot capture a ${intent.status} intent — authorize first`);
      }
      await client.query("UPDATE payment_intents SET status = 'captured', updated_at = now() WHERE id = $1", [intent.id]);
      await insertEvent(client, intent, "captured", `test_evt_captured_${providerIntentId}`);
      return authoritativeState({ ...intent, status: "captured" });
    },

    // Refund part or all of a captured payment. The DB ceiling trigger
    // enforces cumulative (pending + succeeded) refunds <= order total;
    // the adapter maps that fence to refund_exceeds_total. A refund is a
    // refunds row + a payment_events 'refunded' row, in the same tx.
    // The test provider settles instantly, so the refund is 'succeeded'.
    async refundPayment(client, { providerIntentId, amountMinor, reason }) {
      const intent = await findIntent(client, providerIntentId);
      if (!intent) throw pspError("payment_not_found", "no such payment intent");
      if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
        throw pspError("invalid_refund_amount", "refund amount must be a positive integer in minor units");
      }
      if (typeof reason !== "string" || reason.trim().length === 0) {
        throw pspError("invalid_refund_reason", "refund needs a non-empty reason");
      }
      const providerRefundId = `test_re_${randomUUID()}`;
      let refundId;
      try {
        const { rows } = await client.query(
          "INSERT INTO refunds (order_id, payment_intent_id, amount_minor, currency, status, provider_refund_id) VALUES ($1, $2, $3, $4, 'pending', $5) RETURNING id",
          [intent.order_id, intent.id, amountMinor, intent.currency, providerRefundId],
        );
        refundId = rows[0].id;
        // The test provider settles instantly: pending -> succeeded in the
        // same tx, walking the machine one legal step at a time.
        await client.query("UPDATE refunds SET status = 'succeeded', updated_at = now() WHERE id = $1", [refundId]);
      } catch (error) {
        if (/cumulative refunds would exceed/.test(error.message)) {
          throw pspError("refund_exceeds_total", "cumulative refunds would exceed the order total");
        }
        throw error;
      }
      await insertEvent(client, intent, "refunded", `test_evt_refunded_${refundId}`);
      return refundAuthoritativeStateSchema.parse({
        provider: "test",
        providerRefundId,
        refundId,
        paymentIntentId: intent.id,
        amountMinor,
        currency: intent.currency,
        status: "succeeded",
      });
    },

    async queryRefund(client, { providerRefundId }) {
      const { rows } = await client.query(
        "SELECT id, payment_intent_id, amount_minor, currency, status FROM refunds WHERE provider_refund_id = $1",
        [providerRefundId],
      );
      const refund = rows[0];
      if (!refund) throw pspError("refund_not_found", "no such refund");
      return refundAuthoritativeStateSchema.parse({
        provider: "test",
        providerRefundId,
        refundId: refund.id,
        paymentIntentId: refund.payment_intent_id,
        amountMinor: refund.amount_minor,
        currency: refund.currency,
        status: refund.status,
      });
    },

    // The test provider holds no external settlements: there is no PSP
    // account to settle from. This empty list is a true report, not a
    // stub — P3-08 builds the settlement import against real PSPs.
    async listSettlements(client, { from, to }) {
      const parsed = settlementBatchSchema
        .pick({ rangeStart: true, rangeEnd: true })
        .parse({ rangeStart: from, rangeEnd: to });
      if (new Date(parsed.rangeStart) > new Date(parsed.rangeEnd)) {
        throw pspError("invalid_settlement_range", "settlement range start must not be after its end");
      }
      return [];
    },

    // TEST-ONLY: build the settlement batch the PSP *would* report for
    // a window, from our own records — one line per captured event,
    // one per succeeded refund, one per chargeback fee. The batch is
    // the PSP's claim as it should be, so importing it reconciles
    // clean; pass `overrides` to tamper with the totals (a variance
    // test). Never exposed through any API route.
    async simulateSettlementBatch(client, { from, to, currency = "USD", batchId = `test_settle_${randomUUID()}`, overrides = {} }) {
      const parsed = settlementBatchSchema
        .pick({ rangeStart: true, rangeEnd: true })
        .parse({ rangeStart: from, rangeEnd: to });
      if (new Date(parsed.rangeStart) > new Date(parsed.rangeEnd)) {
        throw pspError("invalid_settlement_range", "settlement range start must not be after its end");
      }
      const { rows: events } = await client.query(
        `SELECT provider_event_id, amount_minor FROM payment_events
          WHERE event_type = 'captured' AND currency = $1 AND received_at >= $2 AND received_at < $3 ORDER BY received_at`,
        [currency, parsed.rangeStart, parsed.rangeEnd],
      );
      const { rows: refunds } = await client.query(
        `SELECT provider_refund_id, amount_minor FROM refunds
          WHERE status = 'succeeded' AND currency = $1 AND created_at >= $2 AND created_at < $3 ORDER BY created_at`,
        [currency, parsed.rangeStart, parsed.rangeEnd],
      );
      const { rows: chargebacks } = await client.query(
        `SELECT provider_chargeback_id, fee_minor FROM chargebacks
          WHERE fee_minor > 0 AND currency = $1 AND created_at >= $2 AND created_at < $3 ORDER BY created_at`,
        [currency, parsed.rangeStart, parsed.rangeEnd],
      );
      const lines = [
        ...events.map((e) => ({ refType: "capture", ref: e.provider_event_id, amountMinor: e.amount_minor, feeMinor: 0, taxMinor: 0 })),
        ...refunds.map((r) => ({ refType: "refund", ref: r.provider_refund_id, amountMinor: -r.amount_minor, feeMinor: 0, taxMinor: 0 })),
        ...chargebacks.map((cb) => ({ refType: "chargeback_fee", ref: cb.provider_chargeback_id, amountMinor: 0, feeMinor: cb.fee_minor, taxMinor: 0 })),
      ];
      const capturedMinor = events.reduce((sum, e) => sum + e.amount_minor, 0);
      const refundedMinor = refunds.reduce((sum, r) => sum + r.amount_minor, 0);
      const feesMinor = chargebacks.reduce((sum, cb) => sum + cb.fee_minor, 0);
      return settlementBatchSchema.parse({
        provider: "test",
        batchId,
        rangeStart: parsed.rangeStart,
        rangeEnd: parsed.rangeEnd,
        currency,
        capturedMinor,
        refundedMinor,
        feesMinor,
        payoutMinor: capturedMinor - refundedMinor - feesMinor,
        settlementCount: events.length,
        lines,
        ...overrides,
      });
    },

    // Verify a webhook callback signature on the UNALTERED raw body.
    // HMAC-SHA256(secret, raw body), hex, compared in constant time.
    // Verified only when the signature matches AND the timestamp is within
    // 5 minutes AND an event id is present. Stateless: dedup of a replayed
    // event id is P3-03's inbox job, not this check.
    verifyCallbackSignature(rawBody, headers) {
      const signature = header(headers, SIGNATURE_HEADER);
      const timestamp = header(headers, TIMESTAMP_HEADER);
      const eventId = header(headers, EVENT_ID_HEADER);
      let verified = false;
      if (typeof signature === "string" && typeof timestamp === "string" && typeof eventId === "string" && eventId.length > 0) {
        const ts = Number(timestamp);
        const nowSec = Math.floor(Date.now() / 1000);
        if (Number.isFinite(ts) && Math.abs(nowSec - ts) <= REPLAY_TOLERANCE_SECONDS) {
          const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody);
          const expected = createHmac("sha256", webhookSecret).update(body).digest("hex");
          const a = Buffer.from(signature, "utf8");
          const b = Buffer.from(expected, "utf8");
          verified = a.length === b.length && timingSafeEqual(a, b);
        }
      }
      return verifiedCallbackSchema.parse({
        verified,
        eventId: verified ? eventId : null,
        provider: "test",
      });
    },
  };
}
