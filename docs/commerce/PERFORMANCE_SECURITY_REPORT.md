# Performance & Security Report — Wave 0066 (Builder E slice)

Owner: Builder E (Wave 0066). This document covers **only** the
Builder E slice: the Playwright browser E2E + accessibility audit
(see `ACCESSIBILITY_AUDIT.md`) + the load test below. The rest of
the wave's security work (SLOs, MFA, rate limits, DSAR, retention,
DLQ) belongs to the other builders and is not claimed here.

## Load test — real numbers, LOAD-50x300

**Profile (attached in full, exactly as run):**

- Name: `LOAD-50x300`
- Concurrency: **50 virtual users**, each with its own cookie jar
  (like a real guest)
- Duration: **300 s**
- Mix: **50% browse** (home / shop / PDP), **30% search**,
  **20% full guest checkout** (add to cart → start checkout →
  place order; priced checkout path only — no payment is taken)
- Basis: **local stack only** — API + storefront on 127.0.0.1
  against the disposable test database (`commerce_test_66e`).
  Never run against staging: the numbers would measure the
  staging host, not this build.
- Runner: `scripts/load-test.mjs` (plain Node, no new
  dependency). Machine-readable result:
  `tests/e2e/load-report.json`.
- Ran: **2026-11-08 12:17:23 UTC (17:47 IST)**, elapsed 301.6 s.

**Results:**

| Metric | Value |
| --- | --- |
| Requests | 14,199 |
| Errors (status 0 or ≥ 500, incl. 10 s timeouts) | 0 |
| Error rate | 0 |
| Throughput | 47.09 req/s |
| Latency p50 | 1,010 ms |
| Latency p95 | 1,490 ms |
| Latency p99 | 1,764 ms |
| Latency max | 2,298 ms |

**Per action:**

| Action | Requests | Errors | p50 | p95 | p99 |
| --- | --- | --- | --- | --- | --- |
| `browse:/` | 1,661 | 0 | 1,156 ms | 1,671 ms | 1,996 ms |
| `browse:/shop` | 1,718 | 0 | 995 ms | 1,399 ms | 1,702 ms |
| `browse:/products/load-widget` | 1,643 | 0 | 1,014 ms | 1,449 ms | 1,668 ms |
| `search` | 3,030 | 0 | 996 ms | 1,415 ms | 1,705 ms |
| `checkout:add` | 2,049 | 0 | 975 ms | 1,391 ms | 1,712 ms |
| `checkout:start` | 2,049 | 0 | 989 ms | 1,407 ms | 1,722 ms |
| `checkout:place` | 2,049 | 0 | 1,088 ms | 1,528 ms | 1,822 ms |

**Reading the numbers honestly:**

- The profile was **sustained with zero errors** — 14,199
  requests, including 2,049 placed orders, and not one 5xx or
  timeout. The stack does not fall over at 50 concurrent users.
- But latency is high: p50 ≈ 1.0 s, p95 ≈ 1.5 s. That is not a
  fast storefront; it is a surviving one.
- **Bottleneck observed:** the stack saturates, it does not
  scale. A 10-user / 30-second calibration run of the same
  harness (`node scripts/load-test.mjs 30 10`) did 1,701 requests
  at 56.31 req/s with p50 180 ms / p95 288 ms / p99 336 ms and 0
  errors. At 5× the concurrency, throughput did not rise — it
  fell slightly (56.31 → 47.09 req/s) — while p50 rose 5.6×
  (180 ms → 1,010 ms). Flat throughput + ballooning latency is
  the signature of a fixed-size queue ahead of the work, not of
  CPU saturation in the handlers.
- **Leading hypothesis (not proven):** the test harness's app
  pool. `setupTestDb` creates the app `pg.Pool` with `max: 5`
  connections, and every storefront request runs through it. At
  50 concurrent users the requests queue for a connection. That
  is a **test-harness limit**, and production pool sizing is a
  separate decision — so these numbers are a floor for the local
  stack, not a production capacity claim. The follow-up is to
  profile with a larger pool (and per-query timings) before
  concluding the app code itself is the bottleneck. No profiling
  was done in this wave, so no stronger claim is made here.
- No request was retried by the harness; there is no retry
  logic in the load script, so the 0-error count is not padded
  by retries.

## Browser E2E — what the load numbers do not cover

The load test is raw HTTP. The browser journeys (real headless
Chromium, same local stack) are in `tests/e2e/` and all pass:

| Journey | Spec | Result |
| --- | --- | --- |
| Guest browse → search → PDP → cart → checkout → pay (test PSP) → confirmation | `guest-journey.test.mjs` | pass, incl. visual checks (0 differing pixels vs committed baselines) |
| Owner login → admin dashboard → catalog import (upload → validate → commit) creates + publishes a product | `admin-journey.test.mjs` | pass |
| Guest order → request return → owner approves | `returns-journey.test.mjs` | pass |
| Signup → verify link → KYC review → wizard | `signup-kyc-journey.test.mjs` | pass |

Two honest limits of the browser journeys (see the specs for
detail): the passwordless email links are followed with the
token the engine issued (no mail provider is connected in the
test env, so no email arrives); and there is **no admin UI for
creating a product directly** (`/admin/products` is a read-only
list), so the admin journey creates + publishes through the
catalog import, which is this build's real browser path for it.

## Security notes (this slice only)

- **No real money moved anywhere in this slice.** The guest
  journey pays with the test PSP ("Pay … (test)" button); the
  load test places orders but never touches payment. No card
  details are collected at any point.
- **Admin writes in the browser specs go through the real CSRF
  check** (`handleAdmin` verifies the session-bound token;
  `CSRF_SECRET` is set per spec). The specs click real forms,
  so a missing token would fail the journey rather than pass
  silently.
- **Findings register isolation:** `reliability_a11y_findings`
  is FORCE RLS with the `org_isolation` policy; the engine test
  asserts another org sees nothing
  (`reliability-a11y.test.mjs`).
- **RBAC permission gap (open, needs the coordinator):**
  `reliability.a11y.manage` is not yet in `RBAC_PERMISSIONS`
  (`packages/commerce-core/src/rbac.mjs`, outside this slice),
  so `denyWithoutPermission` throws a Zod error for it instead
  of answering. `reliability-a11y-pages.mjs` falls back to the
  DB `has_permission` function directly (the same function
  `rbac.mjs` calls, and the source of truth — owner bypass
  included), so owners pass and non-owners get 403 either way,
  and the pages tests prove it. Adding the string to
  `RBAC_PERMISSIONS` removes the fallback path; it is not
  required for the pages to enforce correctly.
- **Dependency audit:** `npm audit --audit-level=high` (the CI
  gate) **could not be run locally** — the sandbox proxy blocks
  the audit endpoint (`POST /-/npm/v1/security/audits/quick`
  → `policy_denied`). That is an environment block, not a
  clean audit: the install (`playwright 1.65.0`, `axe-core
  4.14.0`, `pixelmatch 8.0.0`, `pngjs` already present as a
  transitive dep) is all current latest versions with no pinned
  old versions, but CI's audit run is the real verdict and is
  pending the push. The `e2e` CI job does not run `npm audit`
  (the `check-test` job does); if the audit flags the new
  packages, the fix is a version bump, not a lockfile exception.
- **Secrets:** no secrets were introduced. The specs use
  per-run test secrets (`CSRF_SECRET`, `PSP_TEST_WEBHOOK_SECRET`
  set inside the spec files, test-only values) and the
  disposable test database only.

## How to re-run

```sh
# Full profile (5 minutes)
TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66e node scripts/load-test.mjs 300 50
# Short calibration (30 s, 10 users)
TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66e node scripts/load-test.mjs 30 10
# Browser E2E (one file at a time, serially)
TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66e node --test tests/e2e/guest-journey.test.mjs
```
