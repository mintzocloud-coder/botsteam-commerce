// @botsteam-commerce/commerce-core — Wave 0062, CX reliability:
// Duty estimation + HS-code / country-of-origin persistence
// (Blueprint §50).
//
// Duty is ALWAYS a separate estimate, never folded into tax and
// never added to the order total. The rates below are rough
// defaults for planning (source='seed_estimate'), not legal
// rates: they exist so checkout can show an honest "estimated
// duty" line instead of nothing, and an owner replaces them with
// real rates via setDutyRate. An unknown country or an unknown
// HS code returns duty null with a named reason
// (`duty_unknown: <reason>`) — never a guessed number.
//
// hs_code + country_of_origin live on products (migration 0062).
// Both start NULL: no stored import data existed to backfill
// from (the import sheets carried the columns only as values
// exported as null), so they are populated by the import engine
// from the next import on, and backfillProductOriginFromImports
// below refills them from the latest stored import rows where a
// product was imported with values and later lost them.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, errors are Error objects with a `.code` property.
// Money is integer minor units.

function dutyError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Rough default duty rates (basis points) + de minimis thresholds
// (minor units of the destination currency — US $800 = 80000¢).
// A null de minimis means "no de minimis on file": the estimate
// applies to the full goods value and says so in its note.
// These are NOT legal rates — see the module header.
export const DUTY_SEEDS = {
  US: { dutyRateBps: 0, deMinimisMinor: 80000 },
  GB: { dutyRateBps: 200, deMinimisMinor: null },
  IN: { dutyRateBps: 1000, deMinimisMinor: null },
  DE: { dutyRateBps: 200, deMinimisMinor: null },
  AE: { dutyRateBps: 500, deMinimisMinor: null },
  AU: { dutyRateBps: 500, deMinimisMinor: null },
  CA: { dutyRateBps: 500, deMinimisMinor: null },
  SG: { dutyRateBps: 700, deMinimisMinor: null },
};

function normalizeDutyRate(row) {
  if (!row) return row;
  return {
    id: row.id,
    countryCode: row.country_code,
    dutyRateBps: Number(row.duty_rate_bps),
    deMinimisMinor: row.de_minimis_minor === null || row.de_minimis_minor === undefined ? null : Number(row.de_minimis_minor),
    source: row.source,
  };
}

/**
 * Seed the honest default duty rates for the org, then return
 * every row. Idempotent: re-running inserts nothing twice
 * (UNIQUE org + country) and returns the same rows.
 */
export async function getOrSeedDutyRates(client, orgId) {
  for (const [countryCode, { dutyRateBps, deMinimisMinor }] of Object.entries(DUTY_SEEDS)) {
    await client.query(
      `INSERT INTO cx_duty_rates (org_id, country_code, duty_rate_bps, de_minimis_minor, source)
       VALUES ($1, $2, $3, $4, 'seed_estimate')
       ON CONFLICT (org_id, country_code) DO NOTHING`,
      [orgId, countryCode, dutyRateBps, deMinimisMinor],
    );
  }
  const { rows } = await client.query(
    "SELECT * FROM cx_duty_rates WHERE org_id = $1 ORDER BY country_code",
    [orgId],
  );
  return rows.map(normalizeDutyRate);
}

/** Set (or replace) one country's duty rate. An explicit set is labelled source='manual'. */
export async function setDutyRate(client, orgId, countryCode, { dutyRateBps, deMinimisMinor = null } = {}) {
  if (typeof countryCode !== "string" || !/^[A-Z]{2}$/.test(countryCode)) {
    throw dutyError("invalid_country_code", "countryCode must be a 2-letter uppercase code");
  }
  if (!Number.isInteger(dutyRateBps) || dutyRateBps < 0 || dutyRateBps > 10000) {
    throw dutyError("invalid_duty_rate", "dutyRateBps must be an integer between 0 and 10000");
  }
  if (deMinimisMinor !== null && (!Number.isInteger(deMinimisMinor) || deMinimisMinor < 0)) {
    throw dutyError("invalid_de_minimis", "deMinimisMinor must be null or an integer >= 0");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO cx_duty_rates (org_id, country_code, duty_rate_bps, de_minimis_minor, source)
     VALUES ($1, $2, $3, $4, 'manual')
     ON CONFLICT (org_id, country_code) DO UPDATE
       SET duty_rate_bps = EXCLUDED.duty_rate_bps, de_minimis_minor = EXCLUDED.de_minimis_minor,
           source = 'manual', updated_at = now()
     RETURNING *`,
    [orgId, countryCode, dutyRateBps, deMinimisMinor],
  );
  return normalizeDutyRate(row);
}

/** Every duty rate for the org (admin list). Seeds first, so the list is never empty. */
export async function listDutyRates(client, orgId) {
  return getOrSeedDutyRates(client, orgId);
}

/**
 * Estimate the duty for a goods value in a destination country.
 * Returns { dutyMinor, rateBps, deMinimisMinor, source, note, currency }.
 * - Below the de minimis threshold: duty 0, note 'below_de_minimis'.
 * - Unknown country or unknown HS code: dutyMinor null with note
 *   'duty_unknown: <reason>' — never a guessed number.
 * Duty is an estimate only: it is never folded into tax and never
 * changes the order total.
 */
export async function estimateDuty(client, orgId, { storeId, countryCode, goodsMinor, currency, hsCode = null } = {}) {
  void storeId;
  if (typeof countryCode !== "string" || !/^[A-Z]{2}$/.test(countryCode)) {
    throw dutyError("invalid_country_code", "countryCode must be a 2-letter uppercase code");
  }
  if (!Number.isInteger(goodsMinor) || goodsMinor < 0) {
    throw dutyError("invalid_goods_amount", "goodsMinor must be an integer >= 0");
  }
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
    throw dutyError("invalid_currency", "currency must be a 3-letter ISO code");
  }
  if (!hsCode || (typeof hsCode === "string" && hsCode.trim() === "")) {
    return { dutyMinor: null, rateBps: null, deMinimisMinor: null, source: null, note: "duty_unknown: no_hs_code", currency };
  }
  const { rows: [rate] } = await client.query(
    "SELECT * FROM cx_duty_rates WHERE org_id = $1 AND country_code = $2",
    [orgId, countryCode],
  );
  if (!rate) {
    return { dutyMinor: null, rateBps: null, deMinimisMinor: null, source: null, note: `duty_unknown: no_duty_rate_for_${countryCode}`, currency };
  }
  const rateBps = Number(rate.duty_rate_bps);
  const deMinimisMinor = rate.de_minimis_minor === null ? null : Number(rate.de_minimis_minor);
  if (deMinimisMinor !== null && goodsMinor < deMinimisMinor) {
    return { dutyMinor: 0, rateBps, deMinimisMinor, source: rate.source, note: "below_de_minimis", currency };
  }
  const dutyMinor = Math.round((goodsMinor * rateBps) / 10000);
  const note = deMinimisMinor === null
    ? `estimated at ${rateBps} bps (${rate.source}); no de minimis on file, so the estimate applies to the full goods value — estimate only, not a final customs charge`
    : `estimated at ${rateBps} bps (${rate.source}) — estimate only, not a final customs charge`;
  return { dutyMinor, rateBps, deMinimisMinor, source: rate.source, note, currency };
}

/**
 * Backfill hs_code + country_of_origin for products that have
 * neither value stored, from the latest stored import rows
 * (import_job_rows.raw holds the parsed Products sheet row:
 * handle / product_id + hs_code + country_of_origin).
 * Only NULL columns are filled — a stored value is never
 * overwritten by an import row. Returns counts; products with no
 * matching import row are reported as skippedNoProduct, never
 * guessed.
 */
export async function backfillProductOriginFromImports(client, orgId, { storeId = null } = {}) {
  const storeFilter = storeId ? " AND ij.store_id = $2" : "";
  const params = [orgId];
  if (storeId) params.push(storeId);
  const { rows } = await client.query(
    `SELECT ijr.raw, ij.store_id
       FROM import_job_rows ijr
       JOIN import_jobs ij ON ij.id = ijr.job_id
      WHERE ij.org_id = $1 AND ijr.sheet = 'Products'${storeFilter}
      ORDER BY ij.created_at DESC, ijr.row_number ASC`,
    params,
  );
  let examined = 0;
  let updated = 0;
  let skippedNoProduct = 0;
  let skippedAlreadySet = 0;
  const updatedProductIds = [];
  for (const { raw, store_id } of rows) {
    const hsCode = typeof raw?.hs_code === "string" && raw.hs_code.trim() !== "" ? raw.hs_code.trim() : null;
    const countryRaw = typeof raw?.country_of_origin === "string" ? raw.country_of_origin.trim().toUpperCase() : null;
    const countryOfOrigin = countryRaw && /^[A-Z]{2}$/.test(countryRaw) ? countryRaw : null;
    if (!hsCode && !countryOfOrigin) continue;
    examined += 1;
    let product = null;
    if (raw?.product_id) {
      const { rows: [found] } = await client.query(
        "SELECT id, hs_code, country_of_origin FROM products WHERE id = $1 AND store_id = $2",
        [raw.product_id, store_id],
      );
      product = found ?? null;
    }
    if (!product && raw?.handle) {
      const { rows: [found] } = await client.query(
        "SELECT id, hs_code, country_of_origin FROM products WHERE store_id = $1 AND slug = $2",
        [store_id, raw.handle],
      );
      product = found ?? null;
    }
    if (!product) {
      skippedNoProduct += 1;
      continue;
    }
    const sets = [];
    const values = [product.id];
    if (hsCode && !product.hs_code) {
      values.push(hsCode);
      sets.push(`hs_code = $${values.length}`);
    }
    if (countryOfOrigin && !product.country_of_origin) {
      values.push(countryOfOrigin);
      sets.push(`country_of_origin = $${values.length}`);
    }
    if (sets.length === 0) {
      skippedAlreadySet += 1;
      continue;
    }
    await client.query(`UPDATE products SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, values);
    updated += 1;
    updatedProductIds.push(product.id);
  }
  return { examined, updated, skippedNoProduct, skippedAlreadySet, updatedProductIds };
}
