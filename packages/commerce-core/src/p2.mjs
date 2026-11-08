// @botsteam-commerce/commerce-core — Enterprise P2: Autonomous Brand
// Builder, Supplier Quality Intelligence, AI Profit Allocation Engine,
// Commerce Simulation Lab (named scenarios on the Twin's shared
// infrastructure), White-Label SaaS Engine.
//
// Honesty rules, carried from P0/P1:
// - A finding is a finding, never a silent rewrite. The Brand Builder
//   opens inconsistencies as fixable items; it never rewrites a store,
//   a theme or a locale itself. A human dismissal stands — a re-check
//   never re-opens a dismissed finding.
// - Quality comes from real rows only: on-time from fulfillments
//   against the supplier offer's lead time, defects from returns,
//   refunds from succeeded refunds, all attributed to the suppliers
//   who actually fulfilled the order. A metric with no data is null,
//   never zero. Below threshold the supplier loses its verified
//   create_order capability for new orders until a review
//   re-verifies it — the review is a human decision, not an
//   automatic recovery.
// - Profit allocation distributes a budget by expected value per
//   rupee. Sourced opportunities derive their numbers from the
//   source (a demand forecast's units x per-unit contribution
//   against its cash requirement; a strategy score's per-unit
//   contribution x typical quantity against its CAC). An allocation
//   is a recommendation + a plan; the owner approves before anything
//   executes, and execution records a prediction so the learning
//   loop can grade it. The margin floor bounds every funded
//   opportunity — an unknown floor excludes it, never assumed.
// - The Lab shares the Twin's engine (runSimulation): one
//   simulation system, two uses. A scenario only names the kind,
//   the inputs and the last run.
// - White-label provisioning builds a merchant's org + brand +
//   store + theme + brand kit + limits and records a billing hook.
//   No money moves here; billing events are hooks, not charges.
//   Turning the SaaS on commercially is a separate decision.
// Money is always integer minor units. Module functions never
// BEGIN/COMMIT — the caller owns the transaction.

import { randomUUID } from "node:crypto";
import { walkMachine } from "./ai-manager.mjs";
import { getVariantFloor } from "./b2b.mjs";
import { walkCapability } from "./supplier-capabilities.mjs";
import { cashRequirementForForecast, listCompetitors, pickCreativeWinner } from "./p1.mjs";
import { getStrategyEvaluation } from "./strategy.mjs";
import { runSimulation, SIMULATION_KINDS, getSimulation } from "./ai-twin.mjs";
import { recordPrediction, recordActual } from "./ai-evaluation.mjs";
import { createBrandKit, saveLibraryTheme, applyThemeToStore } from "./multi-store.mjs";

export const P2_QUALITY_WINDOW_DAYS = 90;
export const P2_QUALITY_ON_TIME_MIN_BPS = 9000;
export const P2_QUALITY_DEFECT_MAX_BPS = 500;
export const P2_QUALITY_REFUND_MAX_BPS = 1000;
export const P2_QUALITY_WATCH_ON_TIME_BPS = 9500;
export const P2_QUALITY_WATCH_DEFECT_BPS = 200;
export const P2_QUALITY_WATCH_REFUND_BPS = 500;

export const P2_TENANT_PLANS = {
  starter: { maxStores: 1, maxProducts: 100, maxOrdersMonth: 100, maxApiKeys: 5, maxApiCallsDay: 10000 },
  growth: { maxStores: 5, maxProducts: 1000, maxOrdersMonth: 1000, maxApiKeys: 20, maxApiCallsDay: 100000 },
  scale: { maxStores: 25, maxProducts: 10000, maxOrdersMonth: 10000, maxApiKeys: 100, maxApiCallsDay: 1000000 },
};

export const P2_BRAND_CHECK_KINDS = [
  "brand_kit_missing",
  "brand_kit_draft",
  "brand_story_empty",
  "theme_missing",
  "locale_untranslated",
  "competitor_positioning_missing",
];

export const P2_BILLING_EVENTS = [
  "tenant_provisioned",
  "plan_changed",
  "limit_hit",
  "tenant_suspended",
  "tenant_cancelled",
  // Wave 0064: SaaS subscription/invoice lifecycle (the DB CHECK in
  // migration 0064 admits these; the record tables stay authoritative).
  "subscription_created",
  "subscription_activated",
  "subscription_past_due",
  "subscription_cancelled",
  "trial_expired",
  "invoice_created",
  "invoice_issued",
  "invoice_paid",
];

const PAID_ORDER_STATUSES = ["paid", "processing", "fulfilled", "delivered", "refunded", "partially_refunded"];

function p2Error(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function getRow(client, table, orgId, id, label) {
  const { rows: [row] } = await client.query(`SELECT * FROM ${table} WHERE id = $1`, [id]);
  if (!row || row.org_id !== orgId) throw p2Error(`${label}_not_found`, `no such ${label.replace(/_/g, " ")}`);
  return row;
}

async function assertOrgStore(client, orgId, storeId) {
  const { rows: [row] } = await client.query("SELECT id FROM stores WHERE id = $1 AND org_id = $2", [storeId, orgId]);
  if (!row) throw p2Error("store_not_found", "no such store in this org");
  return row;
}

async function assertOwnerMember(client, orgId, memberId) {
  const { rows: [row] } = await client.query(
    "SELECT id, role FROM organization_members WHERE org_id = $1 AND id = $2",
    [orgId, memberId],
  );
  if (!row || row.role !== "owner") throw p2Error("p2_owner_approval_required", "only an owner member can approve this");
  return row;
}

function isKnownInt(v) {
  return typeof v === "number" && Number.isInteger(v);
}

// --- Brand Builder -------------------------------------------------------

async function loadBrandFacts(client, orgId, storeId) {
  const { rows: [store] } = await client.query("SELECT * FROM stores WHERE id = $1", [storeId]);
  const { rows: [kit] } = await client.query(
    "SELECT * FROM store_brand_kits WHERE store_id = $1 ORDER BY created_at DESC LIMIT 1",
    [storeId],
  );
  const { rows: [theme] } = await client.query(
    "SELECT * FROM store_theme_assignments WHERE store_id = $1",
    [storeId],
  );
  const coverage = await getBrandCoverage(client, orgId, storeId);
  const competitors = await listCompetitors(client, orgId, storeId);
  return { store, kit: kit ?? null, theme: theme ?? null, coverage, competitors };
}

export async function getBrandCoverage(client, orgId, storeId) {
  await assertOrgStore(client, orgId, storeId);
  const { rows: locales } = await client.query(
    "SELECT locale, is_default FROM store_locales WHERE store_id = $1 ORDER BY locale",
    [storeId],
  );
  // The translatable surface is the catalog itself: every product
  // name and every store page title. A locale counts as translated
  // for a subject when that subject has at least one
  // approved/published translation in the locale.
  const { rows: [keys] } = await client.query(
    `SELECT (SELECT COUNT(*)::int FROM products WHERE store_id = $1)
            + (SELECT COUNT(*)::int FROM store_pages WHERE store_id = $1) AS n`,
    [storeId],
  );
  const coverage = [];
  for (const loc of locales.filter((l) => !l.is_default)) {
    const { rows: [done] } = await client.query(
      `SELECT COUNT(DISTINCT subject_id)::int AS n FROM translations
        WHERE store_id = $1 AND locale = $2 AND status IN ('approved', 'published')`,
      [storeId, loc.locale],
    );
    coverage.push({
      locale: loc.locale,
      keys: keys.n,
      translated: done.n,
      coverageBps: keys.n > 0 ? Math.round((done.n * 10000) / keys.n) : null,
    });
  }
  return coverage;
}

function brandFailures(facts) {
  const failures = [];
  if (!facts.kit) {
    failures.push({ kind: "brand_kit_missing", detail: { message: "no brand kit exists for this store" } });
  } else {
    if (facts.kit.status === "draft") {
      failures.push({ kind: "brand_kit_draft", detail: { kitId: facts.kit.id, message: "the latest brand kit is still a draft, never approved" } });
    }
    if (typeof facts.kit.story !== "string" || facts.kit.story.trim().length === 0) {
      failures.push({ kind: "brand_story_empty", detail: { kitId: facts.kit.id, message: "the brand kit has no story (A+ content)" } });
    }
  }
  if (!facts.theme) {
    failures.push({ kind: "theme_missing", detail: { message: "no theme is applied to this store" } });
  }
  for (const c of facts.coverage) {
    if (c.keys > 0 && c.translated === 0) {
      failures.push({
        kind: "locale_untranslated",
        detail: { locale: c.locale, keys: c.keys, translated: 0, message: `locale ${c.locale} is enabled but nothing is translated into it` },
      });
    }
  }
  if (facts.competitors.length === 0) {
    failures.push({ kind: "competitor_positioning_missing", detail: { message: "no competitor is recorded for this store, so positioning is unmeasured" } });
  }
  return failures;
}

export async function runBrandChecks(client, orgId, storeId) {
  await assertOrgStore(client, orgId, storeId);
  const facts = await loadBrandFacts(client, orgId, storeId);
  const failures = brandFailures(facts);
  const failingKinds = new Set(failures.map((f) => f.kind));
  const { rows: existing } = await client.query(
    "SELECT * FROM p2_brand_checks WHERE org_id = $1 AND store_id = $2",
    [orgId, storeId],
  );
  const byKind = new Map(existing.map((r) => [r.kind, r]));
  const opened = [];
  const closed = [];
  for (const failure of failures) {
    const row = byKind.get(failure.kind);
    if (!row) {
      const { rows: [created] } = await client.query(
        `INSERT INTO p2_brand_checks (org_id, store_id, kind, status, detail) VALUES ($1, $2, $3, 'open', $4::jsonb) RETURNING *`,
        [orgId, storeId, failure.kind, JSON.stringify(failure.detail)],
      );
      opened.push(created);
    } else if (row.status === "dismissed") {
      // A human dismissal stands: the re-check never re-opens it.
      // (It is reported in keptDismissed below.)
    } else if (row.status === "fixed") {
      // The condition regressed: the finding opens again.
      const { rows: [reopened] } = await client.query(
        `UPDATE p2_brand_checks SET status = 'open', detail = $1::jsonb, updated_at = now() WHERE id = $2 RETURNING *`,
        [JSON.stringify(failure.detail), row.id],
      );
      opened.push(reopened);
    } else {
      await client.query(
        "UPDATE p2_brand_checks SET detail = $1::jsonb, updated_at = now() WHERE id = $2",
        [JSON.stringify(failure.detail), row.id],
      );
      opened.push({ ...row, detail: failure.detail });
    }
  }
  for (const row of existing) {
    if (!failingKinds.has(row.kind) && (row.status === "open" || row.status === "acknowledged")) {
      await walkMachine(client, "p2_brand_checks", "p2_brand_checks", row.id, "fixed");
      closed.push({ ...row, status: "fixed" });
    }
  }
  // A dismissal stands whether the condition still fails or has
  // since cleared: the run never touches a dismissed row.
  const keptDismissed = existing.filter((r) => r.status === "dismissed");
  const { rows: open } = await client.query(
    "SELECT * FROM p2_brand_checks WHERE org_id = $1 AND store_id = $2 AND status IN ('open', 'acknowledged') ORDER BY kind",
    [orgId, storeId],
  );
  return { storeId, open, opened, closed, keptDismissed, coverage: facts.coverage };
}

export async function listBrandChecks(client, orgId, storeId, { status = null } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const params = [orgId, storeId];
  let sql = "SELECT * FROM p2_brand_checks WHERE org_id = $1 AND store_id = $2";
  if (status) {
    sql += " AND status = $3";
    params.push(status);
  }
  sql += " ORDER BY kind";
  const { rows } = await client.query(sql, params);
  return rows;
}

export async function acknowledgeBrandCheck(client, orgId, checkId) {
  const row = await getRow(client, "p2_brand_checks", orgId, checkId, "brand_check");
  await walkMachine(client, "p2_brand_checks", "p2_brand_checks", row.id, "acknowledged");
  return { ...row, status: "acknowledged" };
}

export async function dismissBrandCheck(client, orgId, checkId) {
  const row = await getRow(client, "p2_brand_checks", orgId, checkId, "brand_check");
  await walkMachine(client, "p2_brand_checks", "p2_brand_checks", row.id, "dismissed");
  return { ...row, status: "dismissed" };
}

// --- Supplier Quality Intelligence ---------------------------------------

export async function computeSupplierQuality(client, orgId, { supplierId, windowDays = P2_QUALITY_WINDOW_DAYS, now = new Date() } = {}) {
  const { rows: [supplier] } = await client.query("SELECT id FROM suppliers WHERE id = $1 AND org_id = $2", [supplierId, orgId]);
  if (!supplier) throw p2Error("supplier_not_found", "no such supplier in this org");
  if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > 365) {
    throw p2Error("p2_quality_bad_window", "window must be 1-365 days");
  }
  const since = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000);
  // On-time: one row per delivered purchase (latest delivery wins),
  // expected = purchased + the slowest lead among the order's lines
  // from this supplier. A purchase with no lead on file is unknown,
  // excluded from the rate and counted nowhere.
  const { rows: delivered } = await client.query(
    `SELECT sp.id AS purchase_id, sp.created_at AS purchased_at, MAX(f.delivered_at) AS delivered_at,
            (SELECT MAX(o.lead_time_days) FROM merchant_order_lines l
              JOIN supplier_offers o ON o.variant_id = l.variant_id
              JOIN supplier_products sprod ON sprod.id = o.supplier_product_id
              WHERE l.order_id = sp.order_id AND sprod.supplier_id = sp.supplier_id AND o.lead_time_days IS NOT NULL) AS lead_days
     FROM fulfillments f JOIN supplier_purchases sp ON sp.id = f.supplier_purchase_id
     WHERE sp.supplier_id = $1 AND f.status = 'delivered' AND f.delivered_at >= $2 AND f.delivered_at <= $3
     GROUP BY sp.id, sp.created_at, sp.order_id`,
    [supplierId, since.toISOString(), now.toISOString()],
  );
  const known = delivered.filter((d) => d.lead_days !== null && d.lead_days !== undefined);
  const onTime = known.filter((d) => {
    const expected = new Date(d.purchased_at).getTime() + Number(d.lead_days) * 24 * 60 * 60 * 1000;
    return new Date(d.delivered_at).getTime() <= expected;
  }).length;
  const onTimeBps = known.length > 0 ? Math.round((onTime * 10000) / known.length) : null;
  // Defects: distinct return requests on orders this supplier
  // fulfilled, over delivered purchases in the window.
  const { rows: [ret] } = await client.query(
    `SELECT COUNT(DISTINCT rr.id)::int AS n FROM return_requests rr
     WHERE rr.order_id IN (SELECT order_id FROM supplier_purchases WHERE supplier_id = $1)
       AND rr.created_at >= $2 AND rr.created_at <= $3`,
    [supplierId, since.toISOString(), now.toISOString()],
  );
  const defectBps = delivered.length > 0 ? Math.round((ret.n * 10000) / delivered.length) : null;
  // Refunds: succeeded refunds over paid order totals, same attribution.
  const { rows: [ref] } = await client.query(
    `SELECT COALESCE(SUM(r.amount_minor), 0)::int AS refunded,
            COALESCE((SELECT SUM(mo.total_minor) FROM merchant_orders mo
              WHERE mo.id IN (SELECT order_id FROM supplier_purchases WHERE supplier_id = $1)
                AND mo.status = ANY($4::text[]) AND mo.created_at >= $2 AND mo.created_at <= $3), 0)::int AS paid
     FROM refunds r
     WHERE r.order_id IN (SELECT order_id FROM supplier_purchases WHERE supplier_id = $1)
       AND r.status = 'succeeded' AND r.created_at >= $2 AND r.created_at <= $3`,
    [supplierId, since.toISOString(), now.toISOString(), PAID_ORDER_STATUSES],
  );
  const refundBps = ref.paid > 0 ? Math.round((ref.refunded * 10000) / ref.paid) : null;
  // Thresholds: below any floor -> suspended; near a floor -> watch.
  let status = "good";
  const breached = [];
  if (onTimeBps !== null && onTimeBps < P2_QUALITY_ON_TIME_MIN_BPS) breached.push(`on-time ${onTimeBps} bps < ${P2_QUALITY_ON_TIME_MIN_BPS}`);
  if (defectBps !== null && defectBps > P2_QUALITY_DEFECT_MAX_BPS) breached.push(`defect ${defectBps} bps > ${P2_QUALITY_DEFECT_MAX_BPS}`);
  if (refundBps !== null && refundBps > P2_QUALITY_REFUND_MAX_BPS) breached.push(`refund ${refundBps} bps > ${P2_QUALITY_REFUND_MAX_BPS}`);
  if (breached.length > 0) {
    status = "suspended";
  } else if (
    (onTimeBps !== null && onTimeBps < P2_QUALITY_WATCH_ON_TIME_BPS) ||
    (defectBps !== null && defectBps > P2_QUALITY_WATCH_DEFECT_BPS) ||
    (refundBps !== null && refundBps > P2_QUALITY_WATCH_REFUND_BPS)
  ) {
    status = "watch";
  }
  const suspendedReason = breached.length > 0 ? breached.join("; ") : null;
  const { rows: [existing] } = await client.query(
    "SELECT * FROM p2_supplier_quality WHERE org_id = $1 AND supplier_id = $2",
    [orgId, supplierId],
  );
  let row;
  let suspendedCapability = false;
  if (!existing) {
    const { rows: [created] } = await client.query(
      `INSERT INTO p2_supplier_quality (org_id, supplier_id, window_days, on_time_bps, defect_bps, refund_bps,
         delivered_orders, returns_count, refunded_minor, paid_minor, status, suspended_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
      [orgId, supplierId, windowDays, onTimeBps, defectBps, refundBps, delivered.length, ret.n, ref.refunded, ref.paid, status, suspendedReason],
    );
    row = created;
  } else if (existing.status === "suspended") {
    // A suspended supplier stays suspended until a review, even when
    // the fresh metrics recovered. The numbers update; the gate does not.
    const { rows: [updated] } = await client.query(
      `UPDATE p2_supplier_quality SET window_days = $1, on_time_bps = $2, defect_bps = $3, refund_bps = $4,
         delivered_orders = $5, returns_count = $6, refunded_minor = $7, paid_minor = $8, updated_at = now()
       WHERE id = $9 RETURNING *`,
      [windowDays, onTimeBps, defectBps, refundBps, delivered.length, ret.n, ref.refunded, ref.paid, existing.id],
    );
    row = updated;
    status = "suspended";
  } else {
    const { rows: [updated] } = await client.query(
      `UPDATE p2_supplier_quality SET window_days = $1, on_time_bps = $2, defect_bps = $3, refund_bps = $4,
         delivered_orders = $5, returns_count = $6, refunded_minor = $7, paid_minor = $8,
         suspended_reason = $9, updated_at = now() WHERE id = $10 RETURNING *`,
      [windowDays, onTimeBps, defectBps, refundBps, delivered.length, ret.n, ref.refunded, ref.paid, suspendedReason, existing.id],
    );
    if (updated.status !== status) {
      await walkMachine(client, "p2_supplier_quality", "p2_supplier_quality", updated.id, status);
      updated.status = status;
    }
    row = updated;
  }
  if (row.status === "suspended" && status === "suspended") {
    // Lose the verified create_order capability for new orders.
    const { rows: [cap] } = await client.query(
      "SELECT status FROM supplier_capabilities WHERE org_id = $1 AND supplier_id = $2 AND capability = 'create_order'",
      [orgId, supplierId],
    );
    const current = cap?.status ?? "unverified";
    if (current !== "failed") {
      await walkCapability(client, orgId, { supplierId, capability: "create_order", to: "failed", proof: `quality:${row.id}` });
      suspendedCapability = true;
    }
  }
  return { ...row, suspendedCapability };
}

export async function reviewSupplierQuality(client, orgId, { qualityId, memberId, decision }) {
  if (!["reinstate", "keep_suspended"].includes(decision)) {
    throw p2Error("p2_quality_bad_decision", "decision must be reinstate or keep_suspended");
  }
  await assertOwnerMember(client, orgId, memberId);
  const row = await getRow(client, "p2_supplier_quality", orgId, qualityId, "supplier_quality");
  if (decision === "reinstate") {
    if (row.status !== "suspended") throw p2Error("p2_quality_not_suspended", "only a suspended supplier can be reinstated");
    await walkMachine(client, "p2_supplier_quality", "p2_supplier_quality", row.id, "good");
    const { rows: [cap] } = await client.query(
      "SELECT status FROM supplier_capabilities WHERE org_id = $1 AND supplier_id = $2 AND capability = 'create_order'",
      [orgId, row.supplier_id],
    );
    if (cap?.status === "failed") {
      await walkCapability(client, orgId, { supplierId: row.supplier_id, capability: "create_order", to: "verified_sandbox", proof: "quality review passed" });
    }
    await client.query(
      "UPDATE p2_supplier_quality SET suspended_reason = NULL, reviewed_by = $1, reviewed_at = now(), updated_at = now() WHERE id = $2",
      [memberId, row.id],
    );
    return { ...row, status: "good", reviewedBy: memberId };
  }
  await client.query(
    "UPDATE p2_supplier_quality SET reviewed_by = $1, reviewed_at = now(), updated_at = now() WHERE id = $2",
    [memberId, row.id],
  );
  return { ...row, reviewedBy: memberId };
}

export async function listSupplierQuality(client, orgId, { status = null } = {}) {
  const params = [orgId];
  let sql = "SELECT * FROM p2_supplier_quality WHERE org_id = $1";
  if (status) {
    sql += " AND status = $2";
    params.push(status);
  }
  sql += " ORDER BY created_at DESC";
  const { rows } = await client.query(sql, params);
  return rows;
}

// --- AI Profit Allocation Engine -----------------------------------------

async function floorCheckForVariant(client, orgId, variantId) {
  const { floorPriceMinor, costMinor } = await getVariantFloor(client, orgId, variantId);
  const { rows: [variant] } = await client.query("SELECT price_minor FROM product_variants WHERE id = $1", [variantId]);
  if (!variant) throw p2Error("variant_not_found", "no such variant");
  return { floorPriceMinor, costMinor, priceMinor: Number(variant.price_minor) };
}

export async function createProfitOpportunity(client, orgId, { storeId, sourceType, sourceId = null, name = null, expectedContributionMinor = null, requiredSpendMinor = null, floorOk = false, note = null } = {}) {
  await assertOrgStore(client, orgId, storeId);
  if (!["demand_forecast", "strategy_evaluation", "creative", "manual"].includes(sourceType)) {
    throw p2Error("p2_opportunity_bad_source", "source_type must be demand_forecast, strategy_evaluation, creative or manual");
  }
  let expected = expectedContributionMinor;
  let required = requiredSpendMinor;
  let floorStatus = "unknown";
  let detail = {};
  let finalName = name;
  if (sourceType === "demand_forecast") {
    if (!sourceId) throw p2Error("p2_opportunity_needs_source", "a demand_forecast opportunity needs a forecast id");
    const forecast = await getRow(client, "p1_demand_forecasts", orgId, sourceId, "demand_forecast");
    if (forecast.store_id !== storeId) throw p2Error("p2_opportunity_store_mismatch", "the forecast belongs to another store");
    const { floorPriceMinor, costMinor, priceMinor } = await floorCheckForVariant(client, orgId, forecast.variant_id);
    if (floorPriceMinor === null) throw p2Error("p2_opportunity_floor_unknown", "the variant has no margin floor, so the opportunity cannot be bounded");
    if (priceMinor < floorPriceMinor) throw p2Error("p2_opportunity_below_floor", `the variant price ${priceMinor} is below its floor ${floorPriceMinor}`);
    if (costMinor === null) throw p2Error("p2_opportunity_unknown_cost", "the variant has no primary offer cost, so its contribution is unknown");
    const units = Number(forecast.forecast_units);
    const unitContribution = priceMinor - costMinor;
    expected = Math.round(units * unitContribution);
    const cash = await cashRequirementForForecast(client, orgId, forecast.id);
    if (cash.cashMinor === null) throw p2Error("p2_opportunity_unknown_cost", cash.unknown);
    required = cash.cashMinor;
    if (required <= 0) throw p2Error("p2_opportunity_no_spend", "the forecast needs no cash, so it does not compete for budget");
    floorStatus = "ok";
    finalName = finalName ?? `Demand: ${units} units forecast`;
    detail = { forecastId: forecast.id, variantId: forecast.variant_id, units, unitContributionMinor: unitContribution, cashMinor: required };
  } else if (sourceType === "strategy_evaluation") {
    if (!sourceId) throw p2Error("p2_opportunity_needs_source", "a strategy_evaluation opportunity needs an evaluation id");
    const { evaluation, scores } = await getStrategyEvaluation(client, orgId, sourceId);
    if (evaluation.store_id !== storeId) throw p2Error("p2_opportunity_store_mismatch", "the evaluation belongs to another store");
    // The allocation funds the best model that actually consumes
    // budget (a CAC-bearing model). A model with no acquisition
    // spend — B2B, gifting, affiliate — does not compete for budget,
    // even when it ranks first overall; that is the strategy
    // engine's recommendation, not a budget claim.
    const spendable = scores
      .filter((s) => s.applicable && s.expected_contribution_minor !== null && Number(s.detail?.cacMinor ?? 0) > 0)
      .sort((a, b) => b.expected_contribution_minor - a.expected_contribution_minor);
    const recommended = spendable[0];
    if (!recommended) throw p2Error("p2_opportunity_no_spend", "the evaluation has no applicable model with a known acquisition cost, so nothing here competes for budget");
    if (recommended.typical_quantity === null) {
      throw p2Error("p2_opportunity_unknown_expected", "the selected model has no typical quantity");
    }
    const cacMinor = Number(recommended.detail.cacMinor);
    expected = Number(recommended.expected_contribution_minor) * Number(recommended.typical_quantity);
    required = Math.round(cacMinor * Number(recommended.typical_quantity));
    // The floor is checked on the product's lowest-price active variant.
    const { rows: [cheapest] } = await client.query(
      `SELECT v.id, v.price_minor FROM product_variants v JOIN products p ON p.id = v.product_id
       WHERE p.id = $1 AND v.status = 'active' ORDER BY v.price_minor ASC LIMIT 1`,
      [evaluation.product_id],
    );
    if (!cheapest) throw p2Error("p2_opportunity_no_variant", "the evaluated product has no active variant");
    const { floorPriceMinor } = await floorCheckForVariant(client, orgId, cheapest.id);
    if (floorPriceMinor === null) throw p2Error("p2_opportunity_floor_unknown", "the variant has no margin floor, so the opportunity cannot be bounded");
    if (Number(cheapest.price_minor) < floorPriceMinor) throw p2Error("p2_opportunity_below_floor", `the variant price ${cheapest.price_minor} is below its floor ${floorPriceMinor}`);
    floorStatus = "ok";
    finalName = finalName ?? `Strategy: ${recommended.model} for ${evaluation.product_id.slice(0, 8)}`;
    detail = { evaluationId: evaluation.id, model: recommended.model, cacMinor, typicalQuantity: Number(recommended.typical_quantity), variantId: cheapest.id };
  } else if (sourceType === "creative") {
    if (!sourceId) throw p2Error("p2_opportunity_needs_source", "a creative opportunity needs a creative id");
    const creative = await getRow(client, "p1_creatives", orgId, sourceId, "creative");
    if (creative.store_id !== storeId) throw p2Error("p2_opportunity_store_mismatch", "the creative belongs to another store");
    if (!isKnownInt(expected) || expected < 0 || !isKnownInt(required) || required <= 0) {
      throw p2Error("p2_opportunity_needs_numbers", "a creative opportunity needs an expected contribution and a required spend from the caller");
    }
    if (!floorOk) throw p2Error("p2_opportunity_floor_unknown", "a creative has no variant, so the caller must assert the floor holds");
    const winner = await pickCreativeWinner(client, orgId, creative.id);
    floorStatus = "ok";
    finalName = finalName ?? `Creative: ${creative.name}`;
    detail = { creativeId: creative.id, winner: winner?.winner?.name ?? null, winnerReason: winner?.reason ?? null, floorAssertedBy: "caller" };
  } else {
    if (!isKnownInt(expected) || expected < 0 || !isKnownInt(required) || required <= 0) {
      throw p2Error("p2_opportunity_needs_numbers", "a manual opportunity needs an expected contribution and a required spend");
    }
    if (!floorOk) throw p2Error("p2_opportunity_floor_unknown", "a manual opportunity has no variant, so the caller must assert the floor holds");
    floorStatus = "ok";
    finalName = finalName ?? "Manual opportunity";
    detail = { floorAssertedBy: "caller" };
  }
  if (typeof finalName !== "string" || finalName.trim().length < 1 || finalName.trim().length > 200) {
    throw p2Error("p2_opportunity_bad_name", "an opportunity needs a name of 1-200 characters");
  }
  if (note !== null && typeof note === "string") detail.note = note.slice(0, 500);
  const evBps = Math.round((expected * 10000) / required);
  const { rows: [row] } = await client.query(
    `INSERT INTO p2_profit_opportunities (org_id, store_id, source_type, source_id, name, expected_contribution_minor, required_spend_minor, ev_bps, floor_status, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb) RETURNING *`,
    [orgId, storeId, sourceType, sourceId, finalName.trim(), expected, required, evBps, floorStatus, JSON.stringify(detail)],
  );
  return row;
}

export async function listProfitOpportunities(client, orgId, storeId, { status = null } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const params = [orgId, storeId];
  let sql = "SELECT * FROM p2_profit_opportunities WHERE org_id = $1 AND store_id = $2";
  if (status) {
    sql += " AND status = $3";
    params.push(status);
  }
  sql += " ORDER BY ev_bps DESC NULLS LAST, expected_contribution_minor DESC, created_at ASC";
  const { rows } = await client.query(sql, params);
  return rows;
}

export async function buildProfitPlan(client, orgId, { storeId, availableBudgetMinor, dailyBudgetMinor }) {
  await assertOrgStore(client, orgId, storeId);
  if (!isKnownInt(availableBudgetMinor) || availableBudgetMinor < 0 || !isKnownInt(dailyBudgetMinor) || dailyBudgetMinor < 0) {
    throw p2Error("p2_plan_bad_budget", "available and daily budgets must be integers >= 0");
  }
  const budgetMinor = Math.min(availableBudgetMinor, dailyBudgetMinor);
  const { rows: opportunities } = await client.query(
    `SELECT * FROM p2_profit_opportunities WHERE org_id = $1 AND store_id = $2 AND status = 'open'
       AND floor_status = 'ok' AND ev_bps IS NOT NULL
     ORDER BY ev_bps DESC, expected_contribution_minor DESC, created_at ASC`,
    [orgId, storeId],
  );
  let remaining = budgetMinor;
  const allocations = [];
  const unfunded = [];
  for (const opp of opportunities) {
    const required = Number(opp.required_spend_minor);
    const amount = Math.min(required, remaining);
    if (amount <= 0) {
      unfunded.push({ opportunityId: opp.id, name: opp.name, requiredSpendMinor: required, reason: "budget exhausted" });
      continue;
    }
    const expected = Math.round((Number(opp.expected_contribution_minor) * amount) / required);
    const { rows: [allocation] } = await client.query(
      `INSERT INTO p2_profit_allocations (org_id, store_id, opportunity_id, amount_minor, expected_contribution_minor)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [orgId, storeId, opp.id, amount, expected],
    );
    await client.query("UPDATE p2_profit_opportunities SET status = 'funded', updated_at = now() WHERE id = $1", [opp.id]);
    allocations.push({ ...allocation, opportunityName: opp.name, evBps: Number(opp.ev_bps) });
    remaining -= amount;
  }
  return { storeId, budgetMinor, allocatedMinor: budgetMinor - remaining, allocations, unfunded };
}

export async function listProfitAllocations(client, orgId, storeId, { status = null } = {}) {
  await assertOrgStore(client, orgId, storeId);
  const params = [orgId, storeId];
  let sql = `SELECT a.*, o.name AS opportunity_name, o.ev_bps FROM p2_profit_allocations a
             JOIN p2_profit_opportunities o ON o.id = a.opportunity_id
             WHERE a.org_id = $1 AND a.store_id = $2`;
  if (status) {
    sql += " AND a.status = $3";
    params.push(status);
  }
  sql += " ORDER BY a.created_at DESC";
  const { rows } = await client.query(sql, params);
  return rows;
}

export async function approveProfitAllocation(client, orgId, { allocationId, memberId }) {
  await assertOwnerMember(client, orgId, memberId);
  const row = await getRow(client, "p2_profit_allocations", orgId, allocationId, "profit_allocation");
  await walkMachine(client, "p2_profit_allocations", "p2_profit_allocations", row.id, "approved");
  await client.query("UPDATE p2_profit_allocations SET approved_by = $1, updated_at = now() WHERE id = $2", [memberId, row.id]);
  return { ...row, status: "approved", approvedBy: memberId };
}

export async function rejectProfitAllocation(client, orgId, { allocationId, memberId }) {
  await assertOwnerMember(client, orgId, memberId);
  const row = await getRow(client, "p2_profit_allocations", orgId, allocationId, "profit_allocation");
  await walkMachine(client, "p2_profit_allocations", "p2_profit_allocations", row.id, "rejected");
  await client.query("UPDATE p2_profit_opportunities SET status = 'open', updated_at = now() WHERE id = $1", [row.opportunity_id]);
  return { ...row, status: "rejected" };
}

export async function executeProfitAllocation(client, orgId, { allocationId }) {
  const row = await getRow(client, "p2_profit_allocations", orgId, allocationId, "profit_allocation");
  if (row.status !== "approved") throw p2Error("p2_allocation_not_approved", "only an approved allocation can execute");
  const prediction = await recordPrediction(client, orgId, {
    storeId: row.store_id,
    subjectType: "opportunity",
    subjectId: row.opportunity_id,
    rule: "profit_allocation",
    department: "ai_ceo",
    predicted: { value: Number(row.expected_contribution_minor), unit: "minor" },
    note: `allocation ${row.id} executed for ${row.amount_minor} minor`,
  });
  await walkMachine(client, "p2_profit_allocations", "p2_profit_allocations", row.id, "executed");
  await client.query("UPDATE p2_profit_allocations SET prediction_id = $1, updated_at = now() WHERE id = $2", [prediction.id, row.id]);
  return { ...row, status: "executed", predictionId: prediction.id };
}

export async function gradeProfitAllocation(client, orgId, { allocationId, actualContributionMinor }) {
  const row = await getRow(client, "p2_profit_allocations", orgId, allocationId, "profit_allocation");
  if (!row.prediction_id) throw p2Error("p2_allocation_not_gradable", "this allocation has no prediction to grade (it never executed)");
  if (!isKnownInt(actualContributionMinor)) throw p2Error("p2_allocation_bad_actual", "the actual contribution must be an integer");
  const resolved = await recordActual(client, orgId, row.prediction_id, {
    actual: { value: actualContributionMinor, unit: "minor" },
    note: `allocation ${row.id} realised ${actualContributionMinor} minor`,
  });
  return resolved;
}

// --- Commerce Simulation Lab (named scenarios on the Twin) ---------------

export async function createLabScenario(client, orgId, { storeId = null, name, kind, inputs = {} } = {}) {
  if (storeId) await assertOrgStore(client, orgId, storeId);
  if (!SIMULATION_KINDS.includes(kind)) throw p2Error("p2_lab_bad_kind", `kind must be one of ${SIMULATION_KINDS.join(", ")}`);
  if (typeof name !== "string" || name.trim().length < 1 || name.trim().length > 200) {
    throw p2Error("p2_lab_bad_name", "a scenario needs a name of 1-200 characters");
  }
  if (typeof inputs !== "object" || inputs === null || Array.isArray(inputs)) {
    throw p2Error("p2_lab_bad_inputs", "inputs must be an object");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO p2_lab_scenarios (org_id, store_id, name, kind, inputs) VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING *`,
    [orgId, storeId, name.trim(), kind, JSON.stringify(inputs)],
  );
  return row;
}

export async function runLabScenario(client, orgId, scenarioId) {
  const scenario = await getRow(client, "p2_lab_scenarios", orgId, scenarioId, "lab_scenario");
  const simulation = await runSimulation(client, orgId, {
    kind: scenario.kind,
    name: scenario.name,
    storeId: scenario.store_id,
    inputs: scenario.inputs ?? {},
  });
  await client.query("UPDATE p2_lab_scenarios SET last_simulation_id = $1, updated_at = now() WHERE id = $2", [simulation.id, scenario.id]);
  if (scenario.status === "draft") {
    await walkMachine(client, "p2_lab_scenarios", "p2_lab_scenarios", scenario.id, "active");
    scenario.status = "active";
  }
  return { scenario: { ...scenario, lastSimulationId: simulation.id }, simulation };
}

export async function listLabScenarios(client, orgId, { storeId = null } = {}) {
  const params = [orgId];
  let sql = "SELECT * FROM p2_lab_scenarios WHERE org_id = $1";
  if (storeId) {
    sql += " AND store_id = $2";
    params.push(storeId);
  }
  sql += " ORDER BY created_at DESC";
  const { rows } = await client.query(sql, params);
  return rows;
}

export async function getLabScenario(client, orgId, scenarioId) {
  const scenario = await getRow(client, "p2_lab_scenarios", orgId, scenarioId, "lab_scenario");
  let lastSimulation = null;
  if (scenario.last_simulation_id) lastSimulation = await getSimulation(client, orgId, scenario.last_simulation_id);
  return { scenario, lastSimulation };
}

// --- White-Label SaaS Engine ---------------------------------------------

export async function provisionTenant(client, { slug, name, plan = "starter", palette = null, story = null, currency = "USD", country = "US", provisionedByOrgId = null } = {}) {
  if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) {
    throw p2Error("p2_tenant_bad_slug", "slug must be lowercase letters, digits and hyphens");
  }
  if (typeof name !== "string" || name.trim().length < 1 || name.trim().length > 200) {
    throw p2Error("p2_tenant_bad_name", "a tenant needs a name of 1-200 characters");
  }
  if (!Object.prototype.hasOwnProperty.call(P2_TENANT_PLANS, plan)) {
    throw p2Error("p2_tenant_bad_plan", `plan must be one of ${Object.keys(P2_TENANT_PLANS).join(", ")}`);
  }
  const limits = P2_TENANT_PLANS[plan];
  const newOrgId = randomUUID();
  const previousOrg = (await client.query("SELECT current_setting('app.org_id', true) AS v")).rows[0].v;
  try {
    await client.query("SELECT set_config('app.org_id', $1, true)", [newOrgId]);
    // The slug check cannot be a plain SELECT: organizations is RLS
    // isolated, so under the caller's org the tenant's row is
    // invisible. The unique index is not RLS-filtered, so the
    // insert itself is the check.
    const { rows: [orgRow] } = await client.query(
      "INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (slug) DO NOTHING RETURNING id",
      [newOrgId, slug, name.trim()],
    );
    if (!orgRow) throw p2Error("p2_tenant_slug_taken", `an organization already uses slug ${slug}`);
    const { rows: [brand] } = await client.query(
      "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
      [newOrgId, slug, name.trim()],
    );
    const { rows: [store] } = await client.query(
      `INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, default_locale)
       VALUES ($1, $2, $3, $4, $5, $6, 'en-US') RETURNING id`,
      [newOrgId, brand.id, slug, name.trim(), currency, country],
    );
    const theme = await saveLibraryTheme(client, newOrgId, { name: `${name.trim()} theme`, tokens: palette ?? {} });
    await applyThemeToStore(client, newOrgId, store.id, theme.id);
    const kit = await createBrandKit(client, newOrgId, store.id, {
      names: [name.trim()],
      story: story ?? `${name.trim()} — a store on the platform.`,
      palette: palette ?? {},
      voice: "",
    });
    const { rows: [tenant] } = await client.query(
      "INSERT INTO p2_tenants (org_id, slug, plan, provisioned_by_org_id) VALUES ($1, $2, $3, $4) RETURNING *",
      [newOrgId, slug, plan, provisionedByOrgId],
    );
    await walkMachine(client, "p2_tenants", "p2_tenants", tenant.id, "active");
    await client.query(
      "INSERT INTO p2_tenant_limits (org_id, tenant_id, max_stores, max_products, max_orders_month, max_api_keys, max_api_calls_day) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [newOrgId, tenant.id, limits.maxStores, limits.maxProducts, limits.maxOrdersMonth, limits.maxApiKeys, limits.maxApiCallsDay],
    );
    // Wave 0064 quota gate (saas-billing.mjs, dynamic import: p2
    // and saas-billing would otherwise import each other
    // statically). The first store is already counted, so this is
    // a post-condition with additional 0 — it passes for every
    // plan by construction and only fires on a corrupt limits row.
    // The enforcing store gate for further stores is acceptNiche.
    const { enforceTenantLimit } = await import("./saas-billing.mjs");
    await enforceTenantLimit(client, newOrgId, "stores", { additional: 0 });
    await client.query(
      "INSERT INTO p2_billing_events (org_id, tenant_id, event, payload) VALUES ($1, $2, 'tenant_provisioned', $3::jsonb)",
      [newOrgId, tenant.id, JSON.stringify({ plan, slug })],
    );
    return { tenant: { ...tenant, status: "active" }, orgId: newOrgId, brandId: brand.id, storeId: store.id, themeId: theme.id, kitId: kit.id };
  } finally {
    await client.query("SELECT set_config('app.org_id', $1, true)", [previousOrg || ""]);
  }
}

export async function getTenant(client, orgId, tenantId) {
  return getRow(client, "p2_tenants", orgId, tenantId, "tenant");
}

export async function listTenants(client, orgId) {
  const { rows } = await client.query("SELECT * FROM p2_tenants WHERE org_id = $1 ORDER BY created_at DESC", [orgId]);
  return rows;
}

export async function listProvisionedTenants(client, orgId) {
  const { rows } = await client.query("SELECT * FROM p2_tenants WHERE provisioned_by_org_id = $1 ORDER BY created_at DESC", [orgId]);
  return rows;
}

export async function checkTenantLimit(client, orgId, { kind }) {
  if (!["stores", "products", "orders_month"].includes(kind)) {
    throw p2Error("p2_tenant_bad_limit_kind", "kind must be stores, products or orders_month");
  }
  const { rows: [limits] } = await client.query("SELECT * FROM p2_tenant_limits WHERE org_id = $1", [orgId]);
  if (!limits) throw p2Error("p2_tenant_not_found", "this org has no tenant limits (it was not provisioned as a tenant)");
  let current;
  if (kind === "stores") {
    ({ rows: [{ n: current }] } = await client.query("SELECT COUNT(*)::int AS n FROM stores WHERE org_id = $1", [orgId]));
    return { kind, current, limit: limits.max_stores, allowed: current < limits.max_stores, remaining: Math.max(0, limits.max_stores - current) };
  }
  if (kind === "products") {
    ({ rows: [{ n: current }] } = await client.query(
      "SELECT COUNT(*)::int AS n FROM products p JOIN stores s ON s.id = p.store_id WHERE s.org_id = $1",
      [orgId],
    ));
    return { kind, current, limit: limits.max_products, allowed: current < limits.max_products, remaining: Math.max(0, limits.max_products - current) };
  }
  ({ rows: [{ n: current }] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM merchant_orders mo JOIN stores s ON s.id = mo.store_id
     WHERE s.org_id = $1 AND mo.status <> 'cancelled' AND mo.created_at >= date_trunc('month', now())`,
    [orgId],
  ));
  return { kind, current, limit: limits.max_orders_month, allowed: current < limits.max_orders_month, remaining: Math.max(0, limits.max_orders_month - current) };
}

export async function recordBillingEvent(client, orgId, { tenantId = null, event, payload = {} } = {}) {
  if (!P2_BILLING_EVENTS.includes(event)) throw p2Error("p2_billing_bad_event", `event must be one of ${P2_BILLING_EVENTS.join(", ")}`);
  if (tenantId) await getRow(client, "p2_tenants", orgId, tenantId, "tenant");
  const { rows: [row] } = await client.query(
    "INSERT INTO p2_billing_events (org_id, tenant_id, event, payload) VALUES ($1, $2, $3, $4::jsonb) RETURNING *",
    [orgId, tenantId, event, JSON.stringify(payload)],
  );
  return row;
}

export async function listBillingEvents(client, orgId, { limit = 20 } = {}) {
  const { rows } = await client.query(
    "SELECT * FROM p2_billing_events WHERE org_id = $1 ORDER BY created_at DESC LIMIT $2",
    [orgId, limit],
  );
  return rows;
}

export async function changeTenantPlan(client, orgId, { tenantId, plan }) {
  if (!Object.prototype.hasOwnProperty.call(P2_TENANT_PLANS, plan)) {
    throw p2Error("p2_tenant_bad_plan", `plan must be one of ${Object.keys(P2_TENANT_PLANS).join(", ")}`);
  }
  const tenant = await getRow(client, "p2_tenants", orgId, tenantId, "tenant");
  const limits = P2_TENANT_PLANS[plan];
  await client.query("UPDATE p2_tenants SET plan = $1, updated_at = now() WHERE id = $2", [plan, tenant.id]);
  await client.query(
    "UPDATE p2_tenant_limits SET max_stores = $1, max_products = $2, max_orders_month = $3, max_api_keys = $4, max_api_calls_day = $5, updated_at = now() WHERE tenant_id = $6",
    [limits.maxStores, limits.maxProducts, limits.maxOrdersMonth, limits.maxApiKeys, limits.maxApiCallsDay, tenant.id],
  );
  await recordBillingEvent(client, orgId, { tenantId: tenant.id, event: "plan_changed", payload: { from: tenant.plan, to: plan } });
  return { ...tenant, plan };
}

export async function suspendTenant(client, orgId, { tenantId }) {
  const tenant = await getRow(client, "p2_tenants", orgId, tenantId, "tenant");
  await walkMachine(client, "p2_tenants", "p2_tenants", tenant.id, "suspended");
  await recordBillingEvent(client, orgId, { tenantId: tenant.id, event: "tenant_suspended", payload: {} });
  return { ...tenant, status: "suspended" };
}

export async function cancelTenant(client, orgId, { tenantId }) {
  const tenant = await getRow(client, "p2_tenants", orgId, tenantId, "tenant");
  await walkMachine(client, "p2_tenants", "p2_tenants", tenant.id, "cancelled");
  await recordBillingEvent(client, orgId, { tenantId: tenant.id, event: "tenant_cancelled", payload: {} });
  return { ...tenant, status: "cancelled" };
}
