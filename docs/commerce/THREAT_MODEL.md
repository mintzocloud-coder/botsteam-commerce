# Threat Model — Commerce V2 (P0-10, v1)

**Date:** 2026-11-07. **Status:** Living document; mitigations are mostly
UNIMPLEMENTED (P0). A mitigation counts only when code + test + evidence exist.

## System in scope

Owner-operated, first-party multi-store dropshipping OS: Next.js storefronts,
owner console, commerce API, Temporal workers, PSP (Razorpay/Stripe),
universal supplier hub, PostgreSQL, vault, object storage, AI/media providers.

## Trust boundaries

| # | Boundary | Crossing | Rule |
|---|---|---|---|
| TB1 | Internet ↔ storefront | Customer browsing, cart, checkout | All prices server-owned; client input validated; no trust in browser-reported payment success |
| TB2 | Internet ↔ owner console | Owner + delegated staff | Owner auth (MFA); staff roles least-privilege; every money action needs explicit cap + audit |
| TB3 | Storefront/API ↔ PSP | Payment sessions, webhooks | PSP-hosted card fields only; verify signature + server-side PSP state; idempotent webhook intake |
| TB4 | API/workers ↔ supplier hub | Supplier API/OAuth/MCP/EDI/feed | Vault-ref credentials only; per-account capability check; purchases only under caps + verified payment |
| TB5 | API/workers ↔ PostgreSQL | All persistence | Store-scoped queries (`store_id` everywhere); RLS; no cross-store reads |
| TB6 | Agents ↔ commerce core | AI CEO + specialist agents | Typed plans + independent policy check; model output is untrusted input; no self-granted privilege |
| TB7 | Workers ↔ object storage | Product/creative assets | Provenance + rights metadata; no customer PII in asset names; signed URLs only |
| TB8 | System ↔ AI/media providers | Model, image, video, voice | Per-job budgets; no secrets/PII in prompts beyond need; provider output screened for false claims |

## Threats (STRIDE) — mapped to master-plan risks

| ID | Threat | Risk | Mitigation (status) |
|---|---|---|---|
| T01 | Spoofed PSP webhook marks order paid | RK03 | HMAC/signature verify + server-side PSP state read + idempotency key. UNIMPLEMENTED (P3) |
| T02 | Duplicate supplier purchase (retry/double-click) | RK02 | Idempotency keys + intent ledger + reconciliation; exactly-once purchase. UNIMPLEMENTED (P4) |
| T03 | Price tampering (client sends lower price) | RK03 | Server-owned prices; quote signed server-side; cart revision numbers. UNIMPLEMENTED (P1-03) |
| T04 | Cross-store data leak (wrong store_id) | RK09 | Store-scoped queries + RLS + cross-store access tests. UNIMPLEMENTED (P1-01) |
| T05 | Supplier credential theft (key in logs/prompts) | RK09 | Vault refs only; redaction in logs/prompts; rotation. PARTIAL — config holds refs only (P0-09) |
| T06 | Fake product claims / trademark / counterfeit | RK04 | Provenance + compliance gating before publish; hold uncertain suppliers. UNIMPLEMENTED (P4/P6) |
| T07 | Refund fraud via agent (prompt-driven refund) | RK24 | Independent role/cap checks; refund auto-cap; human review above cap. UNIMPLEMENTED (P1-09) |
| T08 | Unbounded ad spend by agent | RK06 | Transactional caps + watchdog + ads OFF by default. PARTIAL — config defaults OFF (P0-09) |
| T09 | AI self-modifies protected code (checkout/payment/security) | RK08 | Protected paths + CI policy; policy engine decides deployability. UNIMPLEMENTED (P7) |
| T10 | Stale supplier stock/price → oversell | RK01 | Fresh quote recheck before purchase; price-drift hold; never pretend shipped. UNIMPLEMENTED (P4) |
| T11 | Webhook/order replay → double fulfillment | RK02 | Inbox dedup + outbox; replay tests. UNIMPLEMENTED (P1-05) |
| T12 | Prompt injection via supplier data / product copy | RK19 | Tool outputs untrusted; permission separation; safe evals. UNIMPLEMENTED (P6) |
| T13 | Chargeback after fulfillment | RK13 | Fraud signals, chargeback tracking, reserves. UNIMPLEMENTED (P3) |
| T14 | Currency/FX drift erodes margin | RK14 | FX freshness + margin sensitivity; reprice/hold. UNIMPLEMENTED (P1-06) |
| T15 | Backup loss / corrupt migration | RK20 | PITR + migration review + restore drills. UNIMPLEMENTED (P8) |
| T16 | False AI media (fake product demo / fake review) | RK11 | Factual/rights QC; never present AI content as real testimony. UNIMPLEMENTED (P7) |
| T17 | Supplier account revocation mid-operation | RK15 | Provider health checks + permission map; disable capability gracefully. UNIMPLEMENTED (P4) |
| T18 | PII exposure in analytics/exports | RK09 | Pseudonymous analytics; consent enforcement; role-scoped exports; retention policy. UNIMPLEMENTED (P5) |

## Sensitive data inventory

| Data | Storage | Rule |
|---|---|---|
| Card numbers / PAN | NEVER stored | PSP-hosted fields only |
| Customer name/address/email | PostgreSQL, encrypted PII | Store-scoped; retention policy; export/delete rights |
| Supplier credentials | Vault (references only in config) | Never in chat, code, logs, or prompts |
| PSP secrets / webhook secrets | Vault (references only) | Rotation; fail-closed on missing secret |
| Owner credentials / sessions | Auth package (Better Auth pattern) | MFA; session audience separation |

## Abuse cases to test (acceptance)
- Spoofed, duplicated, and out-of-order PSP webhooks.
- Duplicate supplier purchase under retry/timeout.
- Cross-store read/write attempts (must fail closed).
- Refund above auto-cap without human approval (must hold).
- Price/quantity tampering from the client.
- Supplier price jump between quote and purchase (must hold/reprice).
- Agent attempting to edit a protected path (must be rejected + logged).

## API / provider version decisions (P0-10 log)

| Component | Decision (2026-11-07) |
|---|---|
| Node.js | >= 24 (engines field) |
| TypeScript | Erasable-syntax only (no enums/namespaces/parameter properties) — matches `--experimental-strip-types` limits |
| Drizzle ORM | 0.45.4 (locked) |
| Zod | 4.6.7 (locked) |
| PostgreSQL | Target 18 (+ pgvector later); local dev 16 acceptable |
| Temporal | Version TBD at P0-07 (no dev server provisioned yet) |
| Next.js | Version TBD at P2 (storefront) |
| PSP | Razorpay / Stripe — final choice at P3 (merchant approval) |
| Supplier adapters | CJ first example adapter (P4); others per registry |
| Auth | Better Auth pattern (A03/H02 reuse) — library decision at P1 |
