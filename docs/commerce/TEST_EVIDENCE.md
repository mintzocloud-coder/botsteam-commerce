# Test Evidence

Rules: every claim links a command, a count, and a log/artifact. Fixture-only
tests never prove a supplier or PSP integration. Mock-only is labelled mock-only.

## Scaffold (2026-11-07, local, before first push)
- `npm install --package-lock-only` → lockfile generated (drizzle-orm 0.45.4, zod 4.6.7).
- `npm ci --ignore-scripts` → OK.
- `npm run check` → OK — "scaffold contracts hold (11 required files present)".
- `npm test` → 2 pass / 0 fail / 0 skipped (scaffold.test.js, Node --test).
- CI run → run `42335276633`, head `90a81761`, status completed, conclusion **success** (job `check-test` success). URL: https://github.com/mintzocloud-coder/botsteam-commerce/actions/runs/42335276633

## Provider proofs
None yet. Template per proof: provider, capability, mode (sandbox/live),
timestamp, redacted reference, result.
