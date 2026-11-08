# DEPLOYMENT_RUNBOOK.md — Autonomous Commerce V2

Source: Master Spec §31. Status: 2026-11-08 (Wave 0066; state
total 672, migrations 66). **CORRECTED 2026-11-08: staging
EXISTS — the 7 Nov "no staging or production deployment exists
yet" line was stale and is removed.**

## Environments

- **Dev:** local seed dir + disposable `commerce_test` Postgres.
  Recovery after a VM replacement: switch apt mirrors to
  `archive.ubuntu.com`, install `postgresql-16`, start the service,
  recreate `commerce_test` role/DB + `commerce_app` role WITH LOGIN
  (the test harness connects as it — without LOGIN every test fails
  with `role "commerce_app" is not permitted to log in`). Full recipe
  in `DEV_SETUP.md` + `AGENTS.md`. Never `pkill -f "apt-get update"`.
- **CI:** GitHub Actions on every push (postgres:16 service).
  Gate: `npm ci` + `npm run check` + `npm test`. Poll by exact
  head_sha (script: `~/workspace/goals/botsteam-ai-staff-service/hidden_files/gh_ci_poll.py`).
  After EVERY push, verify the pushed tree: compare remote blob
  SHAs (git trees API, recursive) against local `git hash-object`
  for every touched file — a file left off the push helper fails
  silently and CI runs stale code while the local suite passes.
- **Staging (LIVE):** GCP Cloud Run (scale-to-zero) + Cloud SQL
  db-f1-micro with backups + PITR, migrations via a Cloud Run Job.
  - Storefront: https://commerce-staging-storefront-2hgwuc7hhq-el.a.run.app
  - API: https://commerce-staging-api-2hgwuc7hhq-el.a.run.app
  - Cost ~$11/month (the DB). At wave-0065 close: storefront
    `00033-mvr`, api `00032-sjz`, smoke green.
- **Production:** NOT provisioned. Requires the readiness gates
  below.

## Production readiness gates (spec §31.2)

1. Domain / DNS / SSL correct; localization + live legal entity details.
2. Payment processor live verification + webhook endpoint validation
   (P3-04 keys first, then live verification) — BLOCKED_EXTERNAL.
3. Shipping / tax / duties configured for live target markets.
4. Supplier stock freshness, proven order creation + tracking sync
   (P4 — no supplier connected yet) — BLOCKED_EXTERNAL.
5. Product authenticity / rights / safety checks for launch catalog.
6. SEO: sitemap, canonical, robots, structured data, analytics.
7. Email sender authentication, support contacts, refund + escalation
   procedures — sender NOT connected (notifications stay QUEUED).
8. Admin security / MFA, backup + recovery, observability, security checks.
   MFA landed in wave 0066 (TOTP, per-owner opt-in); backup + recovery
   is the DR drill (§4); observability is the health scoreboard + SLOs.
9. Baseline load, error monitoring, payment success + order-state monitoring.
10. Launch checklist sign-off, rollback trigger, incident comms plan
    (see `INCIDENT_RUNBOOK.md` and `COUNTRY_LAUNCH_CHECKLIST.md`).

## Deploy procedure (staging — proven live)

1. Push via `gh_push_commerce.py` with the FULL 40-char parent SHA
   and the FULL file list; blob-verify the pushed tree (see CI above);
   poll CI by exact head_sha.
2. On push to main, `.github/workflows/deploy-staging.yml` builds
   the image, signs it with cosign (keyless, Sigstore, GitHub OIDC),
   verifies the signature, then `scripts/deploy-staging-canary.sh`
   deploys the new revision at 0%, tags it `canary` at 10% of traffic,
   smoke-tests the tagged revision directly
   (https://canary---service-hash.a.run.app), and promotes to 100%
   or rolls back to the previous revision. Authentication is
   Workload Identity Federation only (pool github-actions, provider
   github, service account `commerce-staging-deployer`) — no
   long-lived GCP key exists; the provider trusts only this repo on
   refs/heads/main.
3. **Cosign install (wave-0065 fix):** do NOT use
   sigstore/cosign-installer — its unauthenticated release download
   failed twice (curl exit 22). Install cosign v2.5.2 authenticated
   via `gh`: `retry 5 15 gh release download "$COSIGN_VERSION"
   --repo sigstore/cosign --pattern 'cosign-linux-amd64' --dir
   bootstrap` (same for `cosign-linux-amd64.sig`), fetch the public
   key via `gh api repos/sigstore/cosign/contents/release/release-cosign.pub`,
   `chmod +x bootstrap/cosign-linux-amd64`, verify the blob by
   absolute path
   (`./bootstrap/cosign-linux-amd64 verify-blob --key public.key
   --signature target/cosign-linux-amd64.sig
   bootstrap/cosign-linux-amd64`), then copy to `$HOME/.cosign/cosign`
   + `chmod +x` and check `"$HOME/.cosign/cosign" version`.
   Asset filename is `cosign-linux-amd64`, not `cosign`.
4. Migrations are backward-compatible and run before the new code
   serves traffic (Cloud Run Job); a failed revision never takes
   traffic — verify the new revision is actually serving (both
   `/health` 200, `/admin` without a session 404) before claiming
   a deploy.
5. Never `--set-secrets` / `--set-env-vars` incrementally on Cloud
   Run (it REPLACES the whole set — use `--update-*`). A
   `--set-secrets` call once silently dropped the
   `TOKEN_ENCRYPTION_KEYS` binding on another service and crashed
   the new revision on startup.
6. Verify: health endpoint 200, 100% traffic on the new revision,
   smoke purchase in sandbox, webhook delivery.

## Rollback

- Previous revision keeps serving on a failed deploy; re-point
  traffic, do not re-push blindly. Script:
  `scripts/rollback-staging.sh`. Rollback drill PROVEN live
  (latest live drill: deploy run 42438461262, per the acceptance
  record; the 9-step launch flow also ends republish → rollback,
  still live).
- A failed new revision is a failed deploy, not an outage.

## 4. DR drill procedure (wave 0066)

`reliability_drills`: scheduled → running → passed / failed. The
drill rebuilds the schema from the migration files into a
temporary database, runs the migration-count + state-total checks
+ a smoke query set, then drops it. `duration_ms` is the measured
rebuild time (the RTO evidence); `rpo_minutes` is the configured
backup window (PITR 7 days retained — stated, not measured). A
drill that cannot obtain an owner connection fails closed with
`failure_reason: 'drill_owner_connection_missing'` — never a
silent pass. **No drill has been run yet on staging** — the
procedure and tables exist; the first drill result is unmeasured
until one runs. See `INCIDENT_RUNBOOK.md` §5.

## Post-launch monitoring (spec §31.3)

- Daily: payment/order errors, stock freshness, fulfillment delays,
  refunds, profit, customer issues (health scoreboard + SLO
  breaches + ops alerting, waves 0065–0066).
- Weekly: marketing profitability, SEO, conversion, supplier
  scorecards, experiment performance.
- Monthly: ledger reconciliation, security access review, incident
  retrospectives, strategy review.
- AI owner reports actionable findings continuously (morning brief,
  computed on demand; scheduled delivery is a later step).
- Alert delivery: `reliability_alert_routes` (severity → channel)
  via `queueNotification` — rows stay QUEUED until a real email/
  SMS provider connects.
