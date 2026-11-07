import test from "node:test";
import assert from "node:assert/strict";
import { createPool, checkDb, withTransaction, closePool } from "./index.mjs";
import { seedSmoke, countSmoke, resetSmoke, smokeRows } from "./fixtures.mjs";

// Real-Postgres tests. They SKIP (loudly) when no database is configured —
// a skip is never a pass. Run locally with:
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
// CI provides the same variable via its postgres service.
const DATABASE_URL = process.env.TEST_DATABASE_URL;
const hasDb = Boolean(DATABASE_URL);
const skipReason = "TEST_DATABASE_URL not set — no database to test against";

let pool;
test.before(async () => {
  if (hasDb) pool = createPool(DATABASE_URL);
});
test.after(async () => {
  if (pool) await closePool(pool);
});

test("db: health check returns a PostgreSQL 16 version", { skip: !hasDb && skipReason }, async () => {
  const health = await checkDb(pool);
  assert.equal(health.ok, true);
  assert.match(health.version, /^PostgreSQL 16\./);
});

test("db: committed transaction persists", { skip: !hasDb && skipReason }, async () => {
  await pool.query("CREATE TABLE IF NOT EXISTS p0_tx (id TEXT PRIMARY KEY)");
  await pool.query("TRUNCATE TABLE p0_tx");
  await withTransaction(pool, async (client) => {
    await client.query("INSERT INTO p0_tx (id) VALUES ('tx-001')");
  });
  const { rows } = await pool.query("SELECT COUNT(*)::int AS n FROM p0_tx WHERE id = 'tx-001'");
  assert.equal(rows[0].n, 1);
  await pool.query("DROP TABLE p0_tx");
});

test("db: failed transaction rolls back and releases the client", { skip: !hasDb && skipReason }, async () => {
  await pool.query("CREATE TABLE IF NOT EXISTS p0_tx (id TEXT PRIMARY KEY)");
  await pool.query("TRUNCATE TABLE p0_tx");
  await assert.rejects(
    withTransaction(pool, async (client) => {
      await client.query("INSERT INTO p0_tx (id) VALUES ('tx-002')");
      throw new Error("boom");
    }),
    /boom/,
  );
  const { rows } = await pool.query("SELECT COUNT(*)::int AS n FROM p0_tx WHERE id = 'tx-002'");
  assert.equal(rows[0].n, 0);
  // Pool still usable after the rollback.
  const health = await checkDb(pool);
  assert.equal(health.ok, true);
  await pool.query("DROP TABLE p0_tx");
});

test("db fixtures: seed is deterministic and idempotent", { skip: !hasDb && skipReason }, async () => {
  await resetSmoke(pool);
  const first = await seedSmoke(pool);
  assert.equal(first.seeded, 3);
  assert.equal(first.total, 3);
  const second = await seedSmoke(pool);
  assert.equal(second.total, 3, "re-seed must not duplicate rows");
  const rows = smokeRows();
  assert.deepEqual(rows.map((r) => r.id), ["smoke-001", "smoke-002", "smoke-003"]);
});

test("db fixtures: reset empties the table and re-seed restores it", { skip: !hasDb && skipReason }, async () => {
  await seedSmoke(pool);
  assert.equal(await countSmoke(pool), 3);
  const reset = await resetSmoke(pool);
  assert.equal(reset.removed, 3);
  assert.equal(reset.total, 0);
  const reseeded = await seedSmoke(pool);
  assert.equal(reseeded.total, 3);
  await resetSmoke(pool);
  assert.equal(await countSmoke(pool), 0);
});
