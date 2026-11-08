# ACCOUNTING_RECONCILIATION.md — Autonomous Commerce V2

Source: Blueprint v2 §64. Status: 2026-11-08 (Wave 0066; state
total 672, migrations 66).

NEW doc. Built from `ai-truth.mjs` (Financial Truth Engine,
migration 0047), the settlement reconciliation (P3-08), and the
ledger (P1-06). Every figure the engine reports comes from a
record; anything it cannot support is counted as unknown, never
filled in.

## Verification basis

- Read `ai-truth.mjs` (`computeDailyTruth`,
  `computeSupplierTruth`, `reconcileDay`, `convertMinor`,
  `RECONCILIATION_STATUSES`) and the settlement + ledger code on
  2026-11-08.

## 1. The one reconciled truth (`reconcileDay`)

`reconcileDay(client, orgId, { date, reportingCurrency })` writes
one row in `ai_reconciliation_runs` (statuses: `running` →
`reconciled` | `variance` | `failed`) and, per store, one row in
`ai_daily_truth` plus one row per supplier in
`ai_supplier_truth`. It compares four independent sources for the
same day:

| Source | What it says |
|---|---|
| Orders (`computeDailyTruth`) | Revenue, supplier cost, freight, tax, PSP fees, refunded, chargeback, ad spend — from complete margins only (see §2) |
| Settlements | PSP batches whose reported window covers the day: captured, refunded, fees (converted via `fx_rates`; a missing rate is an unknown) |
| Ledger | Revenue credits booked that day in the run's currency (`ledger_entries` joined to `ledger_accounts`/`ledger_journals`) |
| Ads | Single-source — reported, never cross-checked |

Unknowns are counted (`unknowns_count`), never zeroed. A run
with a variance names the batches (`varianceBatches`); a variance
is resolved by hand (`settlement_resolved`), never auto-adjusted.

## 2. Daily truth per store (`computeDailyTruth`)

For each non-cancelled order of the store on the date, the
complete margin is loaded (`loadCompleteMargin` — the
`computeOrderMargin` result). An order whose margin is partial
goes on the `unknowns` list with its reason and contributes
nothing to the totals. Then:

```
profit = revenue − supplierCost − freight − tax − pspFees
         − refunded − chargeback − adSpend
```

Ad spend comes from `ad_metrics` for the day. Any FX conversion
that lacks a rate puts that order/spend on the unknowns list
(`fx_rate_missing`) instead of guessing a rate.

## 3. Supplier truth (`computeSupplierTruth`)

Per store + supplier + day: the same order-margin rollup
restricted to that supplier's lines (via the primary offers'
`supplier_products`). A supplier with no orders that day has no
row — absence is absence, not zero.

## 4. Settlement reconciliation (P3-08)

`importSettlementBatch`: payout arithmetic validated, idempotent
re-import (a second import of the same batch is a duplicate, not
a second payout). Window-based reconciliation: totals deltas +
per-line matched / unmatched / unverified; variance resolve with
a note. Acceptance evidence: settlement matched (all deltas
zero), day reconciles (2 checked, 2 matched, variance 0).

## 5. Ledger invariants (P1-06)

- Double-entry per currency, enforced at COMMIT; append-only.
- `ledger_entries` are append-only; refunds post a balanced
  ledger reversal; cumulative refunds ≤ order total.
- Order lines immutable; payment/tracking events append-only;
  price quotes immutable.
- Sequences survive table drops — `setupTestDb` drops
  `order_number_seq` explicitly.

## 6. Currency

Currency is per store/org; there is NO FX conversion and no
cross-currency rollup except where `fx_rates` rows exist.
`convertMinor` throws `fx_rate_missing` when a rate is absent —
the caller records an unknown. The acceptance-test EUR→USD
1.20 rate is a test fixture, not a production rate.

## 7. What reconciliation does NOT do (honest limits)

- No live PSP settlements have ever been imported (no live PSP
  account — see `BLOCKED_INTEGRATIONS.md`); settlement
  reconciliation is verified against the test adapter and
  fixtures only.
- Ad spend is single-source by design (reported, never
  cross-checked) — the Truth Engine does not pretend to verify
  it against the ad platforms.
- No real email/SMS delivery of reconciliation reports exists;
  reports are on-demand admin pages until a sender connects.
