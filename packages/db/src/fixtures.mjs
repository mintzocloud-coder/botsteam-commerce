// @botsteam-commerce/db fixtures — P0-08 framework.
//
// Deterministic seed/reset machinery, proven against a real Postgres table.
// Entity factories (store, brand, supplier, product, ...) land with the
// P1-01 schemas; this file proves the *machinery* (seed → verify → reset →
// verify empty → re-seed idempotently) with a minimal `p0_smoke` table, so
// no P1 factory ever has to prove the harness itself.
//
// Rules: fixed IDs (no randomness), ON CONFLICT DO NOTHING (idempotent
// re-seed), reset is TRUNCATE (never DROP), every operation returns counts
// so TEST_EVIDENCE can record them. Never seed production data.

export const SMOKE_TABLE = "p0_smoke";

/** Create the smoke table if missing. Returns nothing. */
export async function ensureSmokeTable(pool) {
  await pool.query(
    `CREATE TABLE IF NOT EXISTS ${SMOKE_TABLE} (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      amount_minor INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
  );
}

/** Deterministic fixture rows (fixed IDs, fixed values). */
export function smokeRows() {
  return [
    { id: "smoke-001", label: "alpha", amount_minor: 1000 },
    { id: "smoke-002", label: "beta", amount_minor: 2500 },
    { id: "smoke-003", label: "gamma", amount_minor: 0 },
  ];
}

/**
 * Seed the smoke rows idempotently. Returns { seeded, total } where `total`
 * is the row count after seeding.
 */
export async function seedSmoke(pool) {
  await ensureSmokeTable(pool);
  const rows = smokeRows();
  for (const r of rows) {
    await pool.query(
      `INSERT INTO ${SMOKE_TABLE} (id, label, amount_minor) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO NOTHING`,
      [r.id, r.label, r.amount_minor],
    );
  }
  const { rows: counted } = await pool.query(`SELECT COUNT(*)::int AS n FROM ${SMOKE_TABLE}`);
  return { seeded: rows.length, total: counted[0].n };
}

/** Row count in the smoke table. */
export async function countSmoke(pool) {
  const { rows } = await pool.query(`SELECT COUNT(*)::int AS n FROM ${SMOKE_TABLE}`);
  return rows[0].n;
}

/** Remove all smoke rows (TRUNCATE, never DROP). Returns the count removed. */
export async function resetSmoke(pool) {
  await ensureSmokeTable(pool);
  const before = await countSmoke(pool);
  await pool.query(`TRUNCATE TABLE ${SMOKE_TABLE}`);
  return { removed: before, total: await countSmoke(pool) };
}
