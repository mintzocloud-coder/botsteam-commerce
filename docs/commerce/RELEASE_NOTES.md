# RELEASE_NOTES.md — Autonomous Commerce V2

Source: Blueprint v2 §64. Status: 2026-11-08 (Wave 0066; state
total 672, migrations 66).

Promoted from `CHANGELOG.md` (dated entries, newest first, each
naming commit + CI run where one exists). That file remains the
full changelog; this file is the §64-named release-notes view:
one entry per shipped wave/release, newest first.

## Verification basis

- `CHANGELOG.md` (105 lines) covers 7 Nov 2026 in detail and
  stops there; waves after 7 Nov are recorded as amendments in
  `FEATURE_MATRIX.md`, which is the source for the 8 Nov entries
  below. Suite numbers are the ones recorded in those sources.
- Suite size at wave-0066 close: 1149
  passing (coordinator to confirm).

## 2026-11-08 — Wave 0066: Reliability + Security + Docs

- Migration 0066 (18 tables, 44 machine rows, state total
  628 → 672, migrations 66): SLOs + error budgets, ops alerting
  routing via the 0060 sender, DR restore drills
  (rebuild-from-migrations into a temp DB), CDN config +
  invalidation log (no live CDN account — provider-gated),
  PostgreSQL full-text search over products (tsvector, trigger-
  maintained), TOTP MFA for owner sessions (AES-256-GCM, backup
  codes sha256-hashed, per-owner opt-in), durable rate limits +
  bot blocks, DSAR requests + consent records + retention
  policies/runs, accessibility findings, search analytics,
  outbox dead-letter queue (redriveable). Plus this §64
  documentation set. Staging: storefront `00033-mvr`, api
  `00032-sjz` at wave-0065 close (wave-0066 deploy pending
  coordinator confirmation).

## 2026-11-08 — Wave 0065: BI Wave 2

- Migration 0065, state total 588 → 628, suite 1032/0, commit
  `435549de`, CI 42467992046 success, deploy 42475015499 success,
  staging storefront `00033-mvr` / api `00032-sjz`, smoke green.
  Health scoreboard (composite 0–100 + KPI thresholds/breaches +
  alerts), evaluation gaps closed (5 rule families record in
  production), product lifecycle, returns prevention, sentiment
  (transparent lexicon_v1), incubator pipeline, trend
  (internal-demand only), market expansion, pricing experiments,
  portfolio allocator. Deploy pipeline fix in the same wave:
  cosign-installer replaced with authenticated `gh release
  download` + retries (same v2.5.2, same signature verification).
  Honest limits: no external trend feed, no ML sentiment,
  `AGENTIC_WEBHOOK_SECRET` still unprovisioned on staging.

## 2026-11-08 — Wave 0064: Advanced modules

- Migration 0064, state 541 → 588, suite 921/0, commit `2a13a15e`,
  CI 42463314480 success, deploy 42463314467 success, staging
  storefront `00032-s9b` / api `00031-9fq`, smoke green. PIM,
  merchandising rules, SaaS quotas + billing, API keys
  (raw-once/sha256, scopes, live Bearer `sk_…`), signup + KYC,
  partner portal, app marketplace listing/install. Honest limits:
  no real charges, no payout execution, email verification
  queued-only, per-minute limit worker-local.

## 2026-11-08 — Waves 0059–0063

- **0059 Ads Hub**: 30-provider registry + test sandbox, feeds,
  tracking, attribution, rate limits. Only `test` is `full_api`;
  Meta `reporting_only` (account unlinked); all others
  `registry_only`.
- **0060 Storefront must-haves + sender + scheduler + RBAC +
  checkout payment UI**: PDP gallery, enriched cards, 19 homepage
  sections, notification sender (QUEUED until a provider
  connects), scheduler entry point, RBAC activated, place → pay →
  confirm-paid checkout against the test PSP.
- **0061 BI Wave 1**: profit leakage, catalog quality, supplier risk.
- **0062 CX reliability**: RMA returns, supplier disputes,
  delivery promises, duty + HS codes, scoped fraud, dunning.
- **0063 CX experience + AP2/A2A/MCP**: loyalty, gift cards, store
  credit, visual search, retention, sizing fit, creators.
- Acceptance test 15/15 PASS on staging (suite 587/0 at that
  point, migrations 58, state total 470).

## 2026-11-07 — Phase 4 v2.2, v2.1, v2; Phase 5; P5; Phase 6

See `CHANGELOG.md` for the full dated entries. Headlines:
Phase 4 v2.2 (authority + budget depth, cash flow, 9-step launch
flow; migration 0042; state 222; suite 433; staging storefront
`00009-fqj` + api `00008-bmc`); Phase 5 P8 hardening + staging
deploy (CSRF on 57 admin forms, `npm audit --audit-level=high`,
staging live on GCP Cloud Run + Cloud SQL with backups + PITR,
38 migrations, ~$11/month; suite 399); P5 analytics foundation
and reports; Phase 6 AI Content & Growth Suite (A–I) complete.

## 2026-11-07 — P0–P3

Repo created (`mintzocloud-coder/botsteam-commerce`); P0–P2 core,
P3 PSP/pricing/webhooks/capture/recovery/refunds/chargebacks/
settlements, supplier adapter framework + capability matrix.
Suite 228 at P3-03; 270 at the Phase 2 promotions engine.

## Still blocked (not a release)

Live PSP test keys (P3-04), live supplier accounts, live order
pilot, production deploy, and `AGENTIC_WEBHOOK_SECRET` on staging
— all need the owner's accounts/keys/yes. See
`BLOCKED_INTEGRATIONS.md`. No release note here claims a live
integration that is not verified.
