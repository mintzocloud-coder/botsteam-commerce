# INCIDENT_RUNBOOK.md — Autonomous Commerce V2

Source: Blueprint v2 §64. Status: 2026-11-08 (Wave 0066; state
total 672, migrations 66).

Promoted as a composite from the existing incident material —
there was no single incident runbook file. Sources:
`THREAT_MODEL.md` (threats T01–T18 + abuse cases),
`DEPLOYMENT_RUNBOOK.md` (rollback + canary), `ai-qa.mjs`
(probes, incidents, recoveries), and migration 0066
(SLO breaches, alert routes, DR drills, DLQ). Nothing here
invents a procedure the code does not have; anything not yet
rehearsed or not yet connected is labelled as such.

## Verification basis

- Read `THREAT_MODEL.md`, `DEPLOYMENT_RUNBOOK.md`,
  `packages/commerce-core/src/ai-qa.mjs` (`PROBES`,
  `PROBE_SEVERITY`, `INCIDENT_STATUSES`, `RECOVERY_ACTIONS`,
  `openIncident`, `runProbe`, `attemptRecovery`), and migration
  0066 (header + `reliability_*` tables) on 2026-11-08.

## 1. Detection

| Detector | What it watches |
|---|---|
| QA probes (`ai_probes`, `runAllProbes`) | `checkout_flow` (critical), `psp_connectivity` (high), `supplier_sync` (medium), `webhook_inbox` (high), `settlement_import` (medium), `ai_jobs` (low), `stuck_payments` (high) |
| SLO evaluation (0066) | `reliability_slos` per surface (storefront \| api \| checkout \| webhooks); a breach opens one deduped row in `reliability_slo_breaches` (open → acknowledged → resolved); unmeasurable periods record `actual_bps: NULL` with a reason — never zero, never guessed |
| Health scoreboard (0065) | Composite 0–100 + KPI thresholds/breaches + alerts (`bi_health_scores`, `bi_kpi_breaches`) |
| Ops alerting (0066) | `reliability_alert_routes`: severity (info \| warning \| critical) → channel (email \| in_app \| webhook), owner-set; delivery goes through `queueNotification` — rows stay QUEUED when no provider is connected |
| Data-quality monitors (P5) | Late facts, partial margins, open variances, orphaned events, stale types — one deduped `ai_alert` per breach |

A failing probe opens an incident automatically (`openIncident`
with probe, severity, title, diagnosis naming which layer
failed). One open incident per probe — a second failing run of
the same probe finds the open one, never duplicates it.

## 2. Incident machine (`ai_incidents`, migration 0046)

Statuses: `open` → `investigating` → `recovering` → `resolved`;
`open` → `resolved` / `ignored`; `investigating` → `resolved` /
`ignored`; `recovering` → `failed` / `investigating`. All
transitions are walked through `state_transitions` — an illegal
jump is refused, never silently applied.

## 3. Response — by threat (from THREAT_MODEL.md)

| Threat | First action |
|---|---|
| T01 spoofed PSP webhook marks order paid | Do NOT move the order. Verify HMAC/signature + server-side PSP state + idempotency key; the webhook inbox records it, it is not applied |
| T02 duplicate supplier purchase (retry/double-click) | Idempotency keys + intent ledger; exactly-once purchase — check the ledger before re-issuing |
| T03 price tampering from the client | Server-owned prices win; the quote is signed server-side; reject the client price |
| T04 cross-store data leak | Store-scoped queries + RLS; the read must fail closed (404) |
| T05 supplier credential theft | Vault refs only; rotate; check logs/prompts for leakage |
| T07 refund fraud via agent | Refund auto-cap; above-cap refunds need human review; check `ai_approvals` |
| T08 unbounded ad spend by agent | Ads OFF by default (`dailyAdBudgetMinor: 0` blocks `launch_ad`); check the policy cap and the watchdog |
| T10 stale supplier stock/price → oversell | Fresh quote recheck before purchase; price-drift hold; never pretend shipped |
| T11 webhook/order replay → double fulfilment | Inbox dedup + outbox; replays are duplicates, never re-applied |
| T13 chargeback after fulfilment | Chargeback tracking + reserves; order never moves while a chargeback is open |
| T15 backup loss / corrupt migration | PITR (Cloud SQL, 7 days retained) + DR drill procedure (§5) |
| T18 PII exposure in analytics/exports | Consent enforcement; role-scoped exports; retention policy (0066) |

Recovery actions (`attemptRecovery`): `retry`, `failover`,
`rollback`, `escalate`. A recovery is recorded in
`ai_recoveries` against the incident; a failed recovery moves
the incident to `failed`, never to a silent pass.

## 4. Rollback (deploy incidents)

- A failed new revision never takes traffic: the previous
  revision keeps serving. Verify the new revision is actually
  serving before claiming a deploy.
- Canary: new revision at 0%, tagged `canary` at 10% of traffic,
  smoke-tested directly, then promoted to 100% or rolled back.
  Rollback script: `scripts/rollback-staging.sh` (latest live
  drill: deploy run 42438461262, per the acceptance record).
- Never `--set-secrets` / `--set-env-vars` incrementally on Cloud
  Run (it REPLACES the whole set — use `--update-*`).

## 5. Disaster recovery drill (0066)

`reliability_drills`: scheduled → running → passed / failed.
The drill rebuilds the schema from the migration files into a
temporary database, runs the migration-count + state-total
checks + a smoke query set, then drops it. `duration_ms` is the
measured rebuild time (the RTO evidence); `rpo_minutes` is the
configured backup window (PITR 7 days retained — stated, not
measured). A drill that cannot obtain an owner connection fails
closed with `failure_reason: 'drill_owner_connection_missing'` —
never a silent pass. **No drill has been run yet on staging** —
the procedure and tables exist; the first drill result is
unmeasured until one runs.

## 6. Comms

- Incident comms plan: the owner is the escalation point; alert
  routes (0066) decide the channel per severity. Email delivery
  needs a connected provider — until then alerts are in-app /
  queued, never claimed as sent.
- Post-incident: a retrospective goes in `KNOWN_GAPS.md` /
  `TEST_EVIDENCE.md` as a dated amendment. A gap is closed only
  by a verified test + a commit, never by editing a doc.

## 7. Honest limits

- No production traffic exists yet, so no production incident
  has ever been handled; this runbook is the staging procedure.
- No live PSP, supplier, or ad-platform incident can be
  rehearsed until those accounts connect (`BLOCKED_INTEGRATIONS.md`).
- The 0066 DR drill, SLO evaluation, and alert routing are new
  in this wave; their first live runs are unmeasured.
