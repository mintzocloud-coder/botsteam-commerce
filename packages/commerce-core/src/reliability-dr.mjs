// @botsteam-commerce/commerce-core — Wave 0066, Reliability + Security + Docs:
// DR restore drills (Blueprint §26/§55).
//
// A drill rebuilds the whole schema from the migration files into a
// TEMPORARY database, runs the migration-count + state-total checks
// + a smoke query, then drops it. The drill never touches the
// staging database or production data: the only database it creates
// is `reliability_drill_<random hex>`, and it is dropped in a
// finally block whether the drill passes or fails.
//
// Machine (reliability_drills): scheduled -> running ->
// passed / failed. duration_ms is the measured rebuild time (the
// RTO evidence); rto_minutes = duration_ms / 60000.
// rpo_minutes is NULL — the RPO is the configured backup window
// (PITR 7 days retained), stated in checks.rpo, never measured,
// never guessed.
//
// Fail-closed: without an owner pool (a pg Pool whose user has
// CREATEDB — the pool setupTestDb returns) the drill cannot create
// its temporary database, so it records a FAILED row with
// failure_reason 'drill_owner_connection_missing' — never a silent
// pass, never a fake pass.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT (the caller owns the transaction), errors are Error
// objects with a `.code` property. The MIGRATIONS list mirrors
// db-setup.mjs exactly; the drill asserts the count (76) and the
// state total (841) so a drifted list fails the drill instead of
// passing quietly.

import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { walkMachine } from "./ai-manager.mjs";

export const RELIABILITY_DRILL_MIGRATIONS = [
  "0001_p1_01_org_store.sql", "0002_p1_02_products.sql", "0003_p1_03_checkout.sql",
  "0004_p1_04_orders.sql", "0005_p1_05_journal.sql", "0006_p1_06_ledger.sql",
  "0007_p1_07_access.sql", "0008_p1_08_policy.sql", "0009_p1_09_budget.sql",
  "0010_p1_10_vault.sql", "0011_p1_11_owner_sessions.sql", "0012_p1_12_trace.sql",
  "0013_p2_01_domains.sql", "0014_p2_02_theme.sql", "0015_p2_06_checkout.sql",
  "0016_p2_10_redirects.sql", "0017_p2_11_revisions.sql", "0018_p3_01_payment_states.sql",
  "0019_p3_02_pricing.sql", "0020_p3_03_webhook_inbox.sql", "0021_ms_collections.sql",
  "0022_ms_shell.sql", "0023_p4_promotions.sql", "0024_ms_blog.sql",
  "0025_ms_reviews.sql", "0026_ai_foundation.sql", "0027_invoices.sql",
  "0028_size_charts.sql", "0029_invoices_tax_country.sql", "0030_translations.sql",
  "0031_competitor_research.sql", "0032_voice.sql", "0033_ad_optimisation.sql",
  "0034_p3_07_refund_chargeback.sql", "0035_p3_08_settlement.sql",
  "0036_supplier_capabilities.sql", "0037_p5_analytics_foundation.sql",
  "0038_phase4_ai_business_manager_v1.sql", "0039_p5_10_custom_reports.sql",
  "0040_phase4_v2_memory_experiments.sql", "0041_phase4_v2_orchestration.sql",
  "0042_phase4_v2_authority_cashflow_launch.sql", "0043_phase4_p0_twin_simulations.sql",
  "0044_phase4_p0_excel_import.sql", "0045_phase4_p0_self_evaluation.sql",
  "0046_phase4_p0_qa_recovery.sql", "0047_phase4_p0_financial_truth.sql",
  "0048_multi_store_engine_core.sql", "0049_multi_store_engine_part2.sql",
  "0050_multi_store_engine_part3.sql", "0051_b2b_core.sql", "0052_d2c_extensions.sql",
  "0053_multi_vendor_reseller_affiliate_gifting_omnichannel.sql", "0054_strategy_engine.sql",
  "0055_ux_delight.sql", "0056_p1_growth.sql", "0057_p2_growth.sql",
  "0058_agentic_commerce.sql", "0059_ads_hub.sql", "0060_storefront_notifications_scheduler.sql",
  "0061_bi_wave1.sql", "0062_cx_reliability.sql", "0063_cx_experience.sql",
  "0064_advanced_modules.sql", "0065_bi_wave2.sql", "0066_reliability_security_docs.sql",
  "0067_final_wave_42_60_63.sql",
  "0068_voice_ai.sql",
  "0069_llm_brain.sql",
  "0071_owner_chat.sql",
  "0072_whatsapp.sql",
  "0073_supplier_fallbacks.sql",
  "0074_shipment_tracking_ndr.sql",
  "0075_telegram.sql",
  "0076_banggood_supplier.sql",
  "0077_supplier_adapters.sql",
];
export const DRILL_EXPECTED_MIGRATIONS = 76;
export const DRILL_EXPECTED_STATE_TOTAL = 841;

function drillError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function defaultChecks() {
  return {
    migrationsApplied: 0,
    stateTotal: null,
    smokeOk: false,
    rpo: { basis: "pitr_7d_retained", measured: false },
  };
}

function mapDrillRow(row) {
  return {
    id: row.id,
    orgId: row.org_id,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    rpoMinutes: row.rpo_minutes,
    // rto_minutes is NUMERIC: pg returns it as a string.
    rtoMinutes: row.rto_minutes === null || row.rto_minutes === undefined ? null : Number(row.rto_minutes),
    checks: row.checks ?? {},
    failureReason: row.failure_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function finishDrill(client, drillId, to, { durationMs, rtoMinutes, rpoMinutes, checks, failureReason }) {
  await walkMachine(client, "reliability_drills", "reliability_drills", drillId, to);
  await client.query(
    `UPDATE reliability_drills
     SET finished_at = now(), duration_ms = $2, rto_minutes = $3, rpo_minutes = $4,
         checks = $5::jsonb, failure_reason = $6, updated_at = now()
     WHERE id = $1`,
    [drillId, durationMs, rtoMinutes, rpoMinutes, JSON.stringify(checks ?? {}), failureReason ?? null],
  );
}

/** The owner pool's connection string, or null when it cannot be derived. */
function ownerConnectionString(owner) {
  if (owner?.options?.connectionString) return owner.options.connectionString;
  const o = owner?.options ?? {};
  if (o.user && o.host && o.database) {
    const url = new URL("postgres://localhost:5432");
    url.hostname = o.host;
    url.port = String(o.port ?? 5432);
    url.username = o.user;
    if (o.password) url.password = o.password;
    url.pathname = `/${o.database}`;
    return url.toString();
  }
  return null;
}

/**
 * Run one restore drill: insert the row (scheduled -> running),
 * CREATE a temporary database, apply every migration into it,
 * verify migrationsApplied == 76 and the state total == 841 plus
 * a smoke query, DROP the database, mark passed/failed.
 * `owner` is a pg Pool whose user has CREATEDB (in tests, the
 * owner pool returned by setupTestDb). Without it the drill fails
 * closed — it never passes on a missing connection. The drill row
 * is returned in both the pass and the fail case; only an
 * unexpected failure to record the row itself throws.
 */
export async function runRestoreDrill(client, orgId, { owner = null } = {}) {
  const startedAt = Date.now();
  const checks = defaultChecks();
  const { rows: [inserted] } = await client.query(
    "INSERT INTO reliability_drills (org_id) VALUES ($1) RETURNING *",
    [orgId],
  );
  const drill = mapDrillRow(inserted);
  await walkMachine(client, "reliability_drills", "reliability_drills", drill.id, "running");
  await client.query("UPDATE reliability_drills SET started_at = now() WHERE id = $1", [drill.id]);

  const failClosed = async (failureReason) => {
    const durationMs = Date.now() - startedAt;
    await finishDrill(client, drill.id, "failed", {
      durationMs,
      rtoMinutes: durationMs / 60000,
      rpoMinutes: null,
      checks,
      failureReason,
    });
    return getDrill(client, orgId, drill.id);
  };

  if (!owner) return failClosed("drill_owner_connection_missing");
  const base = ownerConnectionString(owner);
  if (!base) return failClosed("drill_owner_connection_unavailable");

  // Generated, never user input; the regex guard is belt-and-braces
  // before interpolating it as a quoted identifier.
  const dbName = `reliability_drill_${randomBytes(6).toString("hex")}`;
  if (!/^[a-z0-9_]+$/.test(dbName)) return failClosed("drill_owner_connection_unavailable");
  const drillUrl = new URL(base);
  drillUrl.pathname = `/${dbName}`;

  try {
    await owner.query(`CREATE DATABASE "${dbName}"`);
  } catch {
    return failClosed("drill_create_database_failed");
  }

  let failureReason = null;
  let drillPool = null;
  try {
    drillPool = new pg.Pool({ connectionString: drillUrl.toString(), max: 2 });
    try {
      for (const file of RELIABILITY_DRILL_MIGRATIONS) {
        const sql = readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf-8");
        await drillPool.query(sql);
        checks.migrationsApplied += 1;
      }
    } catch {
      failureReason = "drill_migration_failed";
    }
    if (!failureReason) {
      if (checks.migrationsApplied !== DRILL_EXPECTED_MIGRATIONS) {
        failureReason = "drill_migration_count_mismatch";
      } else {
        try {
          const { rows: [stateRow] } = await drillPool.query("SELECT COUNT(*)::int AS n FROM state_transitions");
          checks.stateTotal = stateRow.n;
          if (stateRow.n !== DRILL_EXPECTED_STATE_TOTAL) {
            failureReason = "drill_state_total_mismatch";
          } else {
            try {
              await drillPool.query("SELECT COUNT(*)::int AS n FROM organizations");
              checks.smokeOk = true;
            } catch {
              failureReason = "drill_smoke_query_failed";
            }
          }
        } catch {
          failureReason = failureReason ?? "drill_check_failed";
        }
      }
    }
  } finally {
    if (drillPool) {
      try {
        await drillPool.end();
      } catch {
        // The pool is done either way; DROP DATABASE below is what matters.
      }
    }
    try {
      await owner.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    } catch {
      if (!failureReason) failureReason = "drill_cleanup_failed";
    }
  }

  if (failureReason) return failClosed(failureReason);
  const durationMs = Date.now() - startedAt;
  await finishDrill(client, drill.id, "passed", {
    durationMs,
    rtoMinutes: durationMs / 60000,
    rpoMinutes: null,
    checks,
    failureReason: null,
  });
  return getDrill(client, orgId, drill.id);
}

/**
 * The CREATEDB-capable owner pool for a drill, from the
 * DRILL_DATABASE_URL env var — or null when it is not set, in
 * which case the drill fails closed with
 * drill_owner_connection_missing. Callers own the pool's
 * lifecycle: end it with endDrillOwnerPool once the drill
 * returns. (Wave 0066 integration: the app pool is commerce_app
 * and cannot CREATE DATABASE, so neither the scheduler job nor
 * the admin route can reuse it for drills.)
 */
export function drillOwnerPool() {
  return process.env.DRILL_DATABASE_URL
    ? new pg.Pool({ connectionString: process.env.DRILL_DATABASE_URL, max: 2 })
    : null;
}

export async function endDrillOwnerPool(pool) {
  if (pool) await pool.end().catch(() => {});
}

/** Newest-first drill history for the org. */
export async function listDrills(client, orgId, { limit = 20 } = {}) {
  const n = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const { rows } = await client.query(
    `SELECT * FROM reliability_drills WHERE org_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [orgId, n],
  );
  return rows.map(mapDrillRow);
}

/** One drill row, or an error with code `reliability_drill_not_found`. */
export async function getDrill(client, orgId, drillId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM reliability_drills WHERE id = $1 AND org_id = $2",
    [drillId, orgId],
  );
  if (!row) throw drillError("reliability_drill_not_found", "no such DR drill in this org");
  return mapDrillRow(row);
}
