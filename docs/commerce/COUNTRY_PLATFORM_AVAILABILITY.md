# COUNTRY_PLATFORM_AVAILABILITY.md — Autonomous Commerce V2

Source: Master Spec §18 / Blueprint v2 §64. Status: 2026-11-08
(Wave 0066; state total 672, migrations 66).

NEW doc. Built from the Ads Hub registry in
`packages/commerce-core/src/ads-hub.mjs` (`COUNTRY_REGIONS`,
`ADS_PROVIDERS`, `providerAvailability`, `listProviders`) and
`ADS_HUB.md` §4. "Availability" here means the registry's
documented scope — not a per-country legal claim, and not a live
connection. Only the `test` provider is `full_api`; Meta is
`reporting_only` (account unlinked); every other provider is
`registry_only`.

## Verification basis

- Read `ads-hub.mjs` (30 registry providers + `test`) and
  `ADS_HUB.md` §3–§4 on 2026-11-08. Country codes are ISO
  3166-1 alpha-2; an unknown code is refused, never guessed.

## 1. How availability works

- Each provider carries `availability: { type: "global" }` or
  `{ type: "regions", regions: [...] }` with regions `NA | LATAM
  | EU | IN | SEA | CN | KR | JP | RU_CIS | MENA | AF | OC`.
- `providerAvailability(providerId, country)` returns
  `{ allowed, reason }`. `global` allows every 2-letter country
  code; regional allows only the countries mapped to its regions.
- The store country comes from the store row
  (`default_country`); when the store has none, the caller must
  pass an explicit country — `connectProvider` and
  `createHubCampaign` throw `ads_store_country_unknown` otherwise.
- `listProviders({ country, category, integration })` filters the
  registry by country using the same rule.

## 2. Country → region map (`COUNTRY_REGIONS`)

| Region | Countries |
|---|---|
| NA | US, CA, MX, GT, BZ, SV, HN, NI, CR, PA, CU, DO, HT, JM, TT, BS, BB |
| LATAM | BR, AR, CL, CO, PE, VE, UY, PY, BO, EC |
| EU | GB, DE, FR, IT, ES, NL, BE, CH, AT, SE, NO, DK, FI, IE, PT, PL, CZ, HU, RO, GR, UA, SK, SI, HR, RS, BG, LT, LV, EE, IS, LU |
| IN | IN |
| SEA | SG, TH, VN, ID, MY, PH, KH, LA, MM, BN |
| CN | CN |
| KR | KR |
| JP | JP |
| RU_CIS | RU, BY, KZ, UZ, AM, GE, AZ, KG, TJ, TM, MD |
| MENA | AE, SA, IL, EG, QA, KW, BH, OM, JO, LB, IQ, IR, MA, DZ, TN, LY |
| AF | ZA, NG, KE, GH, ET, TZ, UG, SN, CI, CM, AO, ZM, ZW, MZ, NA |
| OC | AU, NZ, FJ, PG |

A country not in this map is refused (`unknown country code —
refused, never guessed`). The map is a coarse, documented scope,
not a per-country legal claim.

## 3. Provider availability (30 + `test`)

| Provider | Scope | Integration |
|---|---|---|
| Google Ads, Meta Ads, Microsoft Advertising, TikTok Ads, Pinterest Ads, Snapchat Ads, Amazon Ads, eBay Ads, Etsy Ads, Reddit Ads, LinkedIn Ads, Criteo, Taboola, Outbrain, X Ads, Amazon DSP, The Trade Desk, Display & Video 360 | global | `registry_only` — except Meta (`reporting_only`: connector exists, Facebook account unlinked) |
| Walmart Connect | NA | `registry_only` |
| Mercado Ads | LATAM | `registry_only` |
| Flipkart Ads, Meesho Ads | IN | `registry_only` |
| Shopee Ads, Lazada Ads | SEA | `registry_only` |
| Baidu Ads, Tencent Ads | CN | `registry_only` |
| Naver Ads, Kakao Moment | KR | `registry_only` |
| Yandex Direct | RU_CIS | `registry_only` |
| LINE Ads | JP, SEA | `registry_only` |
| Test (sandbox) | global | `full_api` — the only one; not a real advertising platform |

Capabilities (`feed`, `tracking`, `campaignCreate`,
`reporting`, `attribution`) are as documented per provider, not
as verified. Auth is `oauth2` or `api_key`; credentials are
stored as `vault://` refs only, never plaintext. Rate limits are
recorded in `ads_hub_rate_limits` and refuse new calls when the
window is exhausted — never retried past a limit.

## 4. What "available" does NOT mean

- It does not mean the platform can sell in that country. A
  market launch also needs: shipping + tax rules for the country
  (`shipping_rules`, `tax_rules`), duty rates where applicable
  (`cx_duty_rates`), a published returns policy with no missing
  facts, translations for the store's languages, and a legal
  review (see `COUNTRY_LAUNCH_CHECKLIST.md`).
- It does not mean a PSP or supplier operates there: no live PSP
  and no live supplier account is connected in any country (see
  `BLOCKED_INTEGRATIONS.md`).
- It does not mean an ad account exists there: no real ad
  account is linked for any provider.
