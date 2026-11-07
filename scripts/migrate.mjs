// Production migration runner (P8-01): applies the commerce-core
// migrations in filename order against DATABASE_URL, recording each
// applied file in schema_migrations so a re-run is a no-op. The
// test setup (db-setup.mjs) drops everything and re-applies from
// scratch; this runner is the one staging and production use.
//
//   DATABASE_URL=postgres://... node scripts/migrate.mjs
//
// Fails closed: no DATABASE_URL, no run. A migration failure stops
// the run with the file name in the error — the table records only
// files that applied fully (each file runs in its own transaction).
import { readFileSync, readdirSync } from "node:fs";
import pg from "pg";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error("DATABASE_URL is not set — refusing to migrate");
  process.exit(1);
}

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "commerce-core", "migrations");
const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
try {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    filename TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  const { rows } = await pool.query("SELECT filename FROM schema_migrations");
  const applied = new Set(rows.map((r) => r.filename));
  let ran = 0;
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf-8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw new Error(`migration ${file} failed: ${err.message}`);
    } finally {
      client.release();
    }
    ran += 1;
    console.log(`applied ${file}`);
  }
  console.log(`migrate done: ${ran} applied, ${applied.size} already applied, ${files.length} total`);
} finally {
  await pool.end();
}
