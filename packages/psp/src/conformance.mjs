// @botsteam-commerce/psp — provider conformance suite (P3-01).
//
// Any adapter that claims the PaymentProvider interface must pass this
// suite, against the real database. It is the gate a Razorpay/Stripe
// adapter goes through in P3-04 (in test mode) before it may replace the
// test provider. The suite is adapter-agnostic: it only calls the seven
// interface methods, plus `simulateCustomerPayment` on the test provider to
// drive the PSP side of a payment (a real adapter's customer action
// happens on the provider's hosted page instead).
//
// The checks that matter most:
//   - the session amount always comes from the order row (P3-02's spoof
//     fence starts here: the interface takes no amount at all);
//   - authorized is NOT paid (capturedAmountMinor 0, isPaidState false);
//   - capture is idempotent (one 'captured' event, ever);
//   - refunds can never exceed the order total;
//   - a forged, stale or event-less webhook never verifies.

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { assertProviderShape, isPaidState } from "./index.mjs";

export async function runProviderConformance({ provider, newOrder, webhookSecret }) {
  const checks = [];
  async function check(name, fn) {
    try {
      await fn();
      checks.push({ name, ok: true });
    } catch (error) {
      checks.push({ name, ok: false, error: error.message });
    }
  }

  await check("shape: all seven interface methods exist", async () => {
    assertProviderShape(provider);
  });

  // One order drives the create -> authorize -> capture -> refund arc.
  const order = await newOrder();
  let session;
  await check("create: session amount/currency come from the order total", async () => {
    session = await order.run((client) =>
      provider.createCheckoutSession(client, { orderId: order.orderId, buyer: { email: "buyer@example.test", name: "Test Buyer" } }),
    );
    assert.equal(session.provider, "test");
    assert.equal(session.orderId, order.orderId);
    assert.equal(session.amountMinor, order.totalMinor);
    assert.equal(session.currency, order.currency);
    assert.equal(session.status, "created");
    const row = await order.run((client) =>
      client.query("SELECT provider, amount_minor, currency, status FROM payment_intents WHERE provider_intent_id = $1", [session.providerIntentId]),
    );
    assert.equal(row.rows[0].provider, "test");
    assert.equal(row.rows[0].amount_minor, order.totalMinor);
    assert.equal(row.rows[0].status, "created");
  });

  await check("create: a second session while one is active is refused", async () => {
    await assert.rejects(
      order.run((client) =>
        provider.createCheckoutSession(client, { orderId: order.orderId, buyer: { email: "buyer@example.test" } }),
      ),
      /duplicate key value/,
    );
  });

  await check("query: authoritative state matches the intent row", async () => {
    const state = await order.run((client) => provider.queryPayment(client, { providerIntentId: session.providerIntentId }));
    assert.equal(state.status, "created");
    assert.equal(state.amountMinor, order.totalMinor);
    assert.equal(state.capturedAmountMinor, 0);
  });

  await check("capture before authorize is refused", async () => {
    await assert.rejects(
      order.run((client) => provider.capturePayment(client, { providerIntentId: session.providerIntentId })),
      (error) => error.code === "payment_not_authorized",
    );
    const state = await order.run((client) => provider.queryPayment(client, { providerIntentId: session.providerIntentId }));
    assert.equal(state.status, "created");
  });

  await check("authorized is NOT paid", async () => {
    const state = await order.run((client) =>
      provider.simulateCustomerPayment(client, { providerIntentId: session.providerIntentId, outcome: "authorized" }),
    );
    assert.equal(state.status, "authorized");
    assert.equal(state.capturedAmountMinor, 0);
    assert.equal(isPaidState(state.status), false);
  });

  await check("capture: authorized -> captured is paid, exactly once", async () => {
    const state = await order.run((client) => provider.capturePayment(client, { providerIntentId: session.providerIntentId }));
    assert.equal(state.status, "captured");
    assert.equal(isPaidState(state.status), true);
    assert.equal(state.capturedAmountMinor, order.totalMinor);
    const { rows } = await order.run((client) =>
      client.query(
        "SELECT COUNT(*)::int AS n FROM payment_events pe JOIN payment_intents pi ON pi.id = pe.payment_intent_id WHERE pi.provider_intent_id = $1 AND pe.event_type = 'captured'",
        [session.providerIntentId],
      ),
    );
    assert.equal(rows[0].n, 1);
  });

  await check("capture is idempotent", async () => {
    const again = await order.run((client) => provider.capturePayment(client, { providerIntentId: session.providerIntentId }));
    assert.equal(again.status, "captured");
    assert.equal(again.capturedAmountMinor, order.totalMinor);
    const { rows } = await order.run((client) =>
      client.query(
        "SELECT COUNT(*)::int AS n FROM payment_events pe JOIN payment_intents pi ON pi.id = pe.payment_intent_id WHERE pi.provider_intent_id = $1 AND pe.event_type = 'captured'",
        [session.providerIntentId],
      ),
    );
    assert.equal(rows[0].n, 1);
  });

  await check("create: a new session is allowed after the first is captured", async () => {
    // The one-active index only bars concurrent ACTIVE intents. Whether a
    // paid order may take a second payment is an API-level gate (P3-05);
    // at the adapter level the machine allows a fresh attempt.
    const second = await order.run((client) =>
      provider.createCheckoutSession(client, { orderId: order.orderId, buyer: { email: "buyer@example.test" } }),
    );
    assert.notEqual(second.providerIntentId, session.providerIntentId);
    assert.equal(second.status, "created");
  });

  let firstRefund;
  await check("refund: partial, then remainder, then over-refund refused", async () => {
    firstRefund = await order.run((client) =>
      provider.refundPayment(client, { providerIntentId: session.providerIntentId, amountMinor: 1000, reason: "test partial refund" }),
    );
    assert.equal(firstRefund.status, "succeeded");
    assert.equal(firstRefund.amountMinor, 1000);
    const rest = await order.run((client) =>
      provider.refundPayment(client, { providerIntentId: session.providerIntentId, amountMinor: order.totalMinor - 1000, reason: "test remainder refund" }),
    );
    assert.equal(rest.status, "succeeded");
    await assert.rejects(
      order.run((client) =>
        provider.refundPayment(client, { providerIntentId: session.providerIntentId, amountMinor: 1, reason: "test over-refund" }),
      ),
      (error) => error.code === "refund_exceeds_total",
    );
  });

  await check("refund: query returns the refund; bad amounts refused", async () => {
    const found = await order.run((client) => provider.queryRefund(client, { providerRefundId: firstRefund.providerRefundId }));
    assert.equal(found.refundId, firstRefund.refundId);
    assert.equal(found.amountMinor, 1000);
    await assert.rejects(
      order.run((client) =>
        provider.refundPayment(client, { providerIntentId: session.providerIntentId, amountMinor: 0, reason: "zero" }),
      ),
      (error) => error.code === "invalid_refund_amount",
    );
    await assert.rejects(
      order.run((client) =>
        provider.refundPayment(client, { providerIntentId: session.providerIntentId, amountMinor: 1, reason: "   " }),
      ),
      (error) => error.code === "invalid_refund_reason",
    );
  });

  await check("webhook: valid signature verifies; forged/stale/event-less do not", async () => {
    const body = Buffer.from(JSON.stringify({ type: "test.event", id: "evt_1" }), "utf8");
    const nowSec = Math.floor(Date.now() / 1000);
    const sign = (secret, raw, ts) => createHmac("sha256", secret).update(raw).digest("hex");
    const good = provider.verifyCallbackSignature(body, {
      "x-test-signature": sign(webhookSecret, body, nowSec),
      "x-test-timestamp": String(nowSec),
      "x-test-event-id": "evt_1",
    });
    assert.equal(good.verified, true);
    assert.equal(good.eventId, "evt_1");
    const forged = provider.verifyCallbackSignature(Buffer.from(JSON.stringify({ type: "test.event", id: "evt_2" }), "utf8"), {
      "x-test-signature": sign(webhookSecret, body, nowSec),
      "x-test-timestamp": String(nowSec),
      "x-test-event-id": "evt_2",
    });
    assert.equal(forged.verified, false);
    const wrongSecret = provider.verifyCallbackSignature(body, {
      "x-test-signature": sign("wrong-secret", body, nowSec),
      "x-test-timestamp": String(nowSec),
      "x-test-event-id": "evt_1",
    });
    assert.equal(wrongSecret.verified, false);
    const stale = provider.verifyCallbackSignature(body, {
      "x-test-signature": sign(webhookSecret, body, nowSec - 3600),
      "x-test-timestamp": String(nowSec - 3600),
      "x-test-event-id": "evt_1",
    });
    assert.equal(stale.verified, false);
    const noEvent = provider.verifyCallbackSignature(body, {
      "x-test-signature": sign(webhookSecret, body, nowSec),
      "x-test-timestamp": String(nowSec),
    });
    assert.equal(noEvent.verified, false);
    const garbage = provider.verifyCallbackSignature(body, {
      "x-test-signature": "deadbeef",
      "x-test-timestamp": String(nowSec),
      "x-test-event-id": "evt_1",
    });
    assert.equal(garbage.verified, false);
  });

  await check("settlements: test provider reports none", async () => {
    const batches = await order.run((client) =>
      provider.listSettlements(client, { from: "2026-11-01T00:00:00.000Z", to: "2026-11-07T00:00:00.000Z" }),
    );
    assert.deepEqual(batches, []);
  });

  await check("machine: authorized/captured rows exist; payment_intents has 14 transitions", async () => {
    const { rows } = await order.run((client) =>
      client.query(
        "SELECT from_status, to_status FROM state_transitions WHERE entity = 'payment_intents' AND from_status = 'authorized' ORDER BY to_status",
      ),
    );
    assert.deepEqual(
      rows.map((r) => [r.from_status, r.to_status]),
      [
        ["authorized", "cancelled"],
        ["authorized", "captured"],
        ["authorized", "failed"],
      ],
    );
    const { rows: counted } = await order.run((client) =>
      client.query("SELECT COUNT(*)::int AS n FROM state_transitions WHERE entity = 'payment_intents'"),
    );
    assert.equal(counted[0].n, 14);
  });

  // A failed payment must never become paid — the P3-06 seed.
  const failedOrder = await newOrder();
  await check("failed payment never becomes paid", async () => {
    const failedSession = await failedOrder.run((client) =>
      provider.createCheckoutSession(client, { orderId: failedOrder.orderId, buyer: { email: "buyer@example.test" } }),
    );
    const failed = await failedOrder.run((client) =>
      provider.simulateCustomerPayment(client, { providerIntentId: failedSession.providerIntentId, outcome: "failed" }),
    );
    assert.equal(failed.status, "failed");
    assert.equal(isPaidState(failed.status), false);
    assert.equal(failed.capturedAmountMinor, 0);
    await assert.rejects(
      failedOrder.run((client) => provider.capturePayment(client, { providerIntentId: failedSession.providerIntentId })),
      (error) => error.code === "payment_not_authorized",
    );
  });

  const failedChecks = checks.filter((c) => !c.ok);
  if (failedChecks.length > 0) {
    throw new Error(`PSP conformance failed: ${failedChecks.map((c) => `${c.name} (${c.error})`).join("; ")}`);
  }
  return { provider: provider.provider ?? "unknown", checks };
}
