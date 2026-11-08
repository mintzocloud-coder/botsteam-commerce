# AI_AGENT_REGISTRY.md — Autonomous Commerce V2

Source: Blueprint v2 §64. Status: 2026-11-08 (Wave 0066; state
total 672, migrations 66).

NEW doc (written new, not promoted). `AI_BUSINESS_MANAGER.md`
§1 lists the 20 departments with 7 Nov design-time statuses
(MISSING / PARTIAL) that are stale now that Phase 4 v1/v2 is
built, so promoting it as a registry would present outdated
statuses as current. The registry below is the code's:
`ai-manager.mjs` (`DEPARTMENTS`, `createAgent`, `listAgents`,
`transitionAgent`) and the `ai_agents` table (migration 0038).

## Verification basis

- Read `ai-manager.mjs` and migration 0038 on 2026-11-08.
- One central AI orchestration engine; specialist agents + shared
  tools + data services + permission controls inside it. Agents
  are NOT 20 separate services.

## 1. The registry (`ai_agents`)

One row per (org, department) — `createAgent` upserts on
`(org_id, department)` and re-activates on re-create. Columns:
`id`, `org_id`, `department`, `model` (default `"test"` — the
deterministic test adapter; a real model name only when a
provider is connected), `status`, timestamps.

Machine (walked through `state_transitions`):
`NULL → active`, `active → paused`, `paused → active`.
Every transition is audited (`audit_events`, actor `owner` for
transitions, `ai-manager` for policy sets).

## 2. Departments (21)

| # | Department id | Role |
|---|---|---|
| 1 | `ai_ceo` | Strategy, priorities, goals |
| 2 | `market_research` | Trends, demand, competitor intelligence |
| 3 | `product_discovery` | Profitable products |
| 4 | `supplier_manager` | Supplier compare, reliability |
| 5 | `product_launch` | Validated products to store |
| 6 | `pricing_manager` | Dynamic pricing, margin protection |
| 7 | `inventory_manager` | Stock sync, availability, alerts |
| 8 | `store_designer` | Homepage, collections, layouts |
| 9 | `seo_manager` | Visibility, content, metadata |
| 10 | `marketing_manager` | Google, Meta, TikTok, other channels |
| 11 | `creative_studio` | Images, videos, ad copy, landing pages |
| 12 | `cro_manager` | Conversion, A/B testing |
| 13 | `bundle_manager` | Bundles, upsells, cross-sells |
| 14 | `order_manager` | Fulfillment, tracking, exceptions |
| 15 | `customer_service` | Support, returns, satisfaction |
| 16 | `finance_manager` | Profit, costs, cash flow, reconciliation |
| 17 | `retention_manager` | Repeat purchases, loyalty, CRM |
| 18 | `compliance_manager` | Policies, restrictions, privacy |
| 19 | `analytics_manager` | Micro-level performance, forecasts |
| 20 | `operations_manager` | Execution, monitoring, recovery |
| 21 | `b2b_manager` | B2B/wholesale (added with the Commerce Models program) |

Unknown departments are refused (`unknown_department`) — an
agent is never created for a department that does not exist.

## 3. How agents talk (orchestration, migration 0041)

The CEO and the department agents work through one shared event
bus (`ai_events`, append-only): a department publishes an event,
the CEO routes it, the receiving department acts. See
`EVENT_SCHEMA.md`. Workflows (`ai_workflows`) run only the
actions they are allowed: alerts, opportunities and memories —
a money action is refused at creation, not at runtime.
`ai_integrations` is the Integration Registry: every connection
with its real status — `connected` only when a live check passed,
`needs_credential` when the owner must supply a key, never
`connected` on a guess.

## 4. What an agent may do

Governed by `AI_AUTHORITY_POLICY.md`: authority modes
(`observe_only` / `supervised_autonomy` / `bounded_autonomy`),
the six step kinds, money steps needing approval in supervised
mode, and the margin floor. A plan's steps are durable
(`ai_executions`) with an idempotency key per plan + step —
re-running a plan never double-executes a step. Every executed
step records a decision with its evidence (`ai_decisions`).

## 5. Honest limits

- `model` defaults to `"test"`: agents run on the deterministic
  test adapter until a real model provider connects. The Azure
  OpenAI key was rejected 401 on reconnect (reconnect requested)
  — no live model calls are claimed.
- Agent status (`active`/`paused`) is the registry state, not a
  proof the agent did useful work: usefulness is graded by the
  Self-Evaluation Engine — see `AI_EVALUATION_REPORT.md`.
- The 23 `/ai/*` pages and the `/admin/ai` command center are the
  human surface for this registry; see `PAGE_TEMPLATE_CATALOG.md`.
