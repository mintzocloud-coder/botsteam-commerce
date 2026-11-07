# Backlog — P0–P8 work items

States: `UNSTARTED`, `READY`, `IN_PROGRESS`, `BLOCKED_INTERNAL`,
`BLOCKED_EXTERNAL`, `IN_REVIEW`, `TESTED`, `DEPLOYED_STAGING`,
`DEPLOYED_PROD`, `ACCEPTED`. Source: master plan §27. One canonical item
per ID; never mark ACCEPTED because code was merely generated.

## P0 — Repository truth, working environment
| ID | Task | State |
|---|---|---|
| P0-01 | Clone/read current private repo and PRD/master MD | TESTED (repo truth recorded 2026-11-07; new repo created separately) |
| P0-02 | Run baseline install/build/check/test | TESTED (new-repo scaffold: `npm ci` OK, check OK, tests 2/2 pass; CI run 42335276633 green 2026-11-07) |
| P0-03 | Map original 96 modules/60 E2Es/114 UX + DEP gates to safe reuse | TESTED (`REUSE_MATRIX.md`: REUSE 28 / ADAPT 46 / EXCLUDED 22; code inventory from main `a83f0377`, 447 blobs) |
| P0-04 | ADRs on first-party storefront / modular monolith | TESTED (ADR-006 package home + `DEPENDENCY_GRAPH.md` with allowed directions; enforcement lint is P1 work) |
| P0-05 | External account/credential/legal gates + owner checklist | TESTED (`PROVIDER_GATES.md`) |
| P0-06 | Tasks/PR branch conventions, code owners, CI statuses | TESTED (`CONTRIBUTING.md`; CI run 42335276633 green) |
| P0-07 | Local & CI Postgres + Temporal tests and fixtures | IN_PROGRESS (Postgres TESTED: local PG 16.15 + disposable `commerce_test` DB + CI `postgres:16` service; Temporal OPEN — no local server on this VM, no workflow code yet; dev-server smoke test lands with the first workflow in P1) |
| P0-08 | Test data factories, immutable fixture evidence, seed/reset | TESTED (`packages/db/src/fixtures.mjs` — deterministic fixed-ID rows, idempotent seed, TRUNCATE reset, counts returned; 2 fixture tests green against real PG) |
| P0-09 | Typed config validation, `.env.example`, secrets abstraction | TESTED (`packages/config` — Zod schema, fail-closed money rules, 10 tests; `npm test` green) |
| P0-10 | Threat model, API/provider version decision log | TESTED (`THREAT_MODEL.md` v1 — 18 threats mapped to RK01–RK25, version log; living doc) |

## P1 — Commerce foundations and security
P1-01 org/store/brand/merchant/domain schema · P1-02 product/variant/supplier mapping schema · P1-03 cart/checkout/price quote schema · P1-04 order/payment/supplier/refund state axes + events · P1-05 audit/inbox/outbox/event journal · P1-06 balanced money ledger + FX · P1-07 owner roles + customer session boundaries · P1-08 deterministic policy engine · P1-09 budget reservation + kill switches · P1-10 provider vault refs + error mapping · P1-11 first-party API/OpenAPI/Zod SDK · P1-12 observability/trace IDs — P1-01 TESTED (2026-11-07: 6 tables + RLS FORCED + Zod, 7 tests green on real PG); P1-02 TESTED (2026-11-07: 8 tables — products/variants/options/supplier/offers + RLS FORCED + integer-minor money, 7 tests green on real PG); P1-03 TESTED (2026-11-07: 5 tables — carts/items/quotes/checkouts/lines + immutable quotes + trigger-maintained totals + generated line totals, 8 tests green on real PG); P1-04 TESTED (2026-11-07: 9 tables — orders/lines/intents/events/purchases/fulfillments/tracking/returns/refunds + table-driven state machines + payment/refund money fences, 10 tests green on real PG); P1-05 TESTED (2026-11-07: 3 tables — audit/inbox/outbox + outbox claim + idempotency, 10 tests green on real PG); P1-06 TESTED (2026-11-07: 4 tables — fx_rates/journals/accounts/entries + deferred balance trigger + pinned FX, 10 tests green on real PG); P1-07 TESTED (2026-11-07: 6 tables — customers/addresses/sessions/roles/permissions/assignments + has_permission + resolve_customer_session + customer FKs, 11 tests green on real PG); P1-08 TESTED (2026-11-07: 2 tables — policies/policy_decisions + evaluate_policy + condition language, 13 tests green on real PG); P1-09 TESTED (2026-11-07: 3 tables — budgets/reservations/kill_switches + reserve/consume/release/expire + kill-switch brake in evaluate_policy, 9 tests green on real PG); P1-10 TESTED (2026-11-07: 2 tables — provider_credentials/provider_error_map + vault-ref fence + revoke/expire/map, 9 tests green on real PG); P1-11 TESTED (2026-11-07: owner_sessions table + apps/api — 12 routes, OpenAPI 3.1, Zod SDK, real HTTP + real PG, 9 tests green); P1-12 TESTED (2026-11-07: trace_events + audit trace_id + X-Trace-Id end-to-end + spans, 9 tests green on real PG + real HTTP). **P1 COMPLETE (2026-11-07)** — all 12 items TESTED; next is P2.

## P2 — Custom storefront and owner page builder
P2-01 multi-domain routing · P2-02 theme tokens + page/block schema · P2-03 home/category/search/PDP rendering · P2-04 navigation/filters/search/pagination · P2-05 cart UI/API · P2-06 guest checkout UX · P2-07 customer account/order/tracking/returns UI · P2-08 legal/FAQ/contact/returns/privacy screens · P2-09 owner store registry/wizard/preview · P2-10 CDN/redirects/canonical/sitemaps/schema/CWV/a11y · P2-11 site revision publish/rollback + flags · P2-12 unique store-from-template E2E — P2-01 TESTED (2026-11-07: domains org_id + resolve_store_by_domain + apps/storefront routing stub, 7 tests green on real PG + real HTTP); P2-02 TESTED (2026-11-07: themes/pages/page_blocks + Zod tokens + pages state machine, 9 tests green on real PG); P2-03 TESTED (2026-11-07: home/PDP/search HTML rendering + block renderer + escaping, 5 tests green on real PG + real HTTP); P2-04 TESTED (2026-11-07: nav from published pages + /shop listing + price filters + sort + pagination, 6 tests green on real PG + real HTTP); P2-05 TESTED (2026-11-07: cookie guest cart + add/view/update/remove + checkout initiation, 5 tests green on real PG + real HTTP); P2-06 TESTED (2026-11-07: checkout page + place order + confirmation, 5 tests green on real PG + real HTTP); P2-07 TESTED (2026-11-07: customer account + orders + tracking + returns + addresses, 5 tests green on real PG + real HTTP); rest UNSTARTED.

## P3 — PSP, tax and payment correctness
P3-01 PSP interface + test-mode adapter · P3-02 server-side quote pricing/freight/tax · P3-03 signed webhook verification + inbox dedup · P3-04 checkout session + secure fields/redirect · P3-05 capture verification + order creation/outbox · P3-06 failed/expired/authorized-only/mismatched recovery · P3-07 full/partial refund + chargeback · P3-08 settlement import + reconciliation · P3-09 tax + market rules · P3-10 PSP production eligibility + rotation tests — all UNSTARTED (P3-01+ BLOCKED_EXTERNAL until PSP test account).

## P4 — Universal supplier integration and fulfillment
P4-01–P4-13 CJ example + provider-neutral adapter/registry/intents/sandbox order/balance-pay/status/tracking/purchase workflow/drift holds/cancel-returns/console/SDK — all UNSTARTED. P4-14–P4-36 plugin SDK, registry + URL discovery, OAuth/PKCE/EDI/vault wizard, MCP client, browser-assist/manual fallback, Doba / Printful / Printify / BigBuy / HyperSKU / EPROLO / Zendrop adapters, DSers/AutoDS/AliExpress gating, Syncee/Spocket/Modalyst/Wholesale2B/Inventory Source discovery, EDI/SFTP/feed import, identity/match, landed quote engine, ranking + failover, effect journal, split shipments, Supplier Hub UI, reconciliation alerts, two-provider probes — all UNSTARTED (BLOCKED_EXTERNAL until first supplier account).

## P5 — Analytics foundation and enterprise reports
P5-01–P5-13 event taxonomy, fact ingestion, instrumentation, finance projections, metric registry + FX, dashboards, product/supplier/fulfillment reports, PSP/finance reports, funnel/cohorts, custom reports, agent cost dashboards, data-quality monitors, all 24 report screens — all UNSTARTED.

## P6 — Autonomous AI CEO + agents
P6-01–P6-13 signal interface/scheduler, candidate dedup/trend validation, profit model, store-fit ranking, case/decision ledger, roles/tools/guardrail, planner/delegator, safe listing publish, price/stock watchdog, briefings, forecast-vs-actual learning, safe-run evaluator, 7-day sandbox run — all UNSTARTED.

## P7 — AI Store Factory, coding, creative, growth
P7-01–P7-12 brand/store config, component-safe code changes, Git/CI preview-deploy policy, canary/rollback, creative rights registry, image/video providers, STT/TTS briefings, SEO agent, consent email lifecycle, paid ads adapters, support agent, experiment ROI — all UNSTARTED.

## P8 — Operational hardening, production and scale
P8-01–P8-12 IaC, vault/RBAC/MFA/policy service, perf/a11y/load tests, SAST/SCA/DAST triage, backup/PITR/rollback drills, signed CI/CD + canary, PSP + supplier live verification, authorized live order pilot, returns/refund/delivery verification, one-store production autonomy, +2 stores, 30-day monitoring + handover — all UNSTARTED.
