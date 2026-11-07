// @botsteam-commerce/ai — AI generation service, provider interface
// (Phase 6 workstream A).
//
// An AI provider is the boundary to a model — Azure OpenAI, Sarvam,
// an image or video model, or the test provider. Every adapter
// implements the same six methods; `assertProviderShape` + the
// conformance suite in conformance.mjs pin the contract, so a real
// adapter can replace the test one without the callers changing.
//
// THE DRAFT-FIRST RULE (the whole point of this package):
//   - A provider generates a DRAFT. Nothing it returns is ever live
//     until an owner approves it (ai_contents draft -> approved ->
//     published). The provider never publishes, never prices, never
//     promises a delivery date, and never writes a review.
//   - A provider's output is data for a human to approve, not a fact.
//     Every caller must treat it that way: A+ claims trace to product
//     fields, translations are reviewed, invoices are computed from
//     the ledger and never come through here at all.
//   - `test: true` marks test-adapter output. Real output must carry
//     `test: false` and never the [TEST] tag, so test content can never
//     be mistaken for a real generation.

export const AI_METHODS = [
  "generateText",
  "generateImage",
  "generateVideo",
  "speak",
  "transcribe",
  "translate",
];

// Providers the registry knows. 'test' only, until a real adapter
// registers WITH its vault:// credential ref (P1-10). A job naming any
// other provider cannot be created — fail-closed, never a silent
// fallback to the test provider.
export const KNOWN_PROVIDERS = ["test"];

// Throws when a provider object does not implement the full interface.
// Called by the conformance suite and by any registry that accepts an adapter.
export function assertProviderShape(provider) {
  if (!provider || typeof provider !== "object") {
    const error = new Error("AI provider must be an object");
    error.code = "ai_shape";
    throw error;
  }
  for (const method of AI_METHODS) {
    if (typeof provider[method] !== "function") {
      const error = new Error(`AI provider is missing method: ${method}`);
      error.code = "ai_shape";
      throw error;
    }
  }
  return provider;
}

export { createTestProvider } from "./test-provider.mjs";
export { runProviderConformance } from "./conformance.mjs";
export { createAiJob, transitionAiJob, createAiContent, transitionAiContent } from "./jobs.mjs";
