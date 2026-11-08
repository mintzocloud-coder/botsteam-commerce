# AI_AUTHORITY_POLICY.md — Autonomous Commerce V2

Source: Master Spec §22 / Blueprint v2 §64. Status: 2026-11-08
(Wave 0066; state total 672, migrations 66).

Promoted from `AI_BUSINESS_MANAGER.md` §3 (authority modes) and
the implemented policy engine in `packages/commerce-core/src/ai-manager.mjs`
(`AUTHORITY_MODES`, `setPolicy`, `MONEY_STEPS`) and
`ai-budgets.mjs` (`checkMarginFloor`, `enforceMarginFloorForPlan`).
The design doc's launch decision is preserved; the numbers below
are the code's, not the design's aspirations.

## Verification basis

- Read `ai-manager.mjs` (`AUTHORITY_MODES`, `STEP_KINDS`,
  `MONEY_STEPS`, `setPolicy`, plan-execution gating) and
  `ai-budgets.mjs` on 2026-11-08.
- Policies live in `ai_policies` (migration 0038); every policy
  set is audited (`audit_events`, actor `ai-manager`).

## 1. Authority modes (the ladder)

| Mode | Meaning |
|---|---|
| `observe_only` | Analysis, research, reports, proposals. No change to any business setting. A plan run under it throws `ai_observe_only`. |
| `supervised_autonomy` (LAUNCH) | Low-risk approved actions run automatically. High-cost, irreversible or policy-sensitive actions go to the owner first. |
| `bounded_autonomy` | AI executes authorized workflows inside predefined spending, pricing, supplier and operational limits; exceptions go to approval. |

Launch on Supervised Autonomy; graduate tested workflows to
Bounded Autonomy. **Never full unlimited access.**

## 2. What the AI can do (step kinds)

`STEP_KINDS` (the only steps the engine can run):
`create_draft_listing`, `pause_ad_campaign`, `create_alert`,
`set_price`, `launch_ad`, `place_supplier_order`.

**Money steps** (`MONEY_STEPS`): `set_price`, `launch_ad`,
`place_supplier_order`. In supervised mode a money step runs
ONLY with an approved approval for that execution — otherwise
the step fails with `approval_required`. In bounded mode a money
step runs only inside the policy limits. The rest are low-risk
and run automatically in supervised/bounded mode.

## 3. Policy limits (`setPolicy` defaults)

| Limit | Default | Meaning |
|---|---|---|
| `authorityMode` | `supervised_autonomy` | The mode above |
| `marginFloorBps` | 1000 (10%) | Minimum margin over cost enforced on every price (see §4) |
| `dailyAdBudgetMinor` | 0 | 0 blocks `launch_ad` — ads are OFF until the owner sets a budget |
| `priceMinBps` | 0 | Price floor band, in basis points |
| `priceMaxBps` | 20000 (200%) | Price ceiling band, in basis points |
| `approvedSuppliers` | `[]` | Only these suppliers may receive orders |
| `allowedRegions` | `[]` | Only these regions may be sold into |

## 4. Margin floor (the hard rule)

`checkMarginFloor` (`ai-budgets.mjs`): the floor is the higher of
(a) the policy floor — the primary offer's cost plus the margin
floor (`ceil(cost × (10000 + marginFloorBps) / 10000)`) — and (b)
the variant's own `min_price_minor` (set by the Prices sheet's
`minimum_allowed_price`). The binding floor is named in the
result (`floorSource: "policy" | "variant_minimum"`), never
silently chosen. No primary offer means the cost is unknown, so
the floor cannot be checked — the result is `passes: null` with
the reason, never a guessed floor.

Enforcement: `enforceMarginFloorForPlan` refuses the whole action
plan at creation if any `set_price` step is below the floor
(`margin_floor_violated`) or the floor is unknown
(`margin_floor_unknown`). The promotions engine applies the same
floor at evaluation: a discount that would push a line below the
floor is refused (`promotions.mjs` §1). See
`PRICING_AND_PROFIT_FORMULAS.md`.

## 5. Money rule (standing)

No spend, no budget raise, no price change, no launch outside the
approved limits — and high-risk actions need the owner's explicit
yes. The kill switch is always available. A plan that cannot run
honestly stops the flow and returns the failure — it is not
thrown away silently, and the step results and failed status
survive (acceptance Req 7/8).

## 6. Approvals (the human override)

`ai_approvals`: an approval names an action, a risk, and a
summary; `decideApproval` walks the machine
(pending → approved / rejected) and records who decided and when.
Every executed step records a decision with its evidence
(`ai_decisions` — a decision without evidence is refused).
