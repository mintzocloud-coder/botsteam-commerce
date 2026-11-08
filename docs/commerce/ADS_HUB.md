# Global Advertising Integration Hub — Design

**Status:** design (8 Nov 2026). Survey: Ads Hub survey report (8 Nov 2026).
**Repo baseline:** main HEAD `b3eb7b8a`, state total 470, migrations 58, suite 587/0.

## 1. Goal

One hub where a merchant connects advertising providers, generates product
feeds from the shared catalog, configures tracking, creates campaigns only
where authorized, manages creatives, imports performance, attributes
conversions to real orders, gets AI budget + profitability recommendations,
and is monitored — without ever claiming a capability the platform does
not have.

## 2. What already exists (reuse, do not rebuild)

- `apps/storefront/src/ad-optimisation.mjs` — `addCampaign` (budget gate),
  `setCampaignStatus` (re-gates on activation), `recordMetrics` (upsert by
  campaign+date), `generateRecommendations` (underperforming / creative /
  budget_shift), `draftAdCopy`, `transitionRecommendation`.
- Spending authorization chain — AI policy cap (`dailyAdBudgetMinor`,
  default 0 blocks `launch_ad`) → `checkMoneyStep` at plan execution →
  `assertStoreBudget` at campaign create/activate → `activateCreative`
  needs owner approval + an active ads budget. Hub campaign creation MUST
  flow through `addCampaign` / `launch_ad` so these gates apply.
- P1 Creative Lab (`p1.mjs`) — creatives, variants, winner rule (≥2
  variants × ≥100 impressions), owner approval, activation gate.
- `ad_campaigns` / `ad_metrics` / `ad_recommendations` (migration 0033).
- Strategy Engine (`strategy.mjs`) — per-product expected contribution by
  country; the profitability source for ad recommendations.
- Truth Engine (`ai-truth.mjs`) — ad spend is single-source, reported,
  never cross-checked. The hub does not change that.
- Affiliate first-touch attribution (`mv.mjs`) — the pattern for ad-click
  attribution (session hash → order), not the code (no ad-click table).
- Agentic ACP feed (`agentic.mjs` `buildAcpFeed`) — the pattern for
  building a feed from live variants/inventory/pricing, not the feed
  itself (it is an agent-checkout feed).
- `ai_integrations` registry — provider connections are registered here;
  the hub extends it with an `"ads"` kind (check migration 0038 for a
  kind CHECK before adding).

## 3. Honest capability map (the rule the hub enforces)

Every provider row carries `integration_type` and `verified`:

| integration_type | Meaning |
|---|---|
| `full_api` | A connector exists AND the account is linked AND the capability was exercised. Campaign creation + reporting through the API. |
| `reporting_only` | Performance can be imported (file/manual/API read) but no campaign writes. |
| `manual` | No connector. Feeds are generated files, tracking is config + verification checklist, campaigns are created by hand on the platform. |
| `registry_only` | The provider is known to the registry (availability, scopes, docs) but nothing is connected. No claim beyond the registry entry. |

**Verified state on 8 Nov 2026:**

- `test` — the only `full_api` provider in-repo (sandbox adapter).
- `meta` — connector exists (`meta_ads` CLI) but the live check failed
  with `FACEBOOK_ACCOUNT_LINK_REQUIRED`: no Facebook account linked.
  Until Harshal links it, Meta is `reporting_only`/`manual` in the hub,
  never `full_api`. Do not claim live Meta sync.
- Every other named provider (Google, Microsoft, TikTok, Pinterest,
  Snapchat, Amazon Ads, Walmart, eBay, Etsy, Mercado Ads, Flipkart,
  Meesho, Shopee, Lazada, Reddit, LinkedIn, Criteo, Taboola, Outbrain,
  Baidu, Tencent, Naver, Kakao, Yandex, + regional) — `registry_only`.
  No connector exists for any of them in `/opt/hatch/connectors/` or
  `~/workspace/custom-connectors/`. The registry records their
  availability scope, auth kind, required scopes, and capabilities as
  documented — not as verified.
- `amazon_sp_api` carries an `"Ads"` scope string in the registry; no
  Amazon Ads API call exists behind it. `google_merchant_center` /
  `google_search_console` are registry rows with empty scopes, no live
  check. The hub must not present registry rows as connections.

## 4. Country–platform availability registry

The registry is static data in `ads-hub.mjs` (`ADS_PROVIDERS`), not a
table — availability is a property of the provider, not of a merchant.

- Each entry: `{ id, name, category, availability, auth, scopes,
  capabilities, integration, rateLimit, notes }`.
- `category`: `search | social | shopping | marketplace | native |
  programmatic | regional`.
- `availability`: `{ type: "global" }` or `{ type: "regions", regions:
  [...] }` with regions `NA | LATAM | EU | IN | SEA | CN | KR | JP |
  RU_CIS | MENA | AF | OC`. Region membership is a coarse, documented
  scope — not a per-country legal claim. `providerAvailability(provider,
  country)` returns `{ allowed, reason }`: `global` allows every
  2-letter country code; regional allows only the countries mapped to
  its regions (explicit small map for IN/KR/CN; other regions resolve
  through the country→region table in the registry, `unknown` country
  codes are refused, never guessed).
- `auth`: `oauth2 | api_key | none` + the credential reference rule:
  credentials are stored as `vault://` refs only, never plaintext.
- `scopes`: the provider's documented OAuth scopes / API permissions
  (e.g. Meta `ads_read, ads_management`; Google Ads `adwords`).
  `discoverPermissions` records which scopes a connected account
  actually granted vs required — for `test` all are granted; for
  unconnected providers the discovery returns `missing` with the
  required list, never a guessed grant.
- `capabilities`: `{ feed, tracking, campaignCreate, reporting,
  attribution }` booleans per provider, as documented.
- `rateLimit`: the provider's documented call budget (e.g. Meta: CLI
  refuses all calls ~60s after a `rate_limited` error). The hub records
  calls in `ads_hub_rate_limits` and refuses new calls when the window
  is exhausted — never retries past a limit.

Provider list (30): google, meta, microsoft, tiktok, pinterest,
snapchat, amazon_ads, walmart, ebay_ads, etsy_ads, mercado_ads,
flipkart_ads, meesho_ads, shopee_ads, lazada_ads, reddit, linkedin,
criteo, taboola, outbrain, baidu, tencent, naver, kakao, yandex,
line_ads, x_ads, amazon_dsp, the_trade_desk, dv360. (`test` is the
sandbox provider, not a registry marketing entry.)

## 5. Migration 0059 — new tables (all RLS FORCED + org_isolation + GRANTs)

| Table | Purpose | Machine |
|---|---|---|
| `ads_hub_provider_configs` | per org/store/provider connection: `provider`, `integration_type`, `status`, `auth_ref` (vault:// only, CHECK), `scopes_granted JSONB`, `connected_at`, `last_sync_at` | `disconnected → connected / error`, `connected → disconnected / error`, `error → disconnected` |
| `ads_hub_permissions` | permission-discovery rows: `config_id`, `scope`, `granted`, `discovered_at` (UNIQUE config+scope) | — (append-only facts) |
| `ads_hub_feeds` | per store/provider feed: `format` (`google_shopping \| meta_catalog \| tiktok \| generic_csv`), `status`, `row_count`, `last_generated_at` | `draft → active / paused`, `active → paused`, `paused → active` |
| `ads_hub_feed_generations` | one row per generation: `feed_id`, `row_count`, `invalid_rows JSONB` (named, never silently dropped), `rows JSONB` (capped snapshot) | — |
| `ads_hub_tracking` | per store/provider tracking: `tracking_type` (`pixel \| tag \| server_api \| manual`), `config JSONB`, `status`, `verified_at` | `inactive → active`, `active → inactive` |
| `ads_hub_clicks` | ad-click attribution: `session_token_hash`, `provider`, `campaign_id` (nullable — external campaigns have no local campaign), `clicked_at` (first click wins, UNIQUE org+session hash, copied from the affiliate pattern) | — |
| `ads_hub_attributions` | order attribution: `order_id`, `campaign_id`, `provider`, `model` (`first_touch \| last_touch`), `weight_bps`, `attributed_revenue_minor`, UNIQUE(org, order_id, model) | — |
| `ads_hub_optimizations` | cross-provider budget recommendations: `store_id`, `campaign_id` (nullable), `provider`, `action` (`shift_budget \| raise_cap \| pause \| keep`), `amount_minor`, `reason`, `status` | `proposed → approved / rejected`, `approved → applied` |
| `ads_hub_alerts` | monitoring alerts: `store_id`, `campaign_id`, `provider`, `kind`, `severity`, `message`, `status` (deduped open alerts) | `open → acknowledged / resolved`, `acknowledged → resolved` |
| `ads_hub_rate_limits` | API call budget: `provider`, `window_start`, `calls`, `limit_per_window` (UNIQUE provider+window) | — |

Alters in 0059 (existing tables, no new money tables):

- `ad_campaigns.platform` CHECK: extend `('meta','google','other')` to
  the full hub provider list, and extend `adPlatformSchema`
  (`validation.mjs`) to match. Campaigns for providers without a live
  connector are created `paused` and marked `manual` — they spend
  nothing until the platform work is done by hand.
- `ad_metrics.source` CHECK: extend `('manual','test')` with
  `'import'` and `'api'` so hub imports are labelled by origin.
- `ai_integrations.kind`: add `"ads"` if the migration-0038 CHECK
  allows it (verify first; if the CHECK is closed, extend it here).

State-transition rows for the 5 machines above; count them in the
migration and update the state-total literal (470) in every drift test
(grep the whole repo) and the migration count (58 → 59) in
`tests/migrate.test.mjs`.

## 6. Engine — `packages/commerce-core/src/ads-hub.mjs`

Exported from the package index (`export * from "./ads-hub.mjs"`).
Functions (all take `client, orgId` first; never BEGIN/COMMIT):

- `listProviders({ country, category, integration })` — registry
  filtered by availability + category + integration type.
- `getProvider(providerId)` / `providerAvailability(providerId,
  country)` — `{ allowed, reason }`.
- `connectProvider(client, orgId, storeId, { provider, authRef })` —
  `authRef` must match `vault://` (plaintext refused); provider must
  be allowed in the store's country; creates a `disconnected` config
  (connected only after a successful permission discovery).
- `disconnectProvider(...)` — walks the config to `disconnected`.
- `discoverPermissions(client, orgId, configId)` — writes
  `ads_hub_permissions` rows; `test` grants all required scopes;
  unconnected providers return `{ granted: [], missing: [...] }`.
- `generateFeed(client, orgId, storeId, providerId)` — builds rows from
  live products/variants + primary offer + inventory (tracked → stock
  only while available > reserved; untracked → availability `unknown`,
  never guessed; missing price/image rows go to `invalid_rows` by
  name); provider format mapping (Google Shopping fields vs Meta
  catalog vs TikTok vs generic CSV); writes a feed + generation row.
- `configureTracking(client, orgId, storeId, { provider, trackingType,
  config })` / `verifyTracking(...)` — config record + verification
  checklist; verification is recorded, never claimed from a probe the
  hub cannot run.
- `createHubCampaign(client, orgId, storeId, { provider, name,
  dailyBudgetMinor, currency })` — provider must be connected (or
  `test`); country must allow the provider; then delegates to
  `addCampaign` so the store budget gate applies; non-`test` providers
  without a live connector create the campaign `paused` + `manual`.
- `importPerformance(client, orgId, storeId, { provider, rows })` —
  idempotent on (campaign, date) via `recordMetrics`; `source` is
  `'import'`; rows name their campaign; unknown campaign → refused
  with the name, never silently skipped.
- `recordAdClick(client, orgId, { sessionTokenHash, provider,
  campaignId })` — first click wins (ON CONFLICT DO NOTHING).
- `attributeOrder(client, orgId, { orderId, sessionTokenHash, model })`
  — looks up the click, writes `ads_hub_attributions` idempotently;
  attributed revenue comes from the real order total; unknown margin
  stays unknown (never guessed).
- `recommendBudget(client, orgId, storeId)` — reads `ad_metrics` +
  Strategy Engine contribution per product; recommends shifts toward
  ROAS-positive campaigns within the store cap; a recommendation is a
  plan (status `proposed`), never an applied change.
- `monitorCampaigns(client, orgId, storeId)` — checks spend vs cap
  (from `ad_metrics` + `store_marketing_budgets`), ROAS below
  threshold, stale performance (no rows in 7 days), disapproved
  creatives; opens deduped `ads_hub_alerts`.
- `checkRateLimit(client, orgId, provider)` / `recordApiCall(...)` —
  refuses when the provider window is exhausted.

## 7. Admin — `/admin/ads` hub

Add `Agentic Commerce`'s neighbour: `Ads Hub` (`/admin/ads`) to
`ADMIN_NAV`. The existing ads pages (`adsPage`, `newCampaignPage`,
`campaignDetailPage`) stay; the hub adds pages: Providers,
Provider detail (permissions discovery), Feeds, Feed detail
(generation + invalid rows), Tracking, Campaigns (hub create flow),
Performance (import form + per-campaign report), Attribution,
Optimizations, Monitoring (alerts). Audited POST routes (CSRF +
`writeAdminAudit`, verb→status mapping in dispatch): connect /
disconnect / discover-permissions / generate-feed / configure-tracking
/ verify-tracking / create-campaign / import-performance / record-click
(only via the click endpoint, not admin) / attribute-order /
approve-optimization / reject-optimization / apply-optimization /
acknowledge-alert / resolve-alert.

## 8. Tests

- `packages/commerce-core/src/ads-hub.test.mjs` — registry filtering by
  country/category; availability refusal for unknown countries;
  connect refuses plaintext auth refs; permission discovery for `test`
  vs unconnected; feed generation from real rows (valid + invalid
  named); tracking config + verify; hub campaign creation through the
  budget gate (over-cap refused); performance import idempotency;
  click first-touch + order attribution; budget recommendation is a
  plan, never applied; monitoring alerts deduped; rate-limit refusal.
- `apps/storefront/src/ads-hub-pages.test.mjs` — real-HTTP admin flow:
  hub → connect `test` → discover → generate feed → tracking →
  create campaign → import performance → attribution → optimization
  approve → alert acknowledge; CSRF + owner-session rules as in
  existing pages tests.
- Suite target: 587 + new (count from the run, never assume).

## 9. Acceptance criteria (production verification)

- Full suite green; `npm run check` OK.
- Push with blob-verify (Lesson 149: full-tree diff first, explicit
  file list); CI success; deploy success; staging smoke green
  (storefront + api `/health` 200, `/admin` no-session 404).
- FEATURE_MATRIX amendment + this doc + repo-truth entry + MEMORY
  update + report to Harshal in English.
- Honest limits carried into the report: only `test` is `full_api`;
  Meta is unusable until the Facebook account is linked; all other
  providers are `registry_only` until a connector + credentials exist;
  feeds are generated files, not live platform syncs; attribution is
  first/last-touch from recorded clicks, not platform-reported
  attribution; no live campaign writes happen for any real provider.

## 10. Non-goals (this wave)

- No new ad connectors (Google/TikTok/etc.) — those are separate
  connector builds with their own OAuth flows.
- No live platform sync, no spend of real money, no billing/credits
  visibility (no Ads tool returns those).
- No second budget gate, no second creative system, no second
  attribution model — reuse `ad-optimisation.mjs`, P1 Creative Lab,
  and the affiliate first-touch pattern.
