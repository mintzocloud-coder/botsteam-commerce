// Migration runner test (P8-01): the runner applies all 49
// migrations to a scratch database, records them in
// schema_migrations, and a second run is a no-op. Runs against
// TEST_DATABASE_URL — the same database the suite uses, in its
// own schema-qualified tables (the runner creates the tracking
// table itself, so it must not collide with the test setup's
// drop-all-tables pass: this test runs the runner in a child
// process against a fresh database created for the test).
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";
import { hasDb, skipReason } from "../packages/commerce-core/src/db-setup.mjs";

const run = promisify(execFile);
const DATABASE_URL = process.env.TEST_DATABASE_URL;

test("migrate: applies all migrations once and is a no-op the second time", { skip: !hasDb && skipReason }, async () => {
  const owner = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await owner.query("DROP DATABASE IF EXISTS commerce_migrate_test");
    await owner.query("CREATE DATABASE commerce_migrate_test");
  } finally {
    await owner.end();
  }
  const url = new URL(DATABASE_URL);
  url.pathname = "/commerce_migrate_test";
  const migrateUrl = url.toString();
  const runMigrate = () =>
    run("node", ["scripts/migrate.mjs"], { cwd: new URL("..", import.meta.url).pathname, env: { ...process.env, DATABASE_URL: migrateUrl } });
  const first = await runMigrate();
  assert.match(first.stdout, /71 total/);
  assert.match(first.stdout, /71 applied/);
  const second = await runMigrate();
  assert.match(second.stdout, /0 applied, 71 already applied/);
  const check = new pg.Pool({ connectionString: migrateUrl, max: 1 });
  try {
    const { rows } = await check.query("SELECT count(*)::int AS n FROM schema_migrations");
    assert.equal(rows[0].n, 71);
    const tables = await check.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('organizations', 'ai_agents', 'ai_policies')");
    assert.equal(tables.rows[0].n, 3);
  } finally {
    await check.end();
    const cleanup = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
    try {
      await cleanup.query("DROP DATABASE IF EXISTS commerce_migrate_test");
    } finally {
      await cleanup.end();
    }
  }
});
