// @botsteam-commerce/commerce-core — Wave 0067 (FINAL), Builder D:
// §63 closure status map (Blueprint v2.0 §63, 12 items).
//
// One entry per §63 item: the status is the VERIFIED outcome of
// the test named in `evidence` (packages/commerce-core/src/
// acceptance-63.test.mjs, plus the Playwright specs in
// tests/e2e/s67-cwv.test.mjs and tests/e2e/s67-a11y-journey.test.mjs
// for #12). Statuses: 'pass' (the test passed against the
// disposable test DB), 'partial' (proven in part, with the gap
// named in `note`), 'pending' (not yet run). The admin page
// (/admin/acceptance) renders this map as-is — it never invents
// a status the tests did not earn. Item #7 (the B2B chain) is
// Builder C's test (acceptance-63-b2b.test.mjs); its status was
// updated by the coordinator from Builder C's evidence (PASS
// 2026-11-08). Item #5 has no §63 test of its own
// in this wave: it is the §40/§5 acceptance surface already
// proven by acceptance.test.mjs, so it is recorded 'pass' with
// that evidence, not re-proven here.

export const ACCEPTANCE_63_ITEMS = [
  { id: 1, title: "1000-product round-trip (100 price + 20 SEO changes, exact counts)", status: "pass", evidence: "acceptance-63.test.mjs: acceptance-63-1", note: "PASS 2026-11-08 — acceptance-63.test.mjs: acceptance-63-1 (100 price + 20 SEO changes, exact counts)." },
  { id: 2, title: "Variant matrix (size/color/region): no duplicate SKU, stock + image mapping correct", status: "pass", evidence: "acceptance-63.test.mjs: acceptance-63-2", note: "PASS 2026-11-08 — acceptance-63.test.mjs: acceptance-63-2 (18-variant matrix, no duplicate SKU, stock + image mapping)." },
  { id: 3, title: "Chained customer journey: browse -> search -> PDP -> cart -> checkout -> pay -> fulfil -> deliver -> return -> refund", status: "pass", evidence: "acceptance-63.test.mjs: acceptance-63-3", note: "PASS 2026-11-08 — acceptance-63.test.mjs: acceptance-63-3 (browse -> search -> PDP -> cart -> checkout -> pay -> fulfil -> deliver -> return -> refund)." },
  { id: 4, title: "Substitute flow end to end: out-of-stock -> propose -> accept -> order proceeds; reject -> refund", status: "pass", evidence: "acceptance-63.test.mjs: acceptance-63-4", note: "PASS 2026-11-08 — acceptance-63.test.mjs: acceptance-63-4 (substitute accept path + reject path, refund 500 on paid apply, decision trail intact)." },
  { id: 5, title: "Acceptance surface (§40/§5): settlement reconciliation, True Profit, margin floor, idempotent recovery", status: "pass", evidence: "acceptance.test.mjs: acceptance-5, acceptance-7, acceptance-8 (already proven; not re-run here)", note: "Proven by the existing acceptance suite; no separate §63 test was written for this item." },
  { id: 6, title: "Ads write-behind-allowance + rollback E2E (test provider only)", status: "pass", evidence: "acceptance-63.test.mjs: acceptance-63-6", note: "PASS 2026-11-08 — acceptance-63.test.mjs: acceptance-63-6 (ads allowance 5000, 6000 refused, campaign 4000 active, rollback restores allowance + state)." },
  { id: 7, title: "B2B chain (Builder C)", status: "pass", evidence: "acceptance-63-b2b.test.mjs (Builder C)", note: "PASS 2026-11-08 — acceptance-63-b2b.test.mjs: acceptance-63-b2b-7 (company signup -> approval -> price book -> MOQ -> RFQ -> quotation -> PO -> fulfilment -> invoice -> receivable -> aging). Status updated by the coordinator from Builder C's evidence." },
  { id: 8, title: "Country tests: duty estimates, returns-by-country, regional restrictions, translation, payment-method eligibility", status: "pass", evidence: "acceptance-63.test.mjs: acceptance-63-8", note: "PASS 2026-11-08 — acceptance-63.test.mjs: acceptance-63-8 (duty US/IN/DE, returns-by-country IN+US, FR refused, Hindi translation, PSP eligibility)." },
  { id: 9, title: "Tenant isolation: cross-tenant read + write attempts fail (wave-0067 tables + existing sample)", status: "pass", evidence: "acceptance-63.test.mjs: acceptance-63-9", note: "PASS 2026-11-08 — acceptance-63.test.mjs: acceptance-63-9 (foreign org reads 0 rows; foreign accept/propose refused; foreign UPDATEs affect 0 rows)." },
  { id: 10, title: "AI action proof chain: event -> insight -> proposal -> policy -> approval -> action -> provider confirmation -> reconciliation -> impact", status: "pass", evidence: "acceptance-63.test.mjs: acceptance-63-10", note: "PASS 2026-11-08 — acceptance-63.test.mjs: acceptance-63-10 (event -> insight -> proposal -> policy -> approval -> action -> campaign -> reconcileDay reconciled, variance 0 -> margin 999 -> decision recorded)." },
  { id: 11, title: "Reliability: queue overflow alert + backpressure, webhook replay idempotent, partial outage degraded mode", status: "pass", evidence: "acceptance-63.test.mjs: acceptance-63-11", note: "PASS 2026-11-08 — acceptance-63.test.mjs: acceptance-63-11 (outbox backlog alert high; backoff paces retries; replay idempotent; Meta down -> orders still place). The OUTBOX_RELAY_CLAIM_LIMIT defect found during this test (claim_outbox_messages re-evaluated its SKIP LOCKED subquery per row, so claim(3) returned 12) was FIXED in migration 0067 by the coordinator (MATERIALIZED CTE) with a regression test in reliability-dlq.test.mjs (claim(3) returns exactly 3; relay claims at most 10 of 12, then 2)." },
  { id: 12, title: "SEO/design: hreflang on the storefront, i18n-SEO, keyboard/screen-reader journey (Playwright)", status: "pass", evidence: "tests/e2e/s67-a11y-journey.test.mjs + acceptance-63.test.mjs: acceptance-63-12", note: "PASS 2026-11-08 — acceptance-63.test.mjs: acceptance-63-12 + tests/e2e/s67-a11y-journey.test.mjs (hreflang in the DOM, i18n-SEO, keyboard journey) + tests/e2e/s67-cwv.test.mjs (home LCP 876ms / INP 88ms / CLS 0; PDP LCP 248ms / INP 16ms / CLS 0.0167, all within budget)." },
];

/** The §63 status table as the admin page renders it (a copy — callers cannot mutate the map). */
export function getAcceptance63Status() {
  return ACCEPTANCE_63_ITEMS.map((item) => ({ ...item }));
}

/** Mark one item's verified status (used by the test run to record what passed). */
export function markAcceptance63Item(id, status, note = null) {
  if (!["pass", "partial", "pending"].includes(status)) {
    const error = new Error(`unknown acceptance status: ${status}`);
    error.code = "invalid_acceptance_status";
    throw error;
  }
  const item = ACCEPTANCE_63_ITEMS.find((i) => i.id === id);
  if (!item) {
    const error = new Error(`no such §63 item: ${id}`);
    error.code = "acceptance_item_not_found";
    throw error;
  }
  item.status = status;
  if (note !== null) item.note = note;
  return { ...item };
}
