# Dev Setup — Commerce V2 (P0-07)

## Prerequisites
- Node.js >= 24, npm >= 10.
- PostgreSQL 16 (local dev) / 18 (production target).

## Local Postgres (this VM)
The VM ships a PostgreSQL 16 cluster that is DOWN after a restart. Start it:
```sh
sudo service postgresql start
pg_isready   # expect: accepting connections
```
**After a VM replacement PostgreSQL may be GONE entirely** (no service, no
`pg_isready`). Recovery recipe (2026-11-07, verified):
```sh
# If apt-get update hangs: the Azure/Cogent mirrors stall. Switch to the
# main archive first (edit /etc/apt/sources.list.d/ubuntu.sources):
sudo sed -i 's|http://azure.archive.ubuntu.com/ubuntu|http://archive.ubuntu.com/ubuntu|g; s|http://mirror.cogentco.com/pub/linux/ubuntu|http://archive.ubuntu.com/ubuntu|g' /etc/apt/sources.list.d/ubuntu.sources
sudo apt-get update
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y postgresql-16
sudo service postgresql start
sudo -u postgres psql -v ON_ERROR_STOP=0 \
  -c "CREATE USER commerce_test WITH PASSWORD 'commerce_test' CREATEDB;" \
  -c "CREATE DATABASE commerce_test OWNER commerce_test;" \
  -c "CREATE ROLE commerce_app LOGIN NOSUPERUSER PASSWORD 'commerce_app';"
```
Never `pkill -f "apt-get update"` — the pattern matches your own shell and
kills it. Check with `ps aux | grep "[a]pt-get"` and kill by PID if needed.
Disposable test database (created once; never use for real data):
```sh
sudo -u postgres psql -v ON_ERROR_STOP=0 \
  -c "CREATE USER commerce_test WITH PASSWORD 'commerce_test' CREATEDB;" \
  -c "CREATE DATABASE commerce_test OWNER commerce_test;"
```
Run the full suite against it:
```sh
TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
```
Without `TEST_DATABASE_URL`, the `packages/db` tests SKIP loudly (a skip is
never a pass). The config/scaffold tests run without a database.

`max_locks_per_transaction` is 64 by default, and parallel `setupTestDb`
runs can hit `out of shared memory` (53200) while dropping ~200 tables
with CASCADE — retrying after a pause works, and serial full-suite runs
are unaffected. Raising it needs a full cluster restart (`ALTER SYSTEM
SET max_locks_per_transaction = 1024` + `pg_reload_conf()` is NOT enough:
it is a postmaster parameter, and `ALTER DATABASE ... SET` refuses with
"cannot be changed without restarting the server"). Set it to **1024**,
not 256: Wave 0070 proved 256 insufficient for 5–6 concurrent full
suites (56 flakes in one run, 10,408 locks live; one `setupTestDb`
peaks ~4–6k locks with 74 migrations / ~1000 tables). Set it during
the next VM-replacement recovery, before any suite runs — no
quiet-window wait is needed then. Verify with
`SHOW max_locks_per_transaction;` (expect 1024). With 1024, parallel
full suites are safe lock-wise; they still share 1.5 CPUs, so serial
runs are preferred when the machine is busy.

## App role — commerce_app (non-superuser)
Row-level security is bypassed by superusers even when FORCED, so the app
and the `commerce-core` tests connect as the non-superuser role
`commerce_app`, never as the table owner. One-time setup (needs a Postgres
superuser):
```sh
sudo -u postgres psql -c "CREATE ROLE commerce_app LOGIN NOSUPERUSER PASSWORD 'commerce_app';"
```
The P1-01 migration grants this role SELECT/INSERT/UPDATE/DELETE on the
tables (and default privileges for future tables by the same owner). CI
creates the role in the test setup because its `POSTGRES_USER` is a
superuser — that gap is exactly what failed CI run 42337835310 (the RLS
isolation test saw all rows as superuser) and the app-role fix closed it.

## CI Postgres
`.github/workflows/ci.yml` runs a `postgres:16` service container and sets
`TEST_DATABASE_URL` for the test step, so the db tests genuinely run on
every push. If the service is ever removed, the db tests must fail the
build — never silently skip in CI.

## Temporal — deferred, by decision (P0-07 partial)
No local Temporal server is provisioned on this VM (no `temporal` CLI, Docker
daemon not running). No workflow code exists yet, so there is nothing to run
against it. Decision (recorded in `IMPLEMENTATION_STATUS.md`):
- When the first workflow lands (P1, durable execution), run Temporal via the
  official dev server (`temporal server start-dev`, Temporal CLI) or the
  `temporalio/auto-setup` image, and add a `services/workers` smoke test
  against it.
- Until then, P0-07 stays IN_PROGRESS on the Temporal half; the Postgres half
  is TESTED. Do not mark P0-07 TESTED before a Temporal smoke test exists.
- Temporal version is pinned at that point (see `THREAT_MODEL.md` version log).

## Environment
Copy `.env.example` to `.env` for local runs (never commit `.env`).
Validate any change with `packages/config` (`loadConfig` fails closed on
money flags without caps).
