// @botsteam-commerce/commerce-core — Wave 0065, BI Wave 2:
// Internal-demand trend signals (Blueprint §49/§51/§52).
//
// REAL INTERNAL DATA ONLY. Every signal is labelled an
// internal-demand signal, never market truth — it measures what
// THIS store's buyers searched for and bought, not what the
// market wants.
//
// Sources (verified against the schema, not assumed):
//   search_term — analytics_facts, event_type 'search_submitted'
//     (analytics.mjs taxonomy; the storefront records payload
//     { q } on every submitted search). HONEST LIMIT: analytics_facts
//     has NO store_id column, so a search event cannot be
//     attributed to one store — search-term signals are ORG-WIDE
//     (store_id NULL), never copied per store and presented as
//     per-store demand.
//   category — merchant_order_lines joined through variants and
//     products to collections (kind = 'category'), counted as
//     UNITS sold per category slug per day, PLUS ux_quiz_sessions
//     (runQuiz in ux.mjs stores one row per concierge quiz run
//     with category_slug) counted as one stated preference per
//     session. The two counts are combined into one signal per
//     category per day and the split is kept in the evidence, so
//     a quiz answer (a stated preference, not a purchase) never
//     silently inflates an order count.
//
// NO external trend sources exist in this codebase and live
// scraping is refused as policy — there is no fetch, no scrape,
// no third-party trend API anywhere in this module.
//
// NAMED FORMULAS (all counts are per Asia/Kolkata calendar day;
// dates are bucketed as ::text):
//   current(D)  = count on the signal date D.
//   priorMean   = mean daily count over the 7 days before D
//                 (D-7 .. D-1); days with no events count as 0.
//   score       = current(D) — today's internal-demand count.
//   velocity    = current(D) - priorMean, rounded to 2dp.
//   direction   = 'up' when velocity > 0, 'down' when < 0,
//                 'flat' when = 0.
//   sample_size = current(D).
// A term whose sample_size is below MIN_TREND_SAMPLE is NOT
// emitted: below-minimum demand is unknown, never zero — it is
// reported in `skippedBelowMinimum` with its real count.
//
// Never BEGIN/COMMITs — the caller owns the transaction.

export const MIN_TREND_SAMPLE = 5;
export const TREND_WINDOW_DAYS = 7;
export const TREND_LABEL = "internal-demand signal";
export const TREND_KINDS = ["search_term", "category"];

function trendError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    throw trendError("invalid_date", "date must be a YYYY-MM-DD calendar date");
  }
  return date;
}

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function normalizeSignal(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    signalDate: String(row.signal_date).slice(0, 10),
    kind: row.kind,
    term: row.term,
    score: Number(row.score),
    direction: row.direction,
    velocity: Number(row.velocity),
    sampleSize: Number(row.sample_size),
    createdAt: row.created_at,
  };
}

// Upsert by hand: the UNIQUE key on bi_trend_signals is a plain
// UNIQUE, so NULL store_id rows (org-wide search signals) never
// match ON CONFLICT — IS NOT DISTINCT FROM is the correct match.
async function upsertSignal(client, orgId, { storeId, signalDate, kind, term, score, direction, velocity, sampleSize }) {
  const { rows: [existing] } = await client.query(
    `SELECT id FROM bi_trend_signals
      WHERE org_id = $1 AND store_id IS NOT DISTINCT FROM $2 AND signal_date = $3::date
        AND kind = $4 AND term = $5`,
    [orgId, storeId, signalDate, kind, term],
  );
  if (existing) {
    const { rows: [row] } = await client.query(
      `UPDATE bi_trend_signals SET score = $1, direction = $2, velocity = $3, sample_size = $4
        WHERE id = $5 RETURNING *`,
      [score, direction, velocity, sampleSize, existing.id],
    );
    return normalizeSignal(row);
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO bi_trend_signals (org_id, store_id, signal_date, kind, term, score, direction, velocity, sample_size)
     VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [orgId, storeId, signalDate, kind, term, score, direction, velocity, sampleSize],
  );
  return normalizeSignal(row);
}

// Turn per-day counts into signals for one kind. `dailyCounts` is
// Map(term -> Map(dayText -> count)); `date` is the signal date;
// `evidence` is extra per-term evidence (order/quiz split for
// categories). Terms below the minimum sample are skipped, never
// zero-filled.
function buildSignals(dailyCounts, date, { kind, storeId, evidenceByTerm = null }) {
  const signals = [];
  const skippedBelowMinimum = [];
  const priorStart = new Date(`${date}T00:00:00Z`);
  priorStart.setUTCDate(priorStart.getUTCDate() - TREND_WINDOW_DAYS);
  const priorDays = [];
  for (let i = TREND_WINDOW_DAYS; i >= 1; i -= 1) {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - i);
    priorDays.push(d.toISOString().slice(0, 10));
  }
  void priorStart;
  for (const [term, byDay] of dailyCounts.entries()) {
    const current = byDay.get(date) ?? 0;
    if (current < MIN_TREND_SAMPLE) {
      skippedBelowMinimum.push({ kind, term, sampleSize: current, reason: "below_minimum_sample", minimum: MIN_TREND_SAMPLE });
      continue;
    }
    const priorTotal = priorDays.reduce((sum, day) => sum + (byDay.get(day) ?? 0), 0);
    const priorMean = round2(priorTotal / TREND_WINDOW_DAYS);
    const velocity = round2(current - priorMean);
    const direction = velocity > 0 ? "up" : velocity < 0 ? "down" : "flat";
    signals.push({
      storeId, signalDate: date, kind, term,
      score: current, direction, velocity, sampleSize: current,
      evidence: { priorMean, priorDays: TREND_WINDOW_DAYS, ...(evidenceByTerm?.get(term) ?? {}) },
    });
  }
  return { signals, skippedBelowMinimum };
}

async function searchDailyCounts(client, orgId, date) {
  // One query for the 8-day window [D-7, D]: bucketed as ::text
  // in Asia/Kolkata, term normalised (lowercase, collapsed
  // whitespace). Terms over 200 chars cannot fit the table's
  // CHECK — they are skipped, never truncated into a collision.
  const { rows } = await client.query(
    `SELECT lower(btrim(regexp_replace(payload->>'q', '\\s+', ' ', 'g')))::text AS term,
            ((occurred_at AT TIME ZONE 'Asia/Kolkata')::date)::text AS day,
            count(*)::int AS n
       FROM analytics_facts
      WHERE org_id = $1 AND event_type = 'search_submitted'
        AND ((occurred_at AT TIME ZONE 'Asia/Kolkata')::date >= ($2::date - interval '7 days')
             AND (occurred_at AT TIME ZONE 'Asia/Kolkata')::date <= $2::date)
      GROUP BY term, day
      ORDER BY term, day`,
    [orgId, date],
  );
  const daily = new Map();
  const tooLong = [];
  for (const row of rows) {
    const term = row.term ?? "";
    if (term.length === 0) continue;
    if (term.length > 200) {
      tooLong.push({ kind: "search_term", term: term.slice(0, 40), sampleSize: Number(row.n), reason: "term_too_long" });
      continue;
    }
    if (!daily.has(term)) daily.set(term, new Map());
    daily.get(term).set(row.day, Number(row.n));
  }
  return { daily, tooLong };
}

async function categoryDailyCounts(client, orgId, storeId, date) {
  const { rows: orderRows } = await client.query(
    `SELECT c.slug::text AS term,
            ((mo.created_at AT TIME ZONE 'Asia/Kolkata')::date)::text AS day,
            COALESCE(SUM(mol.quantity), 0)::int AS n
       FROM merchant_order_lines mol
       JOIN merchant_orders mo ON mo.id = mol.order_id
       JOIN product_variants v ON v.id = mol.variant_id
       JOIN products p ON p.id = v.product_id
       JOIN collection_products cp ON cp.product_id = p.id
       JOIN collections c ON c.id = cp.collection_id AND c.kind = 'category'
      WHERE mo.store_id = $1
        AND ((mo.created_at AT TIME ZONE 'Asia/Kolkata')::date >= ($2::date - interval '7 days')
             AND (mo.created_at AT TIME ZONE 'Asia/Kolkata')::date <= $2::date)
      GROUP BY c.slug, day
      ORDER BY c.slug, day`,
    [storeId, date],
  );
  const { rows: quizRows } = await client.query(
    `SELECT category_slug::text AS term,
            ((created_at AT TIME ZONE 'Asia/Kolkata')::date)::text AS day,
            count(*)::int AS n
       FROM ux_quiz_sessions
      WHERE org_id = $1 AND store_id = $2 AND category_slug IS NOT NULL
        AND ((created_at AT TIME ZONE 'Asia/Kolkata')::date >= ($3::date - interval '7 days')
             AND (created_at AT TIME ZONE 'Asia/Kolkata')::date <= $3::date)
      GROUP BY category_slug, day
      ORDER BY category_slug, day`,
    [orgId, storeId, date],
  );
  const daily = new Map();
  const evidenceByTerm = new Map();
  for (const row of orderRows) {
    if (!daily.has(row.term)) daily.set(row.term, new Map());
    daily.get(row.term).set(row.day, (daily.get(row.term).get(row.day) ?? 0) + Number(row.n));
    const ev = evidenceByTerm.get(row.term) ?? { orderUnits: 0, quizSessions: 0, sources: ["merchant_order_lines", "ux_quiz_sessions"] };
    if (row.day === date) ev.orderUnits += Number(row.n);
    evidenceByTerm.set(row.term, ev);
  }
  for (const row of quizRows) {
    if (!daily.has(row.term)) daily.set(row.term, new Map());
    daily.get(row.term).set(row.day, (daily.get(row.term).get(row.day) ?? 0) + Number(row.n));
    const ev = evidenceByTerm.get(row.term) ?? { orderUnits: 0, quizSessions: 0, sources: ["merchant_order_lines", "ux_quiz_sessions"] };
    if (row.day === date) ev.quizSessions += Number(row.n);
    evidenceByTerm.set(row.term, ev);
  }
  return { daily, evidenceByTerm };
}

/**
 * Compute trend signals for one store on one day. Search-term
 * signals are org-wide (store_id NULL — analytics_facts carries
 * no store); category signals are per-store. Idempotent:
 * re-running the same day rewrites the same rows.
 */
export async function computeTrendSignals(client, orgId, { storeId, date }) {
  validateDate(date);
  if (!storeId) throw trendError("invalid_store", "storeId is required");
  const { rows: [store] } = await client.query("SELECT id FROM stores WHERE id = $1 AND org_id = $2", [storeId, orgId]);
  if (!store) throw trendError("invalid_store", "no such store in this org");

  const emitted = [];
  const skippedBelowMinimum = [];

  const { daily: searchDaily, tooLong } = await searchDailyCounts(client, orgId, date);
  const search = buildSignals(searchDaily, date, { kind: "search_term", storeId: null });
  for (const signal of search.signals) {
    emitted.push(await upsertSignal(client, orgId, signal));
  }
  skippedBelowMinimum.push(...search.skippedBelowMinimum, ...tooLong);

  const { daily: categoryDaily, evidenceByTerm } = await categoryDailyCounts(client, orgId, storeId, date);
  const category = buildSignals(categoryDaily, date, { kind: "category", storeId, evidenceByTerm });
  for (const signal of category.signals) {
    emitted.push(await upsertSignal(client, orgId, signal));
  }
  skippedBelowMinimum.push(...category.skippedBelowMinimum);

  return { date, storeId, signals: emitted, skippedBelowMinimum };
}

/**
 * Scheduler job function (coordinator registers as
 * `trend_recompute`): recompute today's signals for every store
 * in the org. Search-term signals are org-wide and are rewritten
 * idempotently once per store loop.
 */
export async function recomputeTrends(client, orgId, { date = todayStr() } = {}) {
  validateDate(date);
  const { rows: stores } = await client.query(
    "SELECT id FROM stores WHERE org_id = $1 ORDER BY created_at",
    [orgId],
  );
  let signals = 0;
  let skippedBelowMinimum = 0;
  const perStore = [];
  for (const store of stores) {
    const result = await computeTrendSignals(client, orgId, { storeId: store.id, date });
    perStore.push({ storeId: store.id, signals: result.signals.length, skippedBelowMinimum: result.skippedBelowMinimum.length });
    signals += result.signals.length;
    skippedBelowMinimum += result.skippedBelowMinimum.length;
  }
  return { date, stores: stores.length, signals, skippedBelowMinimum, perStore };
}

/** Stored signals, newest first — for the admin page. */
export async function listTrendSignals(client, orgId, { storeId = null, kind = null, from = null, to = null, limit = 100 } = {}) {
  if (kind !== null && !TREND_KINDS.includes(kind)) throw trendError("invalid_kind", `unknown trend kind: ${kind}`);
  if (from !== null) validateDate(from);
  if (to !== null) validateDate(to);
  if (!Number.isInteger(limit) || limit < 1) throw trendError("invalid_limit", "limit must be an integer >= 1");
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId !== null) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (kind !== null) { params.push(kind); conditions.push(`kind = $${params.length}`); }
  if (from !== null) { params.push(from); conditions.push(`signal_date >= $${params.length}::date`); }
  if (to !== null) { params.push(to); conditions.push(`signal_date <= $${params.length}::date`); }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM bi_trend_signals WHERE ${conditions.join(" AND ")}
      ORDER BY signal_date DESC, score DESC, term ASC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeSignal);
}
