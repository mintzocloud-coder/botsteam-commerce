// @botsteam-commerce/commerce-core — Wave 0065, BI Wave 2:
// Market-expansion ranking (Blueprint §49/§51/§52).
//
// Cross-country ranking that REUSES evaluateProductMarket
// (strategy.mjs) — one call per candidate country, ranked by its
// score. There is NO second scorer here: the ranking score of a
// country is the recommended model's expected contribution per
// unit from that evaluation, and the ranking order is asserted
// to match the scorer's order (a country whose evaluation
// recommends nothing cannot be scored — it is skipped with the
// named reason `no_applicable_model`, never scored zero).
//
// Candidate countries come from a NAMED, real list — never a
// hardcoded world list presented as supported:
//   the store's default_country + the countries in its
//   shipping_rules + the countries in its tax_rules.
// A country with no rule anywhere is not a candidate at all.
//
// Entry checklist per market — every item a REAL check, never a
// claim:
//   payment  — an ACTIVE store_psp_configs row exists for the
//     store. HONEST LIMIT: the only wired PSP is the test
//     provider (@botsteam-commerce/psp), which publishes NO
//     per-country support list, so this is a STORE-level check —
//     country-specific payment eligibility is unknown, not
//     claimed. The readiness record says so.
//   shipping — a shipping_rules row exists for (store, country).
//   tax      — a tax_rules row exists for (store, country).
//   policy   — all four store_policies kinds (privacy, returns,
//     shipping, terms) are `published` for the store (the same
//     definition the multi-store QA check uses).
//   supplier — at least one supplier has a VERIFIED create_order
//     capability (verified_sandbox / verified_live) whose scope
//     covers the country — an empty scope list means no
//     restriction was recorded (the same rule requireCapability
//     applies), so it counts as covering.
// readiness.ready is true only when all five pass.
//
// Ranking is per product: evaluateProductMarket is a per-product
// scorer, so rankMarkets requires a productId. An org-wide
// (product_id NULL) ranking is NOT produced — there is no
// product-free scorer to reuse, and ranking the org on an
// arbitrary product would mislabel the row. That is the honest
// gap, recorded in the return value, not silently papered over.
//
// Never BEGIN/COMMITs — the caller owns the transaction. Money is
// integer minor units.

import { evaluateProductMarket } from "./strategy.mjs";
import { listSuppliers, listSupplierCapabilities } from "./supplier-capabilities.mjs";

export const MARKET_POLICY_KINDS = ["privacy", "returns", "shipping", "terms"];
export const MARKET_CHECKLIST_KEYS = ["payment", "shipping", "tax", "policy", "supplier"];
export const PAYMENT_COUNTRY_NOTE =
  "Payment eligibility is store-level, not country-specific: the test PSP publishes no per-country support list, so whether the PSP serves this country is unknown, not claimed.";

function marketError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    throw marketError("invalid_date", "date must be a YYYY-MM-DD calendar date");
  }
  return date;
}

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function normalizeRanking(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    productId: row.product_id,
    rankingDate: String(row.ranking_date).slice(0, 10),
    country: row.country,
    score: Number(row.score),
    readiness: row.readiness ?? {},
    checklist: row.checklist ?? {},
    rank: Number(row.rank),
    createdAt: row.created_at,
  };
}

async function candidateCountries(client, storeId) {
  const { rows: [store] } = await client.query(
    "SELECT default_country FROM stores WHERE id = $1",
    [storeId],
  );
  const { rows: shipping } = await client.query(
    "SELECT DISTINCT country FROM shipping_rules WHERE store_id = $1",
    [storeId],
  );
  const { rows: tax } = await client.query(
    "SELECT DISTINCT country FROM tax_rules WHERE store_id = $1",
    [storeId],
  );
  const countries = new Set();
  if (store?.default_country) countries.add(store.default_country);
  for (const row of [...shipping, ...tax]) countries.add(row.country);
  return [...countries].sort();
}

async function checkPayment(client, orgId, storeId) {
  const { rows: [config] } = await client.query(
    "SELECT provider, mode FROM store_psp_configs WHERE store_id = $1 AND status = 'active' ORDER BY provider LIMIT 1",
    [storeId],
  );
  void orgId;
  if (!config) return { pass: false, evidence: { reason: "no_active_psp_config" } };
  return { pass: true, evidence: { provider: config.provider, mode: config.mode, note: PAYMENT_COUNTRY_NOTE } };
}

async function checkRuleExists(client, storeId, table, country) {
  const { rows: [row] } = await client.query(
    `SELECT id FROM ${table} WHERE store_id = $1 AND country = $2 LIMIT 1`,
    [storeId, country],
  );
  return row
    ? { pass: true, evidence: { ruleId: row.id } }
    : { pass: false, evidence: { reason: `no_${table}_row_for_country` } };
}

async function checkPolicyPublished(client, storeId) {
  const { rows } = await client.query(
    "SELECT kind, status FROM store_policies WHERE store_id = $1",
    [storeId],
  );
  const published = new Set(rows.filter((r) => r.status === "published").map((r) => r.kind));
  const unpublished = MARKET_POLICY_KINDS.filter((kind) => !published.has(kind));
  return unpublished.length === 0
    ? { pass: true, evidence: { kinds: MARKET_POLICY_KINDS } }
    : { pass: false, evidence: { reason: "not_all_policies_published", unpublished } };
}

async function checkSupplierShipsThere(client, orgId, country) {
  const suppliers = await listSuppliers(client, orgId);
  const covering = [];
  for (const supplier of suppliers) {
    const capabilities = await listSupplierCapabilities(client, orgId, supplier.id);
    const createOrder = capabilities.find((c) => c.capability === "create_order");
    if (!createOrder || !["verified_sandbox", "verified_live"].includes(createOrder.status)) continue;
    const countries = createOrder.scope?.countries ?? [];
    // requireCapability's rule: an empty scope list means no
    // restriction was recorded, so it covers every country.
    if (countries.length === 0 || countries.includes(country)) {
      covering.push({ supplierId: supplier.id, name: supplier.name, status: createOrder.status, scopeCountries: countries });
    }
  }
  return covering.length > 0
    ? { pass: true, evidence: { suppliers: covering } }
    : { pass: false, evidence: { reason: "no_verified_supplier_ships_there" } };
}

/**
 * Rank candidate markets for one product on one day. Calls
 * evaluateProductMarket once per candidate country and ranks by
 * its recommended-model contribution (descending, ties by
 * country ascending). Countries with no applicable model are
 * skipped, never scored zero.
 */
export async function rankMarkets(client, orgId, { storeId, productId, date }) {
  validateDate(date);
  if (!storeId) throw marketError("invalid_store", "storeId is required");
  if (!productId) {
    throw marketError(
      "market_ranking_needs_product",
      "market ranking is per product — evaluateProductMarket is a per-product scorer, so an org-wide (product-less) ranking cannot be produced from a real score",
    );
  }
  const { rows: [store] } = await client.query("SELECT id FROM stores WHERE id = $1 AND org_id = $2", [storeId, orgId]);
  if (!store) throw marketError("invalid_store", "no such store in this org");
  const { rows: [product] } = await client.query(
    "SELECT id FROM products WHERE id = $1 AND store_id = $2",
    [productId, storeId],
  );
  if (!product) throw marketError("product_not_found", "no such product in this store");

  const countries = await candidateCountries(client, storeId);
  const payment = await checkPayment(client, orgId, storeId);
  const policy = await checkPolicyPublished(client, storeId);
  const scored = [];
  const skipped = [];
  for (const country of countries) {
    const { recommended, scores } = await evaluateProductMarket(client, orgId, { storeId, productId, country });
    const recommendedScore = scores.find((s) => s.model === recommended);
    if (!recommended || !recommendedScore || recommendedScore.expectedContributionMinor === null) {
      skipped.push({
        country,
        reason: "no_applicable_model",
        detail: "evaluateProductMarket recommended no selling model for this product in this country",
        bindingConstraints: Object.fromEntries(scores.map((s) => [s.model, s.bindingConstraint ?? null])),
      });
      continue;
    }
    const shipping = await checkRuleExists(client, storeId, "shipping_rules", country);
    const tax = await checkRuleExists(client, storeId, "tax_rules", country);
    const supplier = await checkSupplierShipsThere(client, orgId, country);
    const checklist = { payment, shipping, tax, policy, supplier };
    const checksPassed = MARKET_CHECKLIST_KEYS.filter((key) => checklist[key].pass).length;
    scored.push({
      country,
      score: recommendedScore.expectedContributionMinor,
      recommendedModel: recommended,
      checklist,
      readiness: {
        ready: checksPassed === MARKET_CHECKLIST_KEYS.length,
        recommendedModel: recommended,
        score: recommendedScore.expectedContributionMinor,
        checksPassed,
        checksTotal: MARKET_CHECKLIST_KEYS.length,
        note: PAYMENT_COUNTRY_NOTE,
      },
    });
  }
  scored.sort((a, b) => b.score - a.score || a.country.localeCompare(b.country));
  const rankings = [];
  for (const [index, entry] of scored.entries()) {
    const rank = index + 1;
    const { rows: [row] } = await client.query(
      `INSERT INTO bi_market_rankings (org_id, product_id, ranking_date, country, score, readiness, checklist, rank)
       VALUES ($1, $2, $3::date, $4, $5, $6::jsonb, $7::jsonb, $8)
       ON CONFLICT (org_id, product_id, ranking_date, country)
       DO UPDATE SET score = EXCLUDED.score, readiness = EXCLUDED.readiness,
                     checklist = EXCLUDED.checklist, rank = EXCLUDED.rank
       RETURNING *`,
      [orgId, productId, date, entry.country, entry.score,
       JSON.stringify(entry.readiness), JSON.stringify(entry.checklist), rank],
    );
    rankings.push(normalizeRanking(row));
  }
  return { date, storeId, productId, candidates: countries, rankings, skipped };
}

/**
 * Scheduler job function (coordinator registers as
 * `market_ranking_recompute`): rank markets for every active
 * product of every store in the org (or the single product /
 * store when given). Each country evaluation writes a
 * strategy_evaluations row + a prediction — that is the cost of
 * reusing the scorer instead of building a second one.
 */
export async function recomputeMarketRankings(client, orgId, { date = todayStr(), productId = null, storeId = null } = {}) {
  validateDate(date);
  const ranked = [];
  const skipped = [];
  if (productId) {
    const { rows: [product] } = await client.query(
      "SELECT id, store_id FROM products WHERE id = $1",
      [productId],
    );
    if (!product) throw marketError("product_not_found", "no such product");
    const targetStoreId = storeId ?? product.store_id;
    const result = await rankMarkets(client, orgId, { storeId: targetStoreId, productId, date });
    ranked.push(...result.rankings);
    skipped.push(...result.skipped);
    return { date, products: 1, rankingCount: ranked.length, skippedCount: skipped.length, rankings: ranked, skippedRows: skipped };
  }
  const params = [orgId];
  let storeWhere = "org_id = $1";
  if (storeId !== null) {
    params.push(storeId);
    storeWhere += ` AND id = $${params.length}`;
  }
  const { rows: stores } = await client.query(
    `SELECT id FROM stores WHERE ${storeWhere} ORDER BY created_at`,
    params,
  );
  let products = 0;
  for (const store of stores) {
    const { rows: storeProducts } = await client.query(
      "SELECT id FROM products WHERE store_id = $1 AND status = 'active' ORDER BY created_at",
      [store.id],
    );
    for (const product of storeProducts) {
      products += 1;
      const result = await rankMarkets(client, orgId, { storeId: store.id, productId: product.id, date });
      ranked.push(...result.rankings);
      skipped.push(...result.skipped);
    }
  }
  return { date, products, rankingCount: ranked.length, skippedCount: skipped.length, rankings: ranked, skippedRows: skipped };
}

/** Stored rankings, newest first — for the admin page. */
export async function listMarketRankings(client, orgId, { productId = null, rankingDate = null, limit = 100 } = {}) {
  if (rankingDate !== null) validateDate(rankingDate);
  if (!Number.isInteger(limit) || limit < 1) throw marketError("invalid_limit", "limit must be an integer >= 1");
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (productId !== null) { params.push(productId); conditions.push(`product_id = $${params.length}`); }
  if (rankingDate !== null) { params.push(rankingDate); conditions.push(`ranking_date = $${params.length}::date`); }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM bi_market_rankings WHERE ${conditions.join(" AND ")}
      ORDER BY ranking_date DESC, rank ASC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeRanking);
}
