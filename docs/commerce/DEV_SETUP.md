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
