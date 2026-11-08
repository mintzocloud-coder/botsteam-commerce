# PRICING_AND_PROFIT_FORMULAS.md — Autonomous Commerce V2

Source: Blueprint v2 §64. Status: 2026-11-08 (Wave 0066; state
total 672, migrations 66).

NEW doc. Every formula below is the code's formula, copied from
the named function — no Blueprint aspiration, no invented number.
All money is integer minor units; all rates are basis points
(bps, 1/100 of 1%) unless stated.

## Verification basis

- `ai-profit.mjs` (`getTrueProfit`, `getBreakEvenAdCost`),
  `analytics.mjs` (`computeOrderMargin`),
  `ai-budgets.mjs` (`checkMarginFloor`, `enforceMarginFloorForPlan`),
  `b2b.mjs` (`getVariantFloor`, `getCompanyPrice`),
  `promotions.mjs` (kinds + floor enforcement),
  `d2c.mjs` (price rules, subscriptions).

## 1. Margin floor (the one rule every price obeys)

`checkMarginFloor` (`ai-budgets.mjs`):

```
policyFloor = ceil(cost × (10000 + marginFloorBps) / 10000)
floor       = max(policyFloor, variant.min_price_minor ?? 0)
passes      = priceMinor >= floor
```

- `cost` = the variant's primary supplier offer (`cost_minor`).
  No primary offer → cost unknown → `passes: null` with the
  reason, never a guessed floor.
- `marginFloorBps` defaults to 1000 (10%) in the AI policy
  (`setPolicy`); the variant minimum comes from the Prices
  sheet's `minimum_allowed_price`.
- The binding source is named (`floorSource: "policy" |
  "variant_minimum"`), never silently chosen.
- `getVariantFloor` (`b2b.mjs`) is the same rule without a policy
  present: the higher of the policy floor, the variant minimum,
  and the primary offer's cost; no policy and no minimum means
  the cost is the floor; no cost and no minimum means no floor
  is knowable — `null`, never zero.
- Enforcement: `enforceMarginFloorForPlan` refuses the whole
  action plan at creation on `margin_floor_violated` or
  `margin_floor_unknown`; the promotions engine refuses a
  discount that would push a line below the floor at evaluation.

## 2. Realized margin per order

`computeOrderMargin` (`analytics.mjs`, P5-04). Every input comes
from a real record; any input with no record makes the margin
NULL and the row `partial` — never zero. Lineage records exactly
which source records each input came from.

```
realizedMargin = revenue − refunded − chargeback − supplierCost
                 − freight − tax − pspFees
```

| Input | Source | Unknown means |
|---|---|---|
| revenue | Captured/succeeded payment intents, summed | No captured intent → NULL |
| refunded | Succeeded refunds, summed | (0 if none) |
| chargeback | Lost/accepted chargebacks: amount + fee | (0 if none) |
| supplierCost | Primary offer cost × quantity, per line | No primary offer, or offer in another currency → NULL (no FX guess) |
| freight, tax | The order row (`freight_minor`, `tax_minor`) | — |
| pspFees | Settlement lines reporting a fee for the order's capture events | No settlement line at all → NULL (unknown, not zero); a line with fee 0 is known zero |

Result is stored in `order_margins` (`complete` | `partial`,
with lineage + `missing` list) and is upserted per order.

## 3. True Profit (business level)

`getTrueProfit` (`ai-profit.mjs`):

```
trueProfit = realizedMargin (complete orders only)
             − adSpend (campaign report)
             − aiCostKnown (jobs with a recorded cost only)
             − chargebackFees
```

- Partial-margin orders are counted separately, not folded in —
  folding them in would pretend a guess is a figure.
- AI cost covers only jobs with a recorded cost; unknown-cost
  jobs are counted (`aiCostUnknownJobs`), never priced at zero.

## 4. Break-even ad cost

`getBreakEvenAdCost` (`ai-profit.mjs`):

```
breakEvenPerUnit = floor(contribution / units)
contribution     = revenue − primary offer cost, per unit (product report)
```

A variant with no primary offer has no break-even — the answer
is `null` with the reason. No units sold in the window → no
contribution per unit to measure.

## 5. Contribution per unit (Strategy Engine input)

`evaluateProductMarket` (`strategy.mjs`) ranks selling models by
expected contribution per unit (ties alphabetically) from real
inputs: primary offer cost + freight (`shipping_rules` for the
country) + tax (`tax_rules` for the country) + PSP fees. A model
with no known contribution is ranked with `expectedContribution:
null` and the binding constraint named — never a guessed number.

## 6. Promotions (5 kinds, `promotions.mjs`)

| Kind | Rule |
|---|---|
| percentage / fixed / threshold | Discount in bps or minor units; threshold kind needs a minimum |
| `buy_x_get_y` | Rule needs a buy and a get quantity |
| `bundle_price` | Every rule of the promotion must carry the SAME set price (`bundle_price_minor`); a bundle needs at least two member products |

Discount math: `discount = floor(amountMinor × bps / 10000)`.
Stacking, caps and coupons are evaluated at checkout; the margin
floor (§1) is enforced at evaluation.

## 7. D2C price rules + subscriptions (`d2c.mjs`)

- Price rules: `createPriceRule` (kind, threshold quantity,
  `discountBps`); `applyPriceRules` walks them per store; a rule
  can be frozen by the owner. Every automatic change stays inside
  the margin floor and is logged.
- Subscriptions: intervals `weekly | monthly | quarterly`;
  `createSubscription` takes a `discountBps` within guardrails;
  `runSubscriptionCharges` bills through the PSP — live recurring
  billing needs a live PSP (test PSP first; live keys are the
  owner's). A subscription is cancellable at any time and never
  bills after cancellation.
- Recommendations: `computeRecommendations` from actual order
  co-occurrence (products bought together, `minOrdersTogether`
  default 2) + contribution margin of the recommended item. A
  recommendation with no order history is labelled "no data",
  never presented as proven.

## 8. B2B pricing (summary — full rules in `B2B_PRICING_RULES.md`)

Effective price precedence: company price list → tier price
list → store price. Effective MOQ: `max(supplier primary-offer
MOQ, company list MOQ)`. A quotation line below the floor is
refused (`b2b_quote_below_floor`); a quotation with no primary
offer is refused (`b2b_landed_cost_unknown`).

## 9. What is NOT a formula here

- No FX conversion of supplier cost: an offer in another
  currency makes the cost unknown (P5-05 follow-up, not a
  guess). FX conversion exists only where `fx_rates` rows exist
  (`convertMinor` in `ai-truth.mjs`); a missing rate is an
  unknown, never a pinned rate except the acceptance-test
  fixture (EUR→USD 1.20, test only).
- No list price is ever trusted from the client: all prices are
  server-owned (P3-02).
