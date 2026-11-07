// @botsteam-commerce/db — PostgreSQL access: connection, health check,
// transactions. Drizzle ORM wiring lands with the P1-01 schemas; until then
// this package is the raw `pg` Pool boundary so P0-07 tests run against a
// real Postgres, never a fixture-only stand-in.
//
// Env: TEST_DATABASE_URL (tests) / DATABASE_URL (runtime, via @botsteam-commerce/config).
// Never log the URL or any credential value.

import pg from "pg";

/** Create a connection pool. Throws on a missing/empty URL (fail closed). */
export function createPool(databaseUrl) {
  if (!databaseUrl || typeof databaseUrl !== "string") {
    throw new Error("createPool requires a database URL");
  }
  return new pg.Pool({ connectionString: databaseUrl, max: 5 });
}

/**
 * Health check: returns { ok: true, version } or throws.
 * `version` is the server version string, e.g. "PostgreSQL 16.15 ...".
 */
export async function checkDb(pool) {
  const { rows } = await pool.query("SELECT version() AS version");
  return { ok: true, version: rows[0].version };
}

/**
 * Run `fn(client)` inside a transaction. Commits on success, rolls back on
 * any error, and always releases the client. Returns fn's result.
 */
export async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** Drain the pool. */
export async function closePool(pool) {
  await pool.end();
}
