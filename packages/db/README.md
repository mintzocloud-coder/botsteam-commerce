# @botsteam-commerce/db

PostgreSQL access for Commerce V2: connection pool, health check,
transactions, and the fixture seed/reset framework (P0-07/P0-08).

## Use

```js
import { createPool, checkDb, withTransaction, closePool } from "@botsteam-commerce/db";
import { seedSmoke, resetSmoke } from "@botsteam-commerce/db/fixtures";

const pool = createPool(process.env.DATABASE_URL);
const health = await checkDb(pool); // { ok: true, version: "PostgreSQL 16.15 ..." }
await withTransaction(pool, async (client) => {
  await client.query("INSERT INTO ... VALUES ($1)", ["..."]);
});
await closePool(pool);
```

## Rules

- Real Postgres only. Tests skip loudly when `TEST_DATABASE_URL` is unset;
  a skip is never a pass.
- Drizzle ORM wiring lands with the P1-01 schemas. Until then this package
  is the raw `pg` Pool boundary.
- Fixture rows use fixed IDs and `ON CONFLICT DO NOTHING` (idempotent).
  Reset is `TRUNCATE`, never `DROP`.
- Never log a database URL or credential value.

## Run the tests

```sh
TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
```

See `docs/commerce/DEV_SETUP.md` for the local Postgres setup.
