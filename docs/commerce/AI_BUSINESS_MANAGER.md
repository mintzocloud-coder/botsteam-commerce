# AI E-commerce Business Manager — top-level product module

Added 2026-11-07 on Harshal's direction: "ye sab hamare plan me hai
nahi to add karo". This is the input for the Master Spec's next
revision, where the AI Business Manager becomes a **separate top-level
product module and complete backend system — not a dashboard feature**.

Benchmark: Shopify Sidekick (understands store data, completes tasks,
proactive suggestions) + Shopify Flow (triggers, conditions, actions).
Our bar is higher: **defined authority + cross-platform business
management** — the manager operates over the storefront, suppliers,
marketplace channels, marketing, customer operations and finance as
an independent business operating system, not as a chatbot on the
website.

## What was already in the plan (honest map)

The Master Plan already had the core: **P6 Autonomous AI CEO**
(master plan §10, "Owner-level proactive AI CEO — zero daily
prompts"), FEATURE_MATRIX §22 (agents, autonomous loop, control
center, autonomy policy), and Phase 4 = P6. Governance primitives
(policy engine + budgets + kill switch) are DONE in P1-08/09.

What this document adds that was NOT in the plan:

- The **20-department structure** (the plan named 10 agents, not 20
  departments with responsibilities).
- The **12 advanced systems** as named systems (several existed only
  as fragments — see the map below).
- The **23 `/ai/*` pages** as a route map (the plan had only
  `/owner/home`).
- **Authority modes** (Observe Only / Supervised / Bounded) with a
  launch-and-graduate path (the plan had the policy values
  auto / within limits / approval / never, but no mode ladder).
- The **9-step autonomous product launch flow** as a named end-to-end
  flow with per-step structured I/O and audit.
- **AI performance metrics** — measuring what the AI itself added,
  not just what the business did.
- The **P0–P5 priority ladder** for the manager itself.
- The structural decision: top-level module, not a feature.

## 1. The 20 departments

One central AI orchestration engine; specialist agents + shared
tools + data services + permission controls inside it. Departments
are not 20 separate services.

| # | Department | Status | Built on / still needed |
|---|---|---|---|
| 1 | AI CEO — strategy, priorities, goals | MISSING | P6 §10 (Phase 4) |
| 2 | Market Research — trends, demand, competitor intelligence | PARTIAL | Phase 6 F (competitor research, manual + test adapter); trends/seasonal demand = new |
| 3 | Product Discovery — profitable products | MISSING | Opportunity Radar (system 2) |
| 4 | Supplier Manager — compare, reliability | PARTIAL | P1-02 supplier tables DONE; live adapters = Phase 3 |
| 5 | Product Launch — validated products to store | MISSING | 9-step flow (§5); listing build exists in storefront |
| 6 | Pricing Manager — dynamic pricing, margin protection | PARTIAL | P3-02 pricing engine + P4 promotions DONE; catalog margin engine = P4, missing |
| 7 | Inventory Manager — stock sync, availability, alerts | PARTIAL | Stock fields exist (P1-02); sync + alerts = new |
| 8 | Store Designer — homepage, collections, layouts | PARTIAL | Theme builder DONE; AI layout suggestions = new |
| 9 | SEO Manager — visibility, content, metadata | PARTIAL | Phase 2 SEO slice; AI SEO work = new |
| 10 | Marketing Manager — Google, Meta, TikTok, other channels | PARTIAL | Phase 6 I (ad optimisation, computed) DONE; live sync BLOCKED_EXTERNAL |
| 11 | Creative Studio — images, videos, ad copy, landing pages | PARTIAL | Phase 6 D (A+) DONE, H (voice) DONE, G (image/logo/video) DROPPED per Harshal |
| 12 | CRO Manager — conversion, A/B testing | MISSING | Experimentation Lab (system 7) |
| 13 | Bundle Manager — bundles, upsells, cross-sells | PARTIAL | P4 bundle_price DONE; bundle builder UI carried |
| 14 | Order Manager — fulfillment, tracking, exceptions | PARTIAL | Orders/fulfillment tables DONE; exception monitoring = new |
| 15 | Customer Service — support, returns, satisfaction | PARTIAL | Customers + return_requests exist; support flows = new |
| 16 | Finance Manager — profit, costs, cash flow, reconciliation | PARTIAL | P1-06 ledger + Phase 6 B invoices DONE; True Profit Calculator (system 3) |
| 17 | Retention Manager — repeat purchases, loyalty, CRM | MISSING | New |
| 18 | Compliance Manager — policies, restrictions, privacy | PARTIAL | Policies slice exists; restriction/privacy checks = new |
| 19 | Analytics Manager — micro-level performance, forecasts | MISSING | P5 analytics (Phase 3) |
| 20 | Operations Manager — execution, monitoring, recovery | PARTIAL | Outbox/inbox relay DONE; workflow engine (system 5) = new |

## 2. The 12 advanced systems

| # | System | Status | Note |
|---|---|---|---|
| 1 | Business Memory System | MISSING | Store-wise isolated memory (sales history, decisions, supplier performance, failed experiments, successful products, goals); every decision traceable. `audit_events` is the log layer; the memory store itself is new. |
| 2 | Opportunity Radar | MISSING | Trends, seasonal demand, competitor offers, customer searches, supplier catalogs. Scores every opportunity on demand, profitability, delivery reliability, saturation, risk. Builds on Phase 6 F. |
| 3 | True Profit Calculator | PARTIAL | Supplier price + shipping + duties + payment fees + advertising + discounts + returns reserve + operating costs. Ledger (P1-06) + pricing (P3-02) + contribution inputs exist; product/order/campaign/store/country-level views are new. **Deterministic service — the model never invents a financial figure.** |
| 4 | AI Decision Engine | MISSING | Not prediction only: compare options, calculate expected outcomes, assess risk, select an action, record the reason with evidence (master plan R17 decision cases). |
| 5 | Autonomous Workflow Engine | PARTIAL | Scheduled jobs, event triggers, conditions, loops, queue, retries, dependencies, approvals, rollback, failure recovery, observable execution history. Outbox/inbox relay exists; durable workflow state machine + approvals + rollback are new (Temporal P0-07 half). |
| 6 | AI Authority & Budget Control | PARTIAL | Owner-set minimum margin, max daily ad budget, pricing limits, approved suppliers, allowed regions, which actions run automatically. Primitives DONE (P1-08/09); enforcement is Phase 4. High-risk actions always go to review. |
| 7 | Experimentation Lab | MISSING | Controlled tests on headlines, banners, descriptions, pricing, bundles, landing pages; winners deployed on real traffic; statistical uncertainty displayed, never hidden. |
| 8 | Cash Flow & Working Capital Manager | PARTIAL | Expected settlements, supplier obligations, ad spend, reserves, refunds, payment delays. Ledger exists; settlement import is P3-08; the cash view is new. |
| 9 | Risk & Fraud Intelligence | MISSING | Suspicious orders, chargebacks, supplier defects, counterfeit/IP risk, complaints, account restrictions, unusual spending. |
| 10 | Voice & Conversational AI | PARTIAL | Hindi, English, Hinglish, Gujarati — voice briefings, reports, natural-language analytics, commands, permission-aware actions. Voice assets + voice search DONE (Phase 6 H); business conversation/commands are new, built on H. |
| 11 | Proactive Reporting & Escalation | MISSING | Real-time critical alerts, morning briefs, weekly strategy reviews, monthly P&L, target tracking, missed-goal investigations — email, dashboard, push, permitted messaging. Event-driven monitoring: order fail, supplier stock change, ROAS drop, refund spike trigger the relevant workflow at once. |
| 12 | Integration Capability Registry | PARTIAL | Per supplier / ad platform / payment gateway / marketplace: read/write permissions, API availability, rate limits, data freshness, errors, connector health. PSP conformance + adapter enum exist; the health view + "unsupported actions are never silently pretended" rule are new. |

## 3. Authority modes (launch decision)

| Mode | Meaning |
|---|---|
| Observe Only | Analysis, research, reports, proposals. No change to any business setting. |
| **Supervised Autonomy (LAUNCH)** | Low-risk approved actions run automatically. High-cost, irreversible or policy-sensitive actions go to the owner first. |
| Bounded Autonomy | AI executes authorized workflows inside predefined spending, pricing, supplier and operational limits; exceptions go to approval. |

Launch on Supervised Autonomy; graduate tested workflows to
Bounded Autonomy. Never full unlimited access — risk-based
authority gives both owner-style independence and business safety.
This maps to the master plan's autonomy policy (auto / within
limits / approval / never); the modes are the ladder, the policy
values are the per-action setting.

Money rule (extends the standing rule): no spend, no budget raise,
no price change, no launch outside the approved limits — and
high-risk actions need Harshal's explicit yes. Kill switch always
available.

## 4. Pages (`/ai/*`)

| Route | Purpose |
|---|---|
| `/ai/command-center` | Central AI business dashboard — AI activities, completed actions, pending approvals, alerts, profit changes, opportunities, performance reports in one place |
| `/ai/strategy` | Goals, plans, priorities |
| `/ai/opportunities` | Product and market opportunities (Radar output) |
| `/ai/product-lab` | Product research and validation |
| `/ai/launches` | Product launch pipeline (9-step flow state) |
| `/ai/suppliers` | Supplier optimization |
| `/ai/pricing` | Price and margin intelligence |
| `/ai/marketing` | Campaign optimization |
| `/ai/store-optimizer` | Design and CRO suggestions |
| `/ai/seo` | Content, indexing, SEO health |
| `/ai/finance` | Profit and cash flow |
| `/ai/customers` | Customer intelligence |
| `/ai/workflows` | Automation builder (triggers, conditions, actions) |
| `/ai/experiments` | A/B tests and outcomes |
| `/ai/decisions` | AI decisions and explanations (evidence-linked) |
| `/ai/activity` | Execution timeline and logs |
| `/ai/approvals` | Pending high-risk actions |
| `/ai/memory` | Persistent business knowledge |
| `/ai/reports` | Daily, weekly, monthly reports |
| `/ai/voice` | Voice assistant |
| `/ai/connectors` | External integrations (registry health) |
| `/ai/settings` | Authority, budgets, risk limits |
| `/ai/health` | API, workflow and system health |

All owner-gated (same `owner_token` admin gate as `/admin`); no
`/ai/*` page is public. Buyer-facing surfaces never show
competitor data, supplier costs, or AI reasoning.

## 5. Autonomous product launch — the 9-step flow

1. **Research** — market demand, product price, competition validated.
2. **Supplier** — cost, shipping, reliability compared across
   multiple authorized sources.
3. **Profit** — estimated contribution margin and break-even
   advertising cost calculated (True Profit Calculator, deterministic).
4. **Risk** — product safety, trademarks, selling restrictions,
   delivery promises validated (Compliance + Risk systems).
5. **Store** — title, images, description, FAQs, SEO, variants,
   product page prepared (draft-first, owner approves).
6. **Marketing** — campaign creatives and a low-budget test plan
   created (within the approved ad budget).
7. **Launch** — publish inside the approved policy; otherwise raise
   an approval request.
8. **Monitor** — sales, conversion, refunds, delivery performance
   and realized profit compared against the forecast.
9. **Optimize** — scale, improve, pause or discontinue, decided on
   evidence.

Every step has structured input/output and an audit log. If an
API's support is unavailable, the workflow routes to manual
approval or an alternative supported connector — it never pretends
the unsupported action happened.

## 6. AI performance — measuring the AI itself

A normal dashboard says what the business did. This system says
what improved **because of the AI**, and what it cost:

- AI-generated opportunities and validated launches
- AI actions executed vs failed
- AI-attributed profit uplift (with a controlled comparison)
- Automation time saved
- Forecast accuracy (forecast vs realized, per decision case)
- Supplier substitution success
- Unnecessary ad spend prevented
- Customer issues resolved
- AI operating costs (models, API calls, infrastructure)
- **Net ROI of AI management**

AI recommendations must be compared against actual results —
otherwise the system looks active without being profitable.

## 7. Non-negotiable technical requirements

- **Entities:** businesses, stores, goals, agents, policies,
  tools, permissions, memories, opportunities, action plans,
  executions, approvals, financial snapshots, experiments,
  events, alerts, audit logs. Existing tables cover stores,
  audit_events, outbox/inbox, ai_jobs, ai_contents, ad_*;
  the rest are new in Phase 4 (see §8).
- **Architecture:** event bus, durable job queue, workflow state
  machine, idempotency keys, connector adapters, retry /
  dead-letter queues, data validation, monitoring, rollback
  support, human override.
- **Finance:** calculations run in deterministic services. The
  model never invents a figure. Source timestamps, data quality,
  estimates vs actuals, and confidence levels are clearly
  distinguished.
- **Integrations:** every external integration's available scopes
  and API limitations are validated. Google Merchant Center
  submitted price and availability must stay consistent with the
  website. Unsupported actions are never silently pretended.
- **Proactive operation:** scheduled checks + event-driven
  monitoring (order fail, supplier stock change, ROAS drop,
  refund spike trigger workflows at once). No daily prompts
  needed — the manager works, then reports (morning brief).
- **Isolation:** memory, decisions and data are store-wise
  isolated; RLS FORCED on tenant tables, as everywhere else.

## 8. Schema sketch (Phase 4)

New tables (all RLS FORCED, org-scoped): `ai_agents`
(department, model, status), `ai_policies` (authority mode,
limits — margin floor, daily ad budget, pricing bounds, approved
suppliers, allowed regions), `ai_memories` (store-scoped, kind,
facts, source), `ai_opportunities` (source, scores — demand,
profitability, reliability, saturation, risk — status),
`ai_action_plans` (opportunity FK, steps JSONB, status),
`ai_executions` (plan FK, step, state machine, attempts,
idempotency key), `ai_approvals` (execution FK, requested action,
risk, decided by/at), `ai_financial_snapshots` (store, period,
computed profit/cash — deterministic), `ai_experiments`
(variant, traffic split, results, uncertainty), `ai_events` /
`ai_alerts` (trigger, severity, routed workflow). `audit_events`
already records every admin/AI action.

## 9. Priorities (the module's own P0–P5)

| Priority | Development | Our sequencing |
|---|---|---|
| P0 | Unified data model, integration registry, financial engine, auth, permissions | Mostly DONE (P0–P1, P1-06/07/08/09); manager entities + registry health view open Phase 4 |
| P1 | AI command center, monitoring, opportunity research, reporting | Phase 4 v1 |
| P2 | Product sourcing, listing automation, pricing, SEO, supplier workflow | Phase 4 v1/v2 (builds on Phase 3 supplier adapters) |
| P3 | Marketing optimizer, experimentation, conversion, retention | Phase 4 v2 |
| P4 | Multi-agent orchestration, proactive autonomous execution | Phase 4 v2 (Bounded Autonomy graduation) |
| P5 | Advanced forecasting, self-improvement, cross-store optimization | After Phase 4, with P5 analytics |

## 10. Sequencing (where it sits)

Phase 3 first (supplier adapters + P5 analytics feed the
manager's data), then **Phase 4 = AI Business Manager v1**
(command center + authority modes + decision engine + workflow
engine + reporting + the 12 systems in the P0–P5 order above).
Phase 5 (P8 hardening) covers the kill switch, rollback drills
and launch verification for the manager too. The manager does
not replace Phase 3/4/5 — it **expands Phase 4 (P6)** into the
top-level module.

Master Spec next revision: add this module as a top-level
product module (separate from the storefront spec), with this
document as its design input.
