# DEPLOYMENT_RUNBOOK.md — Autonomous Commerce V2

Source: Master Spec §31. Status: 2026-11-07 (P3-03 TESTED).
**No staging or production deployment exists yet.** This runbook
defines the gates and the procedure; nothing here claims a
deployment that has not happened.

## Environments
- **Dev:** local seed dir + disposable `commerce_test` Postgres.
  Recovery after a VM replacement: switch apt mirrors to
  `archive.ubuntu.com`, install `postgresql-16`, start the service,
  recreate `commerce_test` role/DB + `commerce_app` role (full recipe
  in `DEV_SETUP.md` + `AGENTS.md`). Never `pkill -f "apt-get update"`.
- **CI:** GitHub Actions on every push (postgres:16 service).
- **Staging:** NOT provisioned. Requires: sandbox PSP + sandbox
  supplier connectors, isolated secrets, a staging domain.
- **Production:** NOT provisioned. Requires the readiness gates below.

## Production readiness gates (spec §31.2 — none passed yet)
1. Domain / DNS / SSL correct; localization + live legal entity details.
2. Payment processor live verification + webhook endpoint validation
   (P3-04 keys first, then live verification).
3. Shipping / tax / duties configured for live target markets.
4. Supplier stock freshness, proven order creation + tracking sync
   (P4 — no supplier connected yet).
5. Product authenticity / rights / safety checks for launch catalog.
6. SEO: sitemap, canonical, robots, structured data, analytics.
7. Email sender authentication, support contacts, refund + escalation
   procedures.
8. Admin security / MFA, backup + recovery, observability, security checks.
9. Baseline load, error monitoring, payment success + order-state monitoring.
10. Launch checklist sign-off, rollback trigger, incident comms plan.

## Deploy procedure (when staging/prod exist)
1. Push via `gh_push_commerce.py` with the FULL 40-char parent SHA;
   poll CI by exact head_sha (script in hidden_files).
2. Migrations are backward-compatible and run before the new code
   serves traffic; a failed revision never takes traffic — verify
   the new revision is actually serving before claiming a deploy.
3. Never `--set-secrets` / `--set-env-vars` incrementally on Cloud
   Run (it REPLACES the whole set — use `--update-*`).
4. Verify: health endpoint 200, 100% traffic on the new revision,
   smoke purchase in sandbox, webhook delivery.
5. Rollback: previous revision keeps serving on a failed deploy;
   re-point traffic, do not re-push blindly. Rollback drill has
   NEVER been rehearsed (KNOWN_GAPS).

## Post-launch monitoring (spec §31.3 — not running yet)
- Daily: payment/order errors, stock freshness, fulfillment delays,
  refunds, profit, customer issues.
- Weekly: marketing profitability, SEO, conversion, supplier
  scorecards, experiment performance.
- Monthly: ledger reconciliation, security access review, incident
  retrospectives, strategy review.
- AI owner reports actionable findings continuously (P6).
