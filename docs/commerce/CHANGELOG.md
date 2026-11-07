# CHANGELOG.md — Autonomous Commerce V2

Format: dated entries, newest first. Every entry names the commit
and CI run where one exists. See IMPLEMENTATION_STATUS.md for the
full dated narrative and TEST_EVIDENCE.md for test evidence.

## 2026-11-07
- **Phase 4 v2.2 — Authority & Budget depth, Cash Flow depth, 9-step launch flow live TESTED** — the budget burn recorded per check, the margin floor enforced at plan creation (a price below cost + floor refuses the plan), cash flow with expected vs received and a runway only when there is burn, and the 9-step launch flow running live (step 7 asks the owner unless the policy is Bounded Autonomy and every variant clears the floor). Migration 0042; state total 222; suite 433 pass / 0 fail; scaffold 191. Commit `f77b01a0` (code + docs), CI green. Pipeline run 42400986812 completed success — staging now serves storefront 00009-fqj + api 00008-bmc.
- **Phase 4 v2.1 — orchestration, workflows, registry, True Profit, decisions, morning brief TESTED** — the CEO and the 20 agents talk through one event bus with routing and handoffs; workflows run only the safe actions and refuse money actions at creation; the Integration Registry shows the real status of all 8 connections (test ones connected, SP-API/Razorpay/Stripe needs_credential, Merchant Center/Search Console not_configured); True Profit with every component named; every executed step records a decision with its evidence; the morning brief reads yesterday's records. Migration 0041; state total 215; suite 429 pass / 0 fail; scaffold 191. Commits `de675eb5` (code + docs) + `c07b62d6` (docs fix), CI green. Pipeline run 42399611032 completed success — staging now serves storefront 00008-7tc + api 00007-zlh.
- **Phase 4 v2 — Business Memory, Opportunity Radar, Experimentation Lab, Risk & Fraud, all 23 /ai/* pages TESTED** — sourced memories with confidence and expiry; four deterministic radar rules with auditable scores; controlled tests that never declare a winner on too few samples; five-area risk scoring with deduped alerts; every AI page owner-gated and reading real data. Migration 0040; state total 209; suite 424 pass / 0 fail; scaffold 191. Commits `cdd88afd` (code + docs), CI green. Pipeline run 42397843125 completed success — staging now serves storefront 00007-4cj + api 00006-8kc.
- **P5-10/11/13 + P8-06 — custom reports, AI dashboard, screens, signed canary CI/CD TESTED LIVE** — saved report definitions with live re-runs; exports in CSV/JSON/XLSX/PDF with a SHA-256 manifest; pivots that never invent a cell; the AI dashboard (real cost, unknown cost counted, forecast vs actual unknown, experiments not built); all 10 analytics screens render with the mobile viewport meta and owner-only access; the signed canary pipeline (WIF auth, cosign keyless signing, 10% canary + tag-URL smoke + promote/rollback) proven live on staging. Suite 417 pass / 0 fail; scaffold 191. Commits `ac195457` (code) + `486c37db` (docs + pipeline), CI green. The pipeline's first live run (42395226652) completed success: WIF auth, cosign sign + verify, canary deploy, smoke green — staging now serves storefront 00006-p6s + api 00005-frz.
- **P5-03/07/08/09/12 — funnel + reports TESTED** — the real guest flow records the funnel (cart/checkout/place/pay events, best-effort behind a SAVEPOINT) with reconciliation against source records; product report (contribution from the primary offer), finance report (PSP/settlements/realized margin), cohorts + campaigns (CTR/ROAS, SEO says no source), data-quality monitors that open one deduped alert per breach; all five pages under /admin/analytics. Suite 409 pass / 0 fail; scaffold 191. Commit `91452736`, CI green.
- **Phase 5 — P8 hardening + staging deploy TESTED + DEPLOYED** — CSRF tokens on all 57 admin POST forms (session-bound HMAC, 403 without a token) + npm audit --audit-level=high in CI (green) + staging live on GCP (Cloud Run scale-to-zero + Cloud SQL db-f1-micro with backups + PITR, 38 migrations via a Cloud Run Job, smoke + load smoke green, rollback drill proven). Storefront https://commerce-staging-storefront-2hgwuc7hhq-el.a.run.app, api https://commerce-staging-api-2hgwuc7hhq-el.a.run.app. Cost ~$11/month (the DB). Suite 399 pass / 0 fail; scaffold 191. Commits `c1969a84`, `2c36d135`, `e4f390f8`, `68d8d585`, `81f2e7b8`, CI green. Live PSP/supplier accounts, live orders and production autonomy stay BLOCKED_EXTERNAL.
- **Phase 4 v1 — AI Business Manager TESTED** — 20 departments as agents + authority modes (Observe Only / Supervised Autonomy LAUNCH / Bounded Autonomy) + scored opportunities + action plans + durable executions with idempotency keys + the approval gate (money steps need the owner's yes) + deterministic financial snapshots + alerts + /admin/ai command center. Migration 0038, 33 machine rows, state total 171 -> 204. 10 tests green; suite 392 pass / 0 fail; scaffold 179. Commit `f693dd55`, CI green.
- **P5 analytics foundation (P5-01/02/04/05/06) TESTED** — canonical event taxonomy (consent-gated buyer behaviour refused) + raw fact ingestion with dedup + late flags + per-order realized-margin projection (unknown != zero, source lineage) + metric registry (nine canonical metrics) + executive dashboard /admin/analytics with drilldown. Migration 0037, no machine rows, state total 171. 9 tests green; suite 382 pass / 0 fail; scaffold 176. Commit `1dd44e0c`, CI green.
- **Supplier adapter framework + capability matrix TESTED** — thirteen-method SupplierAdapter contract (§7.2) + deterministic test adapter + 25-check conformance suite + capability matrix (migration 0036, state total 160 -> 171) + the gate (no method without verified_sandbox/verified_live, scope-checked) + /admin/suppliers. Live adapters BLOCKED_EXTERNAL (supplier accounts needed). 10 tests green; suite 373 pass / 0 fail; scaffold 173. Commit `865dd240`, CI green.
- **P3-08 (settlement import and reconciliation) TESTED** — importSettlementBatch (payout arithmetic validated, idempotent re-import) + window-based reconciliation (totals deltas + per-line matched/unmatched/unverified) + variance resolve with note + /admin/settlements. Migration 0035, state total 157 -> 160. 8 tests green; suite 365 pass / 0 fail; scaffold 166. Commit `24fca589`, CI green.
- **P3-07 (full/partial refund and chargeback model) TESTED** — issueRefund with ceiling + balanced ledger reversal + order walk + order.refunded outbox; chargebacks opened/won/lost/accepted (order never moves while open); signed webhook chargeback events (SAVEPOINT fix for 25P02); /admin/refunds. Migration 0034, state total 151 -> 157. 11 tests green; suite 357 pass / 0 fail; scaffold 163. Commit `27084526` + fix `4772abd0` (P1-04 per-entity assert 15 -> 17), CI green.
- **P3-06 (failed/expired/authorized-only/mismatched payment recovery) TESTED** — finder + capture/release/retry/cancel-stale-order/re-confirm; mismatched never auto-resolved; /admin/payments. 8 tests green; suite 346 pass / 0 fail; scaffold 160. Commit `cb14d6b8`, CI green.
- **P3-05 (capture verification + order creation/outbox) TESTED** — confirmPaidOrder verifies intent/order/amount/quote, placed → paid + order.paid outbox in one tx; order-status gate on session creation; captured-webhook hook. 6 tests green; suite 338 pass / 0 fail; scaffold 157. Commit `feff3c0e`, CI green.
- **AI E-commerce Business Manager added to the plan (no code)** — design doc `docs/commerce/AI_BUSINESS_MANAGER.md` + FEATURE_MATRIX §35 + BACKLOG entry. P6 AI CEO was already planned; new: 20 departments, 12 advanced systems, 23 /ai/* pages, authority modes (Supervised Autonomy at launch), 9-step autonomous launch flow, AI performance metrics. Phase 4 = Manager v1 (after Phase 3).
- **Phase 6 workstream I (ad optimisation) TESTED — Phase 6 COMPLETE** — migration 0033 (ad_campaigns + ad_metrics + ad_recommendations, state total 146 -> 151). Computed recommendations from entered metrics + AI-drafted ad copy; live sync needs ad accounts, never spends without Harshal's yes + approved limit. 5 tests green; suite 332 pass / 0 fail; scaffold 155. Commit `9520ed59`, CI green.
- **Phase 6 workstream H (voice AI) TESTED** — migration 0032 (voice_assets, state total 141 -> 146). Voice descriptions (TTS) + voice notes + voice search (ASR), Hindi/Hinglish first; test adapter returns text only, no audio yet — real audio when a TTS provider is connected. 5 tests green; suite 327 pass / 0 fail; scaffold 153. Commit `e3679d94`, CI green.
- **Phase 6 workstream F (competitor research) TESTED** — migration 0031 (competitors + assortment + price observations + reports, state total 136 -> 141). Manual entry + test adapter; every number from stored rows, AI writes only the summary prose; live connectors only when Harshal approves a source. 5 tests green; suite 322 pass / 0 fail; scaffold 151. Commit `cb530498`, CI green.
- **Phase 6 workstream E (store in own language) TESTED** — migration 0030 store_locales + translations (English + 22 scheduled languages, IndicTrans2; draft -> approved -> published, state total 131 -> 136). AI drafts, owner approves; only published translations render — PDP (name + description) + collection pages (title + product names) with a language switcher; /shop + search listings still English (carried). 5 tests green; suite 317 pass / 0 fail; scaffold 149. Commit `58f3eac7`, CI green.
- **Phase 6 workstream D (A+ content) TESTED** — no new migration: an A+ set is an ai_contents row (kind a_plus, subject a product), draft -> approved -> published on the workstream A machine (state total stays 131). AI writes only the brand-story prose from the product's real facts; banner headline = product name, comparison rows = real price/brand/category/SKU; only published sets render on the PDP; /admin/a-plus drafts, approves, publishes, rejects (audited). 4 tests green; suite 312 pass / 0 fail; scaffold 147. Commit `415f5fec`, CI green.
- **Invoice tax is country-aware (0029)** — Harshal: worldwide launch — the invoice shows the tax of the order's country (VAT/GST/sales tax per the store's rule for that country) + the destination country. GB order → UK VAT 20%; IN order → GST 18%. 5 tests green; suite 308 pass / 0 fail. Commit `b65dea69`, CI green.
- **Phase 6 workstream C (size charts) TESTED** — migration 0028 size_charts + size_chart_rows + product_size_charts (draft -> approved -> published, draft/approved -> rejected, RLS FORCED; state total 131). Category defaults + per-product overrides; AI draft advises sizes/measurements only (ai_job trail, [TEST]-tagged) — numbers always the owner's; only published charts render on the PDP. Suite 307 pass / 0 fail; scaffold 145. Commit `9531f742`, CI green.
- **Phase 6 workstream B (invoice generation) TESTED** — migration 0027 invoices (snapshot from the order, INV- sequence, issued -> voided, RLS FORCED; state total 126). First view issues one invoice per order (idempotent; a race re-reads instead of a second number); printable HTML with line items, freight/tax/discount, per-currency totals, tax rule name + rate snapshotted, no GSTIN invented; on /account order pages and /admin orders; void is audited. No AI in the numbers. Suite 304 pass / 0 fail; scaffold 143. Commit `f951c7b9`, CI green.
- **Phase 6 workstream A (AI generation service) TESTED** — migration 0026 ai_jobs + ai_contents, `packages/ai/` interface + deterministic test adapter + conformance + job/content lifecycle. Suite 300 pass / 0 fail; scaffold 141; state total 124. Commit `89f46add`, CI green.
- **Phase 6 AI Content & Growth Suite ADDED** — Harshal: competitor research, image/logo/video generation, voice AI, invoice generation, entire store in own language, all ad platform optimising, size chart, Amazon-style A+ content — all AI-generated. Design doc `docs/commerce/AI_CONTENT_SUITE.md`, FEATURE_MATRIX §32, BACKLOG Phase 6. Rules: draft-first (owner approves), no fake reviews, invoices exact from ledger, ads never spend without an approved limit. Text via Azure OpenAI gpt-5-mini — CORRECTION 7 Nov ~21:20 IST: stored credential rejected (401), reconnect requested; image/video provider CHOSEN: Azure (Harshal) — deployments unverified until reconnect.
- **Master Spec Phase 2 remainder TESTED** — admin UI (read-only dashboard/stores/products/orders/customers/promotions, commit `7d8a7c30`) + theme builder (commit `93d9cfdf`) + blog (commit `bbd07c71`) + reviews verified-purchase (commit `072ce4da`, CI green). Suite 294 pass / 0 fail; scaffold 135; state_transitions 113 rows. Phase 2 closed except the carried items (facets, merchandising, bundle builder UI, Q&A, cross-sell).
- **P3-03 TESTED** — signed webhook inbox + dedup. Commit `5c30f511`,
  CI `42356150612` green. 228 tests. ADR-008.
- **Master Spec audit (Phase 0)** — spec MUSE-DS-COMMERCE-MASTER-001
  read in full; FEATURE_MATRIX.md + ARCHITECTURE.md +
  DATABASE_SCHEMA.md + INTEGRATION_MATRIX.md + DESIGN_SYSTEM.md +
  SEO_RULES.md + POLICY_REQUIREMENTS.md + TEST_PLAN.md +
  DEPLOYMENT_RUNBOOK.md + KNOWN_GAPS.md + this file created in
  docs/commerce/. Phase 1 slice 1 (collections/categories) started.
- **P3-02 TESTED** — authoritative server-side pricing. Commit
  `c86f9fd5`, CI `42354350078` green. 214 tests. ADR-007.
- **P3-01 TESTED** — PSP interface + test adapter. Commits `2e6153be`
  + `073b8faf`, CI `42353155766` green. 206 tests.

## 2026-11-07 (earlier)
- **P2-12 TESTED** — store-from-template E2E + page publish API.
  Commit `1801c436`, CI `42350865118` green. 202 tests.
- **P2-11 TESTED** — revisions publish/rollback + flags. Commit
  `d5bb532e`, CI `42350100047` green. 200 tests.
- **P2-10 TESTED** — redirects/canonical/sitemap/schema/a11y. Commit
  `2ca673c4`, CI `42349475662` green. 195 tests.
- **P2-09 TESTED** — store registry/wizard/preview. Commit `5db3a56d`,
  CI `42347984303` green. 185 tests.
- **P2-08 TESTED** — legal/FAQ/contact. Commit `76c9b439`, CI
  `42347140928` green. 177 tests.
- **P2-07 TESTED** — customer account/orders/returns. Commit `e18fb080`,
  CI `42345975339` green. 173 tests.
- **P2-06 TESTED** — guest checkout UX. Commit `44f0f946`, CI
  `42345611704` green. 168 tests.
- **P2-05 TESTED** — cart UI/API. Commit `e2e725f4`, CI `42345044705`
  green. 163 tests.
- **P2-04 TESTED** — navigation/filters/search/pagination. Commit
  `013f6682`, CI `42344818266` green. 158 tests.
- **P2-03 TESTED** — home/category/search/PDP rendering. Commit
  `3593eef3`, CI `42344461596` green. 152 tests.
- **P2-02 TESTED** — theme tokens + page/block schema. Commit `1e09fde1`,
  CI `42344180444` green. 147 tests.
- **P2-01 TESTED** — multi-domain routing. Commit `e20d4839`, CI
  `42343828996` green. 138 tests.
- **P1-12 TESTED — P1 COMPLETE.** Commit `227653bd`, CI `42343442614`
  green. 131 tests.
- **P1-01…P1-11 TESTED** — see IMPLEMENTATION_STATUS.md (commits
  `249a9dd1` … `6e36e693`, all CI green).
- **P0 DONE except P0-07 Temporal half.** Repo created
  (`mintzocloud-coder/botsteam-commerce`), seed + CI green.
- **Master Spec Phase 1 slice 1 TESTED** — collections + categories.
  Migration 0021, 7 owner API routes (36 OpenAPI paths), storefront
  /collections, /categories, /new-arrivals, /best-sellers, /trending,
  /deals, /sale. 9 tests green; suite 237 pass; scaffold 116.
  Commit `84cda3af`, CI `42358031565` green.

- **Master Spec Phase 1 slice 2 TESTED** — global shell.
  Migration 0022 (announcements + wishlist_items), 4 owner API
  routes (39 OpenAPI paths), storefront announcement bar, header
  search + suggestions, category menu, wishlist with guest merge.
  6 tests green; suite 243 pass; scaffold 121.
  Commit `b4962486`, CI `42359470145` green.

- **Master Spec Phase 1 slice 3 TESTED** — PDP/cart/checkout
  hardening + tracking. PDP delivery from real shipping rules,
  buy-now, cart free-shipping progress, save-for-later, header cart
  drawer, /track-order + /order-status/[id]. 6 tests green; suite
  249 pass; scaffold 123. Commit `c143f7e5`, CI `42360132310` green.

- **Master Spec Phase 2 promotions engine (P4) TESTED** — migration
  0023, engine (5 kinds, margin floor, stacking, caps, coupons),
  priceCheckout discount wiring (P3-02's discount=0 CLOSED),
  6 owner API routes (43 OpenAPI paths), /deals + /sale + PDP
  sale display + cart coupon. 21 tests green; suite 270 pass;
  scaffold 129. Commit `39d96fcb08271b7b2dade48ebc6bc8a4ef1b9106`
  (code `d151fe9f2ed8989598e4fbc2f17a0f8dcaa06dc4` + the missed
  `checkout.mjs` follow-up); CI run `42362840435` SUCCESS.
  (Also records slice 3's commit `c143f7e5` + CI `42360132310`,
  which was on disk but unpushed when slice 3 closed.)
