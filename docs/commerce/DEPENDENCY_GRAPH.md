# Dependency Graph — Commerce V2 (P0-04)

ADR-006 defines the layout. This file is the enforceable contract; a
`scripts/check-deps.mjs` lint (P1) will fail CI on any violation.

## Workspaces

```mermaid
flowchart TB
  subgraph apps
    SF[apps/storefront\nNext.js, P2]
    OW[apps/owner\nowner console, P6/P7]
  end
  subgraph services
    API[services/api\nHTTP commerce API]
    WK[services/workers\nTemporal workflows]
  end
  subgraph packages
    SH[packages/supplier-hub\nadapter SDK + registry, P4]
    CEO[packages/ai-ceo\norchestration + ledger, P6]
    AN[packages/analytics\nevent taxonomy + metrics, P5]
    CC[packages/commerce-core\npure domain, P1]
    CF[packages/config\ntyped env config, P0-09]
  end
  SF -->|HTTP only| API
  OW -->|HTTP only| API
  API --> CC
  API --> CF
  API --> SH
  API --> AN
  WK --> CC
  WK --> CF
  WK --> SH
  WK --> CEO
  SH --> CC
  SH --> CF
  CEO --> CC
  CEO --> CF
  AN --> CC
  AN --> CF
```

## Allowed directions

| From | May depend on | Must never depend on |
|---|---|---|
| `packages/commerce-core` | zod only | any internal package, any I/O (DB, HTTP, fs) |
| `packages/config` | zod only | any internal package |
| `packages/supplier-hub` | commerce-core, config | services, apps, billing |
| `packages/ai-ceo` | commerce-core, config | services, apps, supplier credentials directly |
| `packages/analytics` | commerce-core, config | services, apps |
| `services/api` | packages/* | apps, other services' internals |
| `services/workers` | packages/* | apps, HTTP handlers |
| `apps/storefront`, `apps/owner` | HTTP contracts to `services/api` | DB, packages' internals, service code |

## Rules

1. **No cycles.** Ever.
2. **No direct DB access from apps.** All data flows through `services/api`.
3. **No legacy imports.** Nothing in this repo imports from
   `mintzocloud-coder/botsteam`. Reuse is deliberate copy + test (see
   `REUSE_MATRIX.md`).
4. **No SaaS billing code.** There is no billing package in this repo; PSP
   settlement lives in `commerce-core` ledger math + `services/api`.
5. **Secrets are references.** Config holds vault reference names, never
   values. No package reads `process.env` except `packages/config`.
6. **Money paths are explicit.** Any module that can move money must be
   listed in `PROVIDER_GATES.md` and gated by `packages/config` caps.

## Status (2026-11-07)
- `packages/config` exists (P0-09). `packages/db` exists (P0-07/08).
  `packages/commerce-core` exists (P1-01). All other workspaces are planned, not
  created. Creating an empty workspace directory with no code is not a
  deliverable — each package is created when its P1+ work item starts.
