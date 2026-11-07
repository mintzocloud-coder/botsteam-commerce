# docs/commerce — Commerce V2 working docs

Source of truth for execution state. Every claim here must be provable from
code, CI logs, or authorized provider responses in `TEST_EVIDENCE.md`.

| File | Purpose |
|---|---|
| `MASTER_PLAN_V2.md` | The acceptance contract (38 sections, P0–P8, G0–G12). Do not edit the spec here — amendments go in `IMPLEMENTATION_STATUS.md` as dated notes. |
| `IMPLEMENTATION_STATUS.md` | What is built / blocked / unstarted, with evidence. |
| `DECISIONS.md` | Architecture Decision Records. |
| `RISK_REGISTER.md` | Risk IDs RK01–RK25, owner, mitigation, evidence. |
| `PROVIDER_GATES.md` | External account / credential / legal gates and exact owner actions. |
| `TEST_EVIDENCE.md` | Test commands, counts, logs, provider proofs. |
| `BACKLOG.md` | P0–P8 work items with states. |
| `REUSE_MATRIX.md` | P0-03: 96-module gap/reuse mapping (REUSE 28 / ADAPT 46 / EXCLUDED 22) + code-presence inventory. |
| `CONTRIBUTING.md` | P0-06: branch/PR conventions, CI, ownership, definition of done. |
| `DEPENDENCY_GRAPH.md` | P0-04: workspace layout + allowed dependency directions (ADR-006). |
| `THREAT_MODEL.md` | P0-10: trust boundaries, 18 threats (T01–T18) mapped to RK01–RK25, version log. |
| `DEV_SETUP.md` | P0-07: local Postgres + CI service, Temporal deferral decision. |
| `suppliers/` (later) | `PROVIDER_REGISTRY.md`, `CONNECTION_MATRIX.csv`, `CAPABILITY_TESTS.md`, `ACCOUNT_DEPENDENCIES.md` per supplier. |

Prior product spec lives in `docs/private-commerce/` (copied from the
BotsTeam repo's draft PR #3 branch for reference; the BotsTeam repo remains
a separate project).
