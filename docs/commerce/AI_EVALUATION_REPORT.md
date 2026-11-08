# AI_EVALUATION_REPORT.md — Autonomous Commerce V2

Source: Blueprint v2 §64. Status: 2026-11-08 (Wave 0066; state
total 672, migrations 66).

NEW doc. Built from `ai-evaluation.mjs` (migration 0045),
`ai-twin.mjs` (twin predictions), `ai-radar.mjs` (opportunity
rules R1–R4), `strategy.mjs` (grading), and the wave-0065
evaluation report page (`bi65-evaluation-pages.mjs`,
`/admin/ai/evaluations`). No production accuracy numbers exist
yet — there is no live traffic to grade against — so this report
documents the mechanism, the thresholds, and the honesty rules,
and states the measured results as UNMEASURED rather than
inventing them.

## Verification basis

- Read `ai-evaluation.mjs`, `bi-evaluation.test.mjs`, and
  `bi65-evaluation-pages.mjs` on 2026-11-08.

## 1. What gets evaluated

| Predictor | Recorded as | Graded by |
|---|---|---|
| Opportunity Radar rules R1–R4 (`recordOpportunityPrediction`) | `ai_predictions`, rule R1–R4, department per rule (R1/R3 marketing, R2 pricing, R4 inventory) | Realised contribution vs forecast |
| Twin simulations (`recordTwinPrediction`) | `ai_predictions`, subject `twin_simulation` | Actuals for 30 days after the run (`TWIN_PREDICTION_HORIZON_DAYS = 30`) |
| Strategy Engine recommendations (`strategy_recommendation`) | `ai_predictions` via `evaluateProductMarket` | Paid single-variant orders for the product in that market since the evaluation, measured the same way (`gradeEvaluation`) |

A prediction is `open` until its actual is recorded
(`recordActual`) or it expires (`expirePredictions`). An open
prediction has no accuracy — the report page shows "awaiting
actual", never a score.

## 2. Accuracy math (`computeAccuracy`)

A numeric forecast is graded against a non-numeric actual (or
vice versa) as a miss, never coerced. Tolerance:
`DEFAULT_TOLERANCE = 0.1` (10%). Example from the tests: a 1998
forecast vs 2050 realised is within 10% → a hit (`hitRate: 1`
on n=1 for rule R1).

## 3. Rule weights (`evaluateRuleWeights`)

- Minimum samples: `MIN_SAMPLES_FOR_WEIGHT = 5`. Below that, a
  rule shows "insufficient evidence" — no weight is assigned.
- Weight floor: `WEIGHT_FLOOR = 0.1`.
- Statuses: `trusted` (hit rate ≥ `TRUSTED_HIT_RATE = 0.7`),
  `watch`, `flagged` (hit rate < `FLAG_HIT_RATE = 0.5`).
- Window: `windowDays = 30` by default.
- Weights are recorded in `ai_rule_weights` and used by the
  portfolio allocator / evaluation pages; a flagged rule is
  down-weighted, never silently dropped from the record.

## 4. The five rule families (wave 0065)

Five rule families record in production (`bi-evaluation.test.mjs`
+ the evaluation report page): the four Radar rules (R1–R4) plus
`strategy_recommendation`. The report page (`/admin/ai/evaluations`)
shows, for every rule, the accuracy, the rule weight with its
status, the open/resolved/expired counts, and a per-rule
prediction list — and it grades the four new rules through their
real grade functions.

## 5. Honesty rules (enforced in the page, not just the engines)

- An open prediction has no accuracy — "awaiting actual".
- A rule with too little evidence shows "insufficient evidence".
- A Twin forecast is graded for 30 days, then expires — a stale
  forecast is never graded against a much later actual.
- A recommendation with no order history behind it is labelled
  "no data", never presented as proven.
- The Self-Evaluation Engine grades predicted vs realised
  contribution; the Strategy Engine's own accuracy is graded the
  same way as everything else.

## 6. Measured results

**UNMEASURED (no live data).** The mechanism is tested
(`bi-evaluation.test.mjs`, `ai-evaluation.test.mjs` — part of the
suite, 1149 passing at wave-0066 close),
but no production predictions have resolved yet: no live orders,
no live traffic, no live ad spend. The first real hit rates will
appear on `/admin/ai/evaluations` once the store trades. Do not
quote an accuracy figure until then.
