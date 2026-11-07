# Reuse / Gap Matrix — 96 BotsTeam modules → Commerce V2 (P0-03)

**Date:** 2026-11-07. **Method:** document-level mapping + code-presence inventory.
**Sources:**
- `docs/baseline/Module_Register_96.csv` (96 rows; every row: implementation
  "Not started", verification "Not tested", approval "Frozen scope v1.0").
- `docs/baseline/96_Module_Ready_Made_Reuse_Matrix.csv` (every row: existing
  repo implementation "Unknown — read-only repo audit first"; execution status
  "Specified; not implemented or tested").
- Reference repo tree at main `a83f03773ea5` (447 blobs, counted 2026-11-07).
- Checkpoint `checkpoints/engineering.json` (2026-10-18):
  `PHASE_A_CODING_IN_PROGRESS`, `full_modules_completed_verified: []`,
  `full_product_complete: false`.

## Headline verdict

| Verdict | Count | Meaning |
|---|---|---|
| **REUSE** | 28 | Concept + selected stack reusable; code exists at fixture level and must be verified file-by-file before import. Nothing is importable as-is. |
| **ADAPT** | 46 | Keep the model, rebuild the surface for first-party commerce (marketplace-oriented → storefront/supplier/owner-console). |
| **EXCLUDED** | 22 | Not applicable to Commerce V2 (SaaS billing, super-admin, desktop/mobile apps, Telegram intake, Amazon-Ads-specific). |
| **Total** | **96** | |

**The 96-module register is a specification baseline for the BotsTeam 2.0
AI-staff product, not a code inventory.** No row claims implementation.
Commerce V2's genuinely new builds — first-party storefront, cart/checkout,
PSP integration, universal supplier hub, AI CEO, enterprise micro-analytics —
do not exist as any of the 96 modules.

## REUSE (28) — pattern + stack; verify code before import

| IDs | What reuses |
|---|---|
| A03, A04, A05 | Authentication (Better Auth), Organizations/tenancy, Team management (roles — single owner, simplify) |
| H01–H12 | Multi-tenant isolation (→ store isolation), Auth & RBAC, Central policy gateway, Secrets infra, Data governance, File & media security, Durable infra (Temporal/outbox), Observability, Data integrity, Disaster recovery, Release engineering, Quality & accessibility |
| C03, C07, C08, C11, C12, C13, C14, C15 | Memory engine, Model routing, Task planning, Events & scheduling, Approval management, Durable execution, Quality evaluation, Outcome learning |
| B08, B09, B10 | Permissions & approvals, Connection lifecycle, Reliability & metering |
| E04, E09 | Approval inbox, Activity & search (ACL-scoped) |

## ADAPT (46) — keep the model, rebuild the surface

| IDs | Commerce V2 shape |
|---|---|
| D01, D02, D03, D04, D05, D06, D08, D09, D14 | Catalog (→ first-party PIM), Listing & SEO (→ storefront SEO), Variations & bulk, Inventory intelligence (→ supplier stock snapshots), Orders/Fulfillment/Returns (→ first-party order state machine), Pricing intelligence (→ landed-cost engine), Settlements & profitability (→ ledger + P&L), Cross-channel (→ multi-store compare), Finance analysis (read-only) |
| D11, D12, D16 | Marketing (→ consent lifecycle + ads adapters), Customer support, Listing automation — **dedup/verification pattern only**, never the Telegram intake path |
| B01, B02, B03, B06, B07, B11 | Integration catalog (→ supplier capability registry), Provider authorization (→ supplier OAuth/API-key consent), Multi-account mgmt (→ multi supplier-account mgmt), Tool registry (→ agent tool registry), Tool execution (→ server-side execution + effect journal), Connector releases (→ supplier adapter versioning) |
| C01, C02, C04, C05, C06, C09, C10, C16 | Chief AI conversation (→ owner console chat, optional), Business understanding, Dynamic staffing, Agent templates, Skills engine, Multi-agent collaboration, Proactive intelligence (→ AI CEO signal engine), Multimodal intelligence (→ creative intake) |
| E01, E02, E03, E05, E06, E07, E08, E10 | Chief AI workspace (→ owner console), Proactive briefs, Work center, Insights & reports, Connections (→ supplier connections UI), AI staff mgmt, Account & settings, Listing workspace (→ supplier intake review UI pattern only) |
| A01, A02, A06, A07, A08, A09 | Marketing website (→ storefront shell stack: Next.js/Tailwind/shadcn), Product education (→ owner guide), Hybrid onboarding (→ one-time owner setup wizard, master plan §35), Business context, First-value activation (→ first verified read-probe pattern), Customer support (→ help-center pattern) |
| G02, G04, G06, G08 | AI providers & models (→ provider registry pattern), AI staff & skills governance, Operations (→ workflow traces/queues), Incidents & recovery |
| I01, I05 | Responsive web (shared shell), Live voice (→ voice briefings) |

## EXCLUDED (22) — not applicable

| IDs | Why |
|---|---|
| F01–F08 (8) | Commercial/billing: product plans, subscription lifecycle, entitlements, add-ons, payment & invoicing, usage accounting, billing integrity, profitability-as-billing. **SaaS is explicitly forbidden for Commerce V2** (master plan §0). PSP settlement/reconciliation is a different thing (P3/P5) and is NOT covered by F01–F08. |
| G01, G03, G05, G07 (4) | Super-admin: multi-tenant customers, MCP server registry admin, subscriptions admin, security-audit admin console. Single-owner product; no multi-tenant admin. (G07's audit/kill-switch *pattern* is covered by H03 REUSE.) |
| B04, B05 (2) | Remote MCP gateway as a customer-facing product; external AI clients. MCP appears in Commerce V2 only as a supplier-side access mode (`official_mcp`), not as our product surface. |
| D07, D10, D13, D15 (4) | Advertising intelligence (Amazon-Ads-specific; commerce ads adapters are separate, P7-10), Sales & CRM, Office & productivity, Industry templates. Out of scope. |
| I02, I03, I04, I06 (4) | Windows app, Android app, Messaging channels, Telegram supplier catalog intake. Owner console is web. **I06 is the legacy path** — the new OS sources via official supplier APIs, not Telegram intake. |

## Code-presence inventory (reference repo main `a83f0377`, 447 blobs)

File counts prove presence, not completion. Thin packages (1–4 files) are
fixture-level only.

| Area | Files | Read |
|---|---|---|
| `packages/identity/` | 12 | Real auth/tenant code: `index.mjs`, `schema.mjs`, MFA, org directory + SQL, postgres fixture tests |
| `packages/data/` | 6 | Tenant/RLS migrations `001_trust.sql`, `002_membership_guards.sql` + postgres tests |
| `services/workers/` | 42 | Durable-workflow code: approval relay, chief-staff planner, delegation dispatch, routine relay, contracts + tests |
| `services/api/` | 15 | API service |
| `services/gateway/` | 17 | Gateway service |
| `apps/web/` | 91 | Web app (largest surface) |
| `packages/ai/` | 29 | AI package |
| `packages/admin/` | 30 | Admin package |
| `packages/integration-control/` | 23 | Integration control |
| `packages/platform/` | 17 | Platform |
| `packages/business/` | 15 | Business packs |
| `packages/connectors/` | 12 | Connectors |
| `packages/billing/` | 11 | Billing (SaaS — excluded from reuse; do not import) |
| `packages/commerce/` | 42 | **Legacy Telegram/listing tooling** (albums, telegram-fetch, publication queue, quarantine) — adapt D16 pattern only, never the intake path |
| `packages/policy/` | 3 | `index.mjs` + `foundation.test.mjs` — thin; policy engine needs real build (P1-08) |
| `packages/contracts/` | 3 | Thin; contracts need real build (P1-11) |
| `packages/control/` | 4 | Thin |
| `packages/observability/` | 4 | Thin |
| `packages/ui/` | 1 | Thin — storefront UI is a fresh build (P2) |
| `apps/admin/` | 1 | Thin |
| `packages/audio-capture/` | 2 | Thin |
| `apps/native/` | 16 | Native app — out of scope for V2 |
| `tests/` | 9 | Repo-level tests |
| `scripts/` | 5 | Repo scripts incl. `check-scope.mjs` |
| `.github/` | 2 | CI workflows |

## Rules for reuse (binding)

1. **No wholesale copy.** Each reused file is copied deliberately, with its
   test, after reading it. A package is never imported as a dependency from
   the old repo.
2. **Fixture ≠ production.** Fixture-level code (in-memory repos, PGlite-only
   tests, `BOTSTEAM_FIXTURE_AI_STAFF`-style flags) must be replaced with
   durable Postgres/Temporal paths before it counts toward any gate.
3. **`packages/commerce` (legacy) is never the commerce core.** New home for
   the commerce OS is decided in P0-04 (see ADR-004).
4. **`packages/billing` is never imported.** SaaS billing is forbidden.
5. Reuse decisions are recorded per file in the P1 work, not assumed from
   this matrix. This matrix is spec-level; code-level verification is P1 work.
