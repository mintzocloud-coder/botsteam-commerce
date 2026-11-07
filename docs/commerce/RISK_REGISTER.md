# Risk Register

Condensed from master plan §29 (RK01–RK25). Each risk needs owner, probability/impact, detection signal, playbook link, review date and acceptance test before G9.

| ID | Risk | Safe response |
|---|---|---|
| RK01 | Customer charged, supplier unavailable | Hold, notify, refund path; never pretend shipped |
| RK02 | Supplier charged twice | Intent ledger, provider key, reconciliation; freeze retries |
| RK03 | Wrong payment amount/currency | Signed quote vs PSP authoritative status; hold + alert |
| RK04 | Bad product claims / trademark | Source/provenance + compliance gating; block listing |
| RK05 | Cash-negative pricing | Contribution floor with current costs; pause/reprice |
| RK06 | Uncontrolled ads | Transactional caps, watchdog, off by default |
| RK07 | Supplier wallet runs out | Forecast committed spend + reserve; stop buying |
| RK08 | AI modifies critical code | Protected paths + CI policy; reject patch, raise review |
| RK09 | Unauthorized customer data access | RLS + auth/role checks; deny, log, alert |
| RK10 | Misleading shipping ETA | Freight quote freshness + SLA monitoring; correct prominently |
| RK11 | AI media false product demo | Factual/rights QC; reject asset or revise claims |
| RK12 | Provider webhook outage | Ingest health, poll reconciliation |
| RK13 | PSP reversal after fulfillment | Fraud signals, chargeback tracking, reserves |
| RK14 | Currency fluctuation | FX freshness + margin sensitivity; reprice/hold markets |
| RK15 | API policy/permission revoked | Provider health checks, permission map; disable capability |
| RK16 | Excessive data/media model costs | Per-job caps, provider budget ledger; throttle/cancel |
| RK17 | AI hallucinates trending data | Source required + confidence gate; hold candidate |
| RK18 | Store in legally unsupported region | Merchant market allowlist; reject go-live |
| RK19 | Unauthorized self-improving agent feedback | Tool permission separation / safe evals; contain worker |
| RK20 | Disaster / corrupt migration | PITR, migration review, restore drills |
| RK21 | Reporting double counts orders | Event uniqueness, source lineage, ledger; mark degraded |
| RK22 | Low-quality ad attribution | Separate observed/attributed data; no overconfident scaling |
| RK23 | Shipping/return disputes | Valid support address + supplier T&Cs; escalate |
| RK24 | Prompt-driven fraudulent refund | Independent role/cap + payment checks; reject + alert |
| RK25 | Store cross-contamination via cache | Store-scoped cache keys + E2E checks; invalidate/disable |

Status 2026-11-07: register created; no mitigation implemented yet (P0).
