# COUNTRY_LAUNCH_CHECKLIST.md — Autonomous Commerce V2

Source: Blueprint v2 §64. Status: 2026-11-08 (Wave 0066; state
total 672, migrations 66).

NEW doc. Each item names the code/table that enforces it, so a
check is verifiable rather than aspirational. A country is
LAUNCHED only when every item is done for that country; a country
with an unchecked item is DISABLED, never silently live.

## Verification basis

- Read `strategy.mjs` (`readInputs`, `evaluateProductMarket`),
  `multi-store.mjs` (`runStoreQa`), `b2b.mjs` / `d2c.mjs`,
  `validation.mjs` (`SUPPORTED_LOCALES`), `cx-duty.mjs`,
  `POLICY_REQUIREMENTS.md`, and the 9-step launch flow
  (`ai-manager.mjs` / `ai-launch.mjs`) on 2026-11-08.

## 1. The checklist (per country, per store)

| # | Check | Enforced by / evidence |
|---|---|---|
| 1 | Store has a `default_country` and `default_currency` | Store row; `evaluateProductMarket` requires a 2-letter country code and refuses anything else |
| 2 | Shipping rule exists for the country | `shipping_rules` (store + country): `rate_minor`, `free_above_minor`; the Strategy Engine reads it for landed cost — no rule means the market cannot be priced |
| 3 | Tax rule exists for the country | `tax_rules` (store + country): `rate_bps`, `inclusive`; invoices are country-aware (GB order → UK VAT 20%; IN order → GST 18% — migration 0029) |
| 4 | Duty / HS-code rates where the country needs them | `cx_duty_rates` + `hs_code` on products (wave 0062); a missing duty rate for a dutiable country blocks the market |
| 5 | Returns policy published for the country | `store_policies` — published only; a draft or a policy with missing facts is not a launch (acceptance Req 5: both stores publish a returns policy with no missing facts and no placeholders) |
| 6 | Privacy + terms + legal pages published | `store_policies` / published pages; legal review per market is an owner action (see `BLOCKED_INTEGRATIONS.md` — tax/legal per country) |
| 7 | Store languages enabled | `store_locales` — English plus the 22 scheduled languages (`SUPPORTED_LOCALES`, 23 codes: en, as, bn, brx, doi, gu, hi, kn, ks, kok, mai, ml, mni, mr, ne, or, pa, sa, sat, sd, ta, te, ur); only published translations render (draft → approved → published) |
| 8 | Currency: the store's currency covers the country, or an FX rate exists | Currency is per store/org; there is NO FX conversion and no cross-currency rollup except where `fx_rates` rows exist — a missing rate is an unknown, never a guess |
| 9 | Supplier coverage for the country | A verified supplier capability for the country (`supplier_capabilities`); the Strategy Engine's fulfilment constraints come from verified capabilities only |
| 10 | PSP supports the country's currency | PSP test adapter today; live PSP per-country support is BLOCKED_EXTERNAL (no live PSP account) |
| 11 | Ads availability for the country | `providerAvailability(provider, country)` — see `COUNTRY_PLATFORM_AVAILABILITY.md`; no live ad account is linked for any provider |
| 12 | Store QA passes for the store | `runStoreQa` (`multi-store.mjs`) records a QA run (`store_qa_runs`); the 9-step launch flow's QA step must pass before staging |
| 13 | Four launch policies approved + published | The 9-step launch flow requires four policies approved + published before the store can go live (acceptance Req 8) |
| 14 | Rollback rehearsed | The launch flow ends republish → rollback, still live (acceptance Req 8); rollback is `scripts/rollback-staging.sh` + the canary pipeline |

## 2. The 9-step launch flow (the order the checks run in)

Niche → accept → configured → PSP (plaintext key refused) →
four policies approved + published → SEO → QA → tested →
staged → live → republish → rollback, still live. A step that
cannot run honestly stops the flow and returns the failure — the
step results and the failed status survive. Launch is autonomous
only under Bounded Autonomy with every variant above the margin
floor — otherwise an alert + "needs the owner's yes", never a
publish.

## 3. Country status rule

- `enabled` per (store, country) is a decision, not a default:
  a country with no shipping rule, no tax rule, or no published
  returns policy is disabled for that store.
- The Strategy Engine evaluates per product × market and names
  the binding constraint for each model (e.g. "B2B wins on margin
  but MOQ 50 exceeds the supplier's verified volume") — use its
  output as the launch evidence for that product in that market.
- No country is launched on staging today: staging serves the
  test storefront with the test PSP and no live supplier. The
  first real country launch needs the owner's PSP test keys, one
  supplier account, and the per-country legal review.
