// @botsteam-commerce/psp — PSP provider interface (master plan §8.3).
//
// A PSP adapter is NOT a payment processor: it is the boundary to Razorpay /
// Stripe / the test provider. Every adapter implements the same seven
// methods; `assertProviderShape` + the conformance suite in conformance.mjs
// pin the contract, so a real adapter can replace the test one without the
// callers changing.
//
// THE AUTHORIZED VS CAPTURED RULE (the whole point of P3-01):
//   - `authorized` means funds are HELD, not taken. An authorized intent is
//     NOT paid. It must never trigger supplier ordering (P3-05/P3-06 gate on
//     captured), and it must never be reported as revenue.
//   - `captured` (and `succeeded`, the immediate-capture path for PSPs that
//     capture at authorization) means the money is taken. Only then is the
//     order paid.
//   - `isPaidState` is the single place that encodes this rule. Every
//     caller — API, workflows, ledger — must use it, never a hand-rolled
//     status list.

export const PSP_METHODS = [
  "createCheckoutSession",
  "verifyCallbackSignature",
  "queryPayment",
  "capturePayment",
  "refundPayment",
  "queryRefund",
  "listSettlements",
];

// Canonical intent statuses, shared by every provider. Provider-native
// statuses are mapped to these by each adapter (e.g. Razorpay `authorized`
// -> authorized, `captured` -> captured; Stripe `requires_capture` ->
// authorized, `succeeded` with automatic capture -> succeeded).
export const INTENT_STATUSES = [
  "created",
  "requires_action",
  "processing",
  "authorized",
  "captured",
  "succeeded",
  "failed",
  "cancelled",
];

// The paid rule. Captured/succeeded only. Authorized is NOT paid.
export function isPaidState(status) {
  return status === "captured" || status === "succeeded";
}

// An intent that still holds or may still take money: a second intent for
// the same order must not be created while one of these is open (the DB
// partial unique index enforces it; this mirrors the rule in code).
export function isActiveIntentState(status) {
  return status === "created" || status === "requires_action" || status === "processing" || status === "authorized";
}

// Throws when a provider object does not implement the full interface.
// Called by the conformance suite and by any registry that accepts an adapter.
export function assertProviderShape(provider) {
  if (!provider || typeof provider !== "object") {
    const error = new Error("payment provider must be an object");
    error.code = "psp_shape";
    throw error;
  }
  for (const method of PSP_METHODS) {
    if (typeof provider[method] !== "function") {
      const error = new Error(`payment provider is missing method: ${method}`);
      error.code = "psp_shape";
      throw error;
    }
  }
  return provider;
}

export { createTestProvider } from "./test-provider.mjs";
export { runProviderConformance } from "./conformance.mjs";
