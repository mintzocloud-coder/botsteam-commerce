# Multi-Store Website Creation, Launch and Portfolio Management Engine — Design (2026-11-08)

Harshal's directive (8 Nov 2026): extend the AI E-commerce Business
Manager with a fully autonomous engine that creates, configures, tests,
deploys, monitors and optimizes **multiple independent e-commerce
websites** from a centralized dashboard. This doc maps every required
capability to what already exists (reuse) vs what is built new, so no
working module is rebuilt and nothing is duplicated.

Sequencing: audit (running) → Enterprise P0 (Twin, Self-Evaluation,
QA & Recovery, Financial Truth Engine — the Multi-Store Engine builds
on all four) → Multi-Store Engine → Enterprise P1/P2 → Agentic
Commerce → Autonomous Business Acceptance Test.

## 1. Store lifecycle (the engine's spine)

One state machine per store, walked by `walkMachine` (the same helper
the order/payment/launch machines use):

```
draft → configured → tested → staged → live → (paused | archived)
```

- **draft**: created from a niche + brand kit; nothing public.
- **configured**: theme, pages, products + supplier mapping, payments,
  localization, SEO, policies all present (each tracked as a checklist
  item with evidence, not a checkbox ticked by hand).
- **tested**: the per-store automated QA suite passes (see §5).
- **staged**: deployed to the staging host for owner review.
- **live**: published to production. **Going live is an irreversible-ish
  action: it needs the owner's explicit yes** (same rule as launch-flow
  step 7 — never autonomous).
- **paused / archived**: traffic stops / store retired; archive is
  irreversible and needs owner approval + a reason.

Every transition writes an audit event. A store that fails QA cannot
advance — the machine refuses, it does not warn-and-continue.

## 2. Capability map — reuse vs build

| Required capability | Status | Where it lives / what is built |
|---|---|---|
| Centralized portfolio dashboard | BUILD | `/admin/stores` portfolio: every store, health, revenue, alerts, AI recommendations across stores; paginated, no count cap |
| AI niche discovery | BUILD | Niche scoring from competitor data (Phase 6 F) + demand signals (P1 Demand Engine) + category insights; a niche is a scored proposal with evidence, owner picks |
| Brand generation | BUILD | AI brand kit: name candidates, story (A+ prose rules — no invented claims), palette (theme tokens), voice; owner approves before it is applied |
| Reusable theme system | REUSE + EXTEND | Theme builder exists (tokens, `resolveTokens`, validation). NEW: theme library — a theme saved once, applied to many stores; per-store overrides |
| Page builder | BUILD | Sections-based pages (hero, collection grid, product feature, story, FAQ) stored as JSON, rendered server-side with theme tokens; reuses blog post infra patterns, not its tables |
| Product + supplier mapping | REUSE | Supplier capabilities + offers + primary offer already exist; the engine wires them per store during configuration |
| Domain / SSL management | BUILD | Per-store custom domain records + verification status + managed-cert status. DNS itself is the owner's action; the engine tracks status honestly and never claims a domain is live until the mapping + cert verify |
| Payment integrations | REUSE + EXTEND | PSP test adapter exists. NEW: per-store PSP configuration (which provider, test/live mode, keys as vault refs only). Live keys remain Harshal's |
| Country localization | REUSE | `store_locales` + translations (en + 22 languages) already exist per store |
| SEO | REUSE + EXTEND | Storefront SEO metadata exists. NEW: per-store SEO checklist (titles, descriptions, sitemap, structured data) verified by QA |
| Policy generation | BUILD | Policies (privacy, returns, shipping, terms) generated from templates + the store's real facts (country, returns window, shipping rules); AI drafts prose, owner approves before publish; no invented legal claims, no fake registration numbers |
| Automated QA | REUSE + EXTEND | Enterprise module 3 (Autonomous QA & Recovery) provides probes/incidents/recovery. NEW: per-store QA suite — checkout probe, page renders, link checks, SEO checks, policy presence, payment config check |
| Staging | REUSE | Staging environment + preview (`/preview/:storeId`) already exist; the engine stages a store revision there |
| Production deployment | REUSE + EXTEND | Platform canary pipeline exists. NEW: per-store publish — a revision goes live; rollback returns to the previous revision (`site_revisions` already versions content) |
| Rollback | REUSE + EXTEND | `site_revisions` + canary rollback exist. NEW: per-store one-click rollback to the last good revision, audited |
| Store-specific finances | REUSE + EXTEND | Finance report + True Profit exist per org. NEW: per-store breakdown (revenue, margin, ad spend, payouts, runway) fed by the Financial Truth Engine |
| Customer isolation | REUSE + EXTEND | RLS per org exists; customers/sessions are per store. NEW: store-scoped isolation enforced in every query path + an isolation test that proves one store cannot read another's customers/orders |
| Marketing budgets | REUSE + EXTEND | Daily ad budget + margin floor exist per policy (org). NEW: per-store budget allocation, enforced at plan creation like the org cap |
| Cross-store AI decision intelligence | REUSE + EXTEND | Radar, opportunities, decisions, brief exist per org. NEW: portfolio-level intelligence — which store deserves the next product/budget, ranked by measured contribution; this is Enterprise module 10 (Cross-Store Optimization) folded into the engine |

## 3. Horizontal scaling — no arbitrary store-count limit

- No `LIMIT` capping the number of stores anywhere in application code;
  every store list is paginated (cursor/offset with a page size, never
  "first N stores").
- No per-store tables; stores are rows, and all tenant tables are
  store-scoped by foreign key + RLS. Adding store N+1 is one row, not a
  migration.
- The audit verifies this: a test creates many stores and proves the
  portfolio lists all of them and each store's data stays isolated.
- Scaling the platform itself (Cloud Run instances, Cloud SQL) is
  infrastructure, not an application limit — the engine never invents a
  cap to work around it.

## 4. Authorization — what always needs the owner

Borrowed from the standing rules, applied per store:

- **Purchases, paid campaigns, financial commitments**: owner approval
  + active policy + margin floor + budget cap. No exceptions for
  "small" amounts — a small unauthorized spend is still unauthorized.
- **Irreversible actions**: going live, publishing a policy, changing a
  domain, archiving/deleting a store, connecting a live payment
  provider. Each needs an explicit owner yes + a recorded reason.
- **Autonomous within bounds**: configuration, QA, staging, draft
  content, recommendations — these run freely inside the authority
  mode, and every step is audited so the owner can see exactly what
  the engine did alone.

## 5. Per-store QA suite (extends Enterprise module 3)

Run before `tested`, and again before every publish:

1. Storefront renders (home, product, cart, checkout) — 200, no errors.
2. Checkout probe with the test PSP — session creates, quote verifies.
3. Product pages carry price, stock state, and a verified supplier
   offer (no product without a cost).
4. SEO: titles/descriptions present, sitemap reachable, structured
   data valid.
5. Policies published (privacy, returns, shipping, terms) — presence
   + the store's real facts, not template placeholders.
6. Payment config: a provider configured for the store's country and
   mode (test/live) with keys present as vault refs, never plaintext.
7. Localization: the store's locales render (no missing-locale 500s).
8. Isolation: a probe customer of store A cannot see store B's data.

A single failed check blocks the transition and opens an incident with
the evidence. The suite is a real functional test, not a checklist.

## 6. Portfolio intelligence (cross-store)

- Portfolio dashboard ranks stores by measured contribution, cash and
  health — the same deterministic numbers as the finance reports.
- The AI proposes the next move per store (launch, pause, reallocate
  budget, add products) as opportunities with evidence; execution
  follows the existing approval rules.
- Cross-store allocation (Enterprise module 10) moves budget/products
  to the best-performing store/country only as an approved plan.

## 7. Delivery order (inside the Enterprise program)

1. P0 first (Twin, Self-Evaluation, QA & Recovery, Truth Engine).
2. Multi-Store Engine core: lifecycle machine + portfolio dashboard +
   niche discovery + brand generation + page builder.
3. Domain/SSL + per-store payments + SEO checklist + policy
   generation + per-store QA + staging/publish/rollback.
4. Per-store finances + customer isolation proofs + per-store
   marketing budgets + portfolio intelligence.
5. Then Enterprise P1/P2, Agentic Commerce, and the Acceptance Test
   (§5 of the Enterprise doc), which gains a ninth requirement: a
   full store created, configured, QA-passed, staged, launched and
   rolled back on staging with the whole trail audited.

Every module: migration + core module + admin pages + tests + docs,
pushed with blob-verify + CI poll + canary deploy. No spend, no live
purchases, no real supplier orders, no live payment keys without
Harshal's explicit approved limits.
