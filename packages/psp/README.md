# @botsteam-commerce/psp — PSP provider interface + test-mode adapter

P3-01. Master plan §8.3: the PSP is an abstraction, not a payment
processor. Razorpay (India) and Stripe (global) adapters implement the
same seven-method `PaymentProvider` interface as the test provider; the
conformance suite in `src/conformance.mjs` is the gate a real adapter
passes (in test mode) before it may replace the test one.

## The authorized vs captured rule

- `authorized` = funds HELD, not taken. **An authorized intent is NOT
  paid.** It must never trigger supplier ordering and never be reported
  as revenue. `isPaidState("authorized")` is `false`.
- `captured` (and `succeeded`, the immediate-capture path) = money taken.
  Only then is the order paid.
- `isPaidState` in `src/index.mjs` is the single place that encodes this.
  Every caller — API, workflows, ledger — uses it, never a hand-rolled
  status list.

## Files

- `src/index.mjs` — the interface contract: `PSP_METHODS` (the seven
  methods), `isPaidState` / `isActiveIntentState`, `assertProviderShape`.
- `src/test-provider.mjs` — the test-mode adapter. A REAL adapter, not a
  mock: it implements the full interface against the real
  `payment_intents` / `payment_events` / `refunds` tables, walks the real
  table-driven state machine, and enforces the real DB fences (intent
  amount = order total, cumulative refunds ≤ order total, one active
  intent per order). It makes no network call and holds no real money;
  every provider ref is prefixed `test_`. `simulateCustomerPayment` is
  test-only (never exposed via any API route) — it drives the customer
  side of a payment the way a real PSP's hosted page would.
- `src/conformance.mjs` — `runProviderConformance({ provider, newOrder,
  webhookSecret })`: 15 checks any adapter must pass, on the real DB.
- `src/psp.test.mjs` — runs the conformance against the test provider.

## Interface (master plan §8.3)

- `createCheckoutSession(client, { orderId, buyer })` — amount and
  currency come from the order row in the DB. The buyer context carries
  identity only, never a price. The interface takes no amount at all:
  that is where P3-02's client-price-spoof fence starts.
- `verifyCallbackSignature(rawBody, headers)` — HMAC-SHA256 over the
  UNALTERED raw body, constant-time compare, 5-minute replay tolerance,
  event id required. Stateless: replay dedup is P3-03's inbox job.
- `queryPayment(client, { providerIntentId })` — authoritative state,
  including `capturedAmountMinor` (0 while merely authorized).
- `capturePayment(client, { providerIntentId })` — authorized → captured,
  idempotent (a second capture returns the same state, writes no second
  event). Capturing anything not authorized is refused.
- `refundPayment(client, { providerIntentId, amountMinor, reason })` —
  partial refunds allowed; the DB ceiling enforces cumulative refunds ≤
  order total (mapped to `refund_exceeds_total`).
- `queryRefund(client, { providerRefundId })`
- `listSettlements(client, { from, to })` — the test provider reports
  `[]`: it holds no external settlements. P3-08 builds the import.

## Secrets

The webhook secret is passed into `createTestProvider` by the caller
(vault/env in production wiring, a test value in tests). It is never read
from or written to the DB.

## Known limits (owned by later P3 items)

- No real Razorpay/Stripe adapter yet — P3-04 wires the first real PSP in
  test mode, and needs PSP test keys (Harshal's input).
- No provider redirect URL in the session — P3-04 adds the hosted
  checkout/redirect for real PSPs.
- No order-status gate on session creation: a session can be created for
  any order in the org. The paid-order gate lands in P3-05 with capture
  verification.
- `listSettlements` returns `[]` until P3-08.
- Capture failure simulation is not in the test provider yet — P3-06
  extends `simulateCustomerPayment` for the recovery paths.
