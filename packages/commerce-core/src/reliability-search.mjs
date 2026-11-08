// @botsteam-commerce/commerce-core — Wave 0066: PostgreSQL full-text
// search over products (Blueprint §26/§55).
//
// products.search_vector (tsvector, migration 0066) is maintained by
// a DB trigger from name (weight A), slug (B), description (C), brand
// name (D) and pim_attribute_values (D) — this module only READS it,
// never rebuilds it. Ranking is ts_rank, so a name match outranks a
// description match by construction; ties break by created_at DESC
// (newest first) in this engine.
//
// The query is sanitised to letters/numbers/spaces and turned into a
// prefix tsquery: terms joined with ` & `, each suffixed `:*`, so
// "alp" matches "alpine" and "red shoe" needs both terms. An empty or
// punctuation-only query matches nothing (never the whole catalogue).
//
// Search analytics are consent-gated: recordSearchAnalytics writes a
// row ONLY when consent is true; consent=false writes nothing and
// returns null. No machine here (facts + config only).
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, errors are Error objects with a `.code` property.

import { z } from "zod";

function searchError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const searchInputSchema = z.object({
  query: z.string().max(200),
  storeId: z.string().uuid(),
  limit: z.number().int().min(1).max(100).optional().default(20),
  offset: z.number().int().min(0).optional().default(0),
});

/** Sanitise a raw query to terms, then build the prefix-tsquery text (or null when there are no terms). */
export function buildSearchTsQuery(query) {
  if (typeof query !== "string") return null;
  const terms = query
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);
  if (terms.length === 0) return null;
  return terms.map((t) => `${t}:*`).join(" & ");
}

const FTS_COLUMNS =
  "p.id, p.slug, p.name, p.description, p.created_at, MIN(v.price_minor) AS price_minor";

/**
 * Ranked full-text search over active products in one store.
 * Returns { results, total, limit, offset } — results carry the
 * FTS rank (ts_rank) so callers can see why an item ordered where
 * it did. Empty query -> no results, total 0 (never everything).
 */
export async function searchProductsFts(client, orgId, input) {
  const parsed = searchInputSchema.safeParse(input ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw searchError("search_bad_input", `${first.path.join(".")}: ${first.message}`);
  }
  const { query, storeId, limit, offset } = parsed.data;
  const tsquery = buildSearchTsQuery(query);
  if (!tsquery) return { results: [], total: 0, limit, offset };
  const { rows: [countRow] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM products p
      WHERE p.store_id = $1 AND p.status = 'active'
        AND p.search_vector @@ to_tsquery('english', $2)`,
    [storeId, tsquery],
  );
  const total = countRow.n;
  if (total === 0) return { results: [], total: 0, limit, offset };
  const { rows } = await client.query(
    `SELECT ${FTS_COLUMNS}, ts_rank(p.search_vector, to_tsquery('english', $2)) AS rank
       FROM products p JOIN product_variants v ON v.product_id = p.id
      WHERE p.store_id = $1 AND p.status = 'active' AND v.status = 'active'
        AND p.search_vector @@ to_tsquery('english', $2)
      GROUP BY p.id ORDER BY rank DESC, p.created_at DESC LIMIT $3 OFFSET $4`,
    [storeId, tsquery, limit, offset],
  );
  return { results: rows, total, limit, offset };
}

/**
 * Record one search for analytics — ONLY when the visitor consented
 * (consent=true). consent=false writes no row and returns null; the
 * query text is never stored without consent.
 */
export async function recordSearchAnalytics(client, orgId, { storeId = null, query, resultCount = 0, consent = false } = {}) {
  if (consent !== true) return null;
  if (typeof query !== "string" || query.trim().length < 1 || query.trim().length > 200) {
    throw searchError("search_bad_query", "query must be 1–200 characters");
  }
  if (!Number.isInteger(resultCount) || resultCount < 0) {
    throw searchError("search_bad_result_count", "resultCount must be a non-negative integer");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO reliability_search_analytics (org_id, store_id, query, result_count, consent)
     VALUES ($1, $2, $3, $4, true)
     RETURNING id, org_id, store_id, query, result_count, consent, searched_at::text AS searched_at`,
    [orgId, storeId, query.trim(), resultCount],
  );
  return toAnalyticsRow(row);
}

function toAnalyticsRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    query: row.query,
    resultCount: row.result_count,
    consent: row.consent,
    searchedAt: row.searched_at,
  };
}

/** Recent consented search facts, newest first. */
export async function listSearchAnalytics(client, orgId, { storeId = null, limit = 50 } = {}) {
  const perPage = Math.min(200, Math.max(1, Number.isInteger(limit) ? limit : 50));
  const { rows } = await client.query(
    `SELECT id, org_id, store_id, query, result_count, consent, searched_at::text AS searched_at
       FROM reliability_search_analytics
      WHERE org_id = $1 AND ($2::uuid IS NULL OR store_id = $2)
      ORDER BY searched_at DESC LIMIT $3`,
    [orgId, storeId, perPage],
  );
  return rows.map(toAnalyticsRow);
}
