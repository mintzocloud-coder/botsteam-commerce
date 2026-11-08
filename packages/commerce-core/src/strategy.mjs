// AI Commerce Strategy Engine — COMMERCE_MODELS.md §5.
//
// One engine, one question per product × market: which selling model
// makes the most money here, and what blocks the others?
//
// Inputs (all real, all from existing reports — no new guesses):
//   landed cost = primary offer cost + freight + tax + PSP fees
//   CAC         = campaign spend ÷ paid units over the last 30 days
//   contribution = revenue − landed cost per unit
// An input that is unknown is treated as 0 in the arithmetic (the
// Twin's convention) and named in the evaluation's `unknowns` — the
// number is a lower bound, and the admin page says so. A model that
// cannot run names its binding constraint instead of a number.
// The recommendation is a plan, not an action — execution follows
// the approval rules.
//
// Ranking is by expected contribution PER UNIT: the comparable unit
// across models. A model's expected order total (per-unit × typical
// quantity — the MOQ for B2B, the average recipients for gifting)
// is recorded alongside, so a high-volume model is never hidden by
// the per-unit rank. Ties break alphabetically by model name.
//
// Price choices, documented: the evaluation uses the product's
// cheapest active variant. B2B / gifting / reseller use the LOWEST
// active price for the variant (conservative — the wholesale floor
// the platform has actually committed to). Affiliate uses the LOWEST
// active rate (the cheapest affiliate the platform has). B2B and
// gifting carry no acquisition spend (relationship sales); D2C,
// affiliate and multi-vendor carry the store's web CAC only through
// the D2C price — affiliate and vendor margins are computed off the
// realised margin, which already nets freight, tax and PSP fees.
//
// Grading: the evaluation records a `forecast` prediction (rule
// `strategy_recommendation`, department ai_ceo) for the recommended
// model's expected contribution per unit. Grading resolves it
// against the realised per-unit contribution of paid orders for the
// variant in that market since the evaluation, measured the same way
// the prediction was (line revenue minus supplier cost, freight, tax
// and PSP fees, per unit — the Truth Engine's realised margin is a
// different number: it nets freight and tax both ways, so it is
// never used here). Only orders of the predicted size count, and
// only single-variant orders; D2C orders also subtract the
// acquisition cost recomputed at grade time. No such orders means no
// grade — never an invented actual.
import { walkMachine } from "./ai-manager.mjs";
import { getVariantFloor, getCompanyPrice, getEffectiveMoq } from "./b2b.mjs";
import { getVariantStock } from "./d2c.mjs";
import { computeOrderMargin } from "./analytics.mjs";
import { recordPrediction, recordActual } from "./ai-evaluation.mjs";
import { applyRateBps, embeddedTaxMinor } from "./pricing.mjs";

export const STRATEGY_MODELS = [
  "d2c",
  "b2b_wholesale",
  "multi_vendor",
  "reseller",
  "affiliate",
  "subscription",
  "gifting",
  "agent",
];

export const STRATEGY_MODEL_LABELS = {
  d2c: "D2C (storefront)",
  b2b_wholesale: "B2B wholesale",
  multi_vendor: "Multi-vendor",
  reseller: "Reseller",
  affiliate: "Affiliate",
  subscription: "Subscription",
  gifting: "Corporate gifting",
  agent: "Agent channel",
};

export const CAC_WINDOW_DAYS = 30;
export const PSP_FEE_WINDOW_DAYS = 90;
export const STRATEGY_PREDICTION_HORIZON_DAYS = 30;

// Mirrors reports.mjs (not exported there): the order statuses that
// count as paid for contribution purposes.
const PAID_ORDER_STATUSES = ["paid", "processing", "fulfilled", "delivered", "refunded", "partially_refunded"];

function strategyError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function floorShare(amountMinor, rateBps) {
  return Math.floor((amountMinor * (10000 - rateBps)) / 10000);
}

// store_flags keys allow only lowercase letters, digits and
// hyphens — the model names carry underscores, so the flag key is a
// separate map, not a string transform.
const MODEL_FLAG_KEY = {
  d2c: "selling-d2c",
  b2b_wholesale: "selling-b2b-wholesale",
  multi_vendor: "selling-multi-vendor",
  reseller: "selling-reseller",
  affiliate: "selling-affiliate",
  subscription: "selling-subscription",
  gifting: "selling-gifting",
  agent: "selling-agent",
};

// A selling model is on unless the store has explicitly flagged it
// off. A missing flag row means enabled — the models are live, and
// a flag only ever switches one off.
export async function isModelEnabled(client, orgId, storeId, model) {
  if (!STRATEGY_MODELS.includes(model)) throw strategyError("invalid_strategy_model", `unknown selling model: ${model}`);
  const { rows: [row] } = await client.query(
    "SELECT enabled FROM store_flags WHERE store_id = $1 AND key = $2 LIMIT 1",
    [storeId, MODEL_FLAG_KEY[model]],
  );
  void orgId;
  return row ? row.enabled : true;
}

export async function getStrategyModelFlags(client, orgId, storeId) {
  const { rows } = await client.query(
    "SELECT key, enabled FROM store_flags WHERE store_id = $1 AND key LIKE 'selling-%' ORDER BY key",
    [storeId],
  );
  void orgId;
  const flags = {};
  for (const model of STRATEGY_MODELS) flags[model] = true;
  const byKey = Object.fromEntries(Object.entries(MODEL_FLAG_KEY).map(([model, key]) => [key, model]));
  for (const row of rows) {
    const model = byKey[row.key];
    if (model) flags[model] = row.enabled;
  }
  return flags;
}

export async function setStrategyModelFlag(client, orgId, { storeId, model, enabled }) {
  if (!STRATEGY_MODELS.includes(model)) throw strategyError("invalid_strategy_model", `unknown selling model: ${model}`);
  if (typeof enabled !== "boolean") throw strategyError("invalid_strategy_flag", "enabled must be a boolean");
  const { rows: [row] } = await client.query(
    `INSERT INTO store_flags (org_id, store_id, key, enabled) VALUES ($1, $2, $3, $4)
     ON CONFLICT (store_id, key) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()
     RETURNING *`,
    [orgId, storeId, MODEL_FLAG_KEY[model], enabled],
  );
  return row;
}

// Campaign spend ÷ paid units over the last CAC_WINDOW_DAYS days,
// store level (campaigns are not tracked per product). Null when no
// paid units sold in the window — a spend of zero with units sold is
// a known CAC of zero (organic), not unknown. Shared by the
// evaluation and the grade, so both price acquisition the same way.
async function readCac(client, orgId, storeId) {
  const { rows: [cac] } = await client.query(
    `SELECT
       (SELECT COALESCE(SUM(m.spend_minor), 0)::int FROM ad_campaigns c
         JOIN ad_metrics m ON m.campaign_id = c.id
        WHERE c.org_id = $1 AND c.store_id = $2 AND m.metric_date >= CURRENT_DATE - $3::int) AS spend,
       (SELECT COALESCE(SUM(mol.quantity), 0)::int FROM merchant_order_lines mol
         JOIN merchant_orders mo ON mo.id = mol.order_id
        WHERE mo.store_id = $2 AND mo.status = ANY($4) AND mo.created_at >= now() - ($3 || ' days')::interval) AS units`,
    [orgId, storeId, CAC_WINDOW_DAYS, PAID_ORDER_STATUSES],
  );
  return cac.units > 0 ? Math.floor(cac.spend / cac.units) : null;
}

// --- Inputs (all real) ---

async function readInputs(client, orgId, { storeId, productId, country }) {
  const { rows: [product] } = await client.query(
    "SELECT id, store_id FROM products WHERE id = $1 AND store_id = $2",
    [productId, storeId],
  );
  if (!product) throw strategyError("product_not_found", "no such product in this store");
  // The evaluation uses the product's cheapest active variant — the
  // entry price a buyer sees first.
  const { rows: [variant] } = await client.query(
    `SELECT id, sku, price_minor, currency FROM product_variants
      WHERE product_id = $1 AND status = 'active' ORDER BY price_minor ASC LIMIT 1`,
    [productId],
  );
  if (!variant) throw strategyError("variant_not_found", "the product has no active variant to evaluate");
  const priceMinor = Number(variant.price_minor);
  const currency = variant.currency;
  const unknowns = [];

  const { rows: [offer] } = await client.query(
    "SELECT cost_minor, currency FROM supplier_offers WHERE variant_id = $1 AND is_primary = true LIMIT 1",
    [variant.id],
  );
  const costMinor = offer ? Number(offer.cost_minor) : null;
  if (costMinor === null) unknowns.push("costMinor");

  const { rows: [shipping] } = await client.query(
    "SELECT rate_minor, free_above_minor FROM shipping_rules WHERE store_id = $1 AND country = $2 LIMIT 1",
    [storeId, country],
  );
  // Freight is per order, so the per-unit evaluation prices a
  // single-unit order — the same rule priceCheckout applies, free
  // freight included.
  const freightMinor = shipping
    ? (shipping.free_above_minor !== null && priceMinor >= Number(shipping.free_above_minor) ? 0 : Number(shipping.rate_minor))
    : null;
  if (freightMinor === null) unknowns.push("freightMinor");

  const { rows: [tax] } = await client.query(
    "SELECT rate_bps, inclusive FROM tax_rules WHERE store_id = $1 AND country = $2 LIMIT 1",
    [storeId, country],
  );
  const taxMinor = tax
    ? (tax.inclusive
      ? embeddedTaxMinor(priceMinor, Number(tax.rate_bps))
      : applyRateBps(priceMinor + (freightMinor ?? 0), Number(tax.rate_bps)))
    : null;
  if (taxMinor === null) unknowns.push("taxMinor");

  // PSP fees: the average fee per unit from complete order margins
  // for this variant over the last 90 days. No complete margin in
  // the window means the fee is unknown, never zero.
  const { rows: [psp] } = await client.query(
    `SELECT COALESCE(SUM(om.psp_fees_minor), 0)::int AS fees, COALESCE(SUM(mol.quantity), 0)::int AS units
       FROM order_margins om
       JOIN merchant_orders mo ON mo.id = om.order_id
       JOIN merchant_order_lines mol ON mol.order_id = mo.id AND mol.variant_id = $2
       JOIN stores st ON st.id = mo.store_id
      WHERE st.org_id = $1 AND om.margin_status = 'complete' AND mo.created_at >= now() - ($3 || ' days')::interval`,
    [orgId, variant.id, String(PSP_FEE_WINDOW_DAYS)],
  );
  const pspFeeMinor = psp.units > 0 ? Math.floor(psp.fees / psp.units) : null;
  if (pspFeeMinor === null) unknowns.push("pspFeeMinor");

  // CAC: campaign spend ÷ paid units over the last 30 days, store
  // level (campaigns are not tracked per product). No paid units in
  // the window means CAC is unknown — a spend of zero with units
  // sold is a known CAC of zero (organic), not unknown.
  const cacMinor = await readCac(client, orgId, storeId);
  if (cacMinor === null) unknowns.push("cacMinor");

  const stock = await getVariantStock(client, orgId, variant.id);
  const landedCostMinor = (costMinor ?? 0) + (freightMinor ?? 0) + (taxMinor ?? 0) + (pspFeeMinor ?? 0);
  return {
    variantId: variant.id,
    variantSku: variant.sku,
    priceMinor,
    currency,
    costMinor,
    freightMinor,
    taxMinor,
    pspFeeMinor,
    landedCostMinor,
    cacMinor,
    cacWindowDays: CAC_WINDOW_DAYS,
    stock,
    unknowns,
  };
}

// --- Per-model scoring ---

async function scoreD2c(client, orgId, { storeId, variantId, inputs, enabled }) {
  if (!enabled) return { model: "d2c", applicable: false, bindingConstraint: "D2C is flagged off for this store" };
  if (inputs.costMinor === null) {
    return { model: "d2c", applicable: false, bindingConstraint: "no primary supplier offer for this variant — the landed cost is unknown" };
  }
  const floor = await getVariantFloor(client, orgId, variantId);
  if (floor.floorPriceMinor !== null && inputs.priceMinor < floor.floorPriceMinor) {
    return { model: "d2c", applicable: false, bindingConstraint: `store price ${inputs.priceMinor} is below the margin floor ${floor.floorPriceMinor}` };
  }
  const contribution = inputs.priceMinor - inputs.landedCostMinor - (inputs.cacMinor ?? 0);
  return {
    model: "d2c", applicable: true, expectedContributionMinor: contribution,
    expectedOrderTotalMinor: contribution, typicalQuantity: 1,
    detail: { priceMinor: inputs.priceMinor, landedCostMinor: inputs.landedCostMinor, cacMinor: inputs.cacMinor ?? 0 },
  };
}

async function bestCompanyPrice(client, orgId, { storeId, variantId }) {
  const { rows: companies } = await client.query(
    "SELECT id FROM b2b_companies WHERE org_id = $1 AND store_id = $2 AND status = 'active' ORDER BY created_at ASC",
    [orgId, storeId],
  );
  let best = null;
  for (const company of companies) {
    const priced = await getCompanyPrice(client, orgId, storeId, company.id, variantId);
    if (!best || priced.priceMinor < best.priceMinor) {
      best = { ...priced, companyId: company.id };
    }
  }
  return best;
}

async function scoreB2b(client, orgId, { storeId, variantId, inputs, enabled }) {
  if (!enabled) return { model: "b2b_wholesale", applicable: false, bindingConstraint: "B2B wholesale is flagged off for this store" };
  if (inputs.costMinor === null) {
    return { model: "b2b_wholesale", applicable: false, bindingConstraint: "no primary supplier offer for this variant — the landed cost is unknown" };
  }
  const best = await bestCompanyPrice(client, orgId, { storeId, variantId });
  if (!best) {
    return { model: "b2b_wholesale", applicable: false, bindingConstraint: "no active B2B company for this store" };
  }
  const floor = await getVariantFloor(client, orgId, variantId);
  if (floor.floorPriceMinor !== null && best.priceMinor < floor.floorPriceMinor) {
    return { model: "b2b_wholesale", applicable: false, bindingConstraint: `wholesale price ${best.priceMinor} is below the margin floor ${floor.floorPriceMinor}` };
  }
  const moq = await getEffectiveMoq(client, orgId, best.companyId, variantId);
  if (moq > inputs.stock) {
    return { model: "b2b_wholesale", applicable: false, bindingConstraint: `MOQ ${moq} exceeds available stock ${inputs.stock} — the supplier cannot fill a single minimum order` };
  }
  const contribution = best.priceMinor - inputs.landedCostMinor;
  return {
    model: "b2b_wholesale", applicable: true, expectedContributionMinor: contribution,
    expectedOrderTotalMinor: contribution * moq, typicalQuantity: moq,
    detail: { companyId: best.companyId, priceMinor: best.priceMinor, source: best.source, moq, landedCostMinor: inputs.landedCostMinor },
  };
}

async function scoreMultiVendor(client, orgId, { variantId, inputs, enabled }) {
  if (!enabled) return { model: "multi_vendor", applicable: false, bindingConstraint: "multi-vendor is flagged off for this store" };
  if (inputs.costMinor === null) {
    return { model: "multi_vendor", applicable: false, bindingConstraint: "no primary supplier offer for this variant — the landed cost is unknown" };
  }
  const { rows: [offer] } = await client.query(
    `SELECT o.price_minor, o.cost_minor, v.commission_bps, v.id AS vendor_id
       FROM mv_vendor_offers o JOIN mv_vendors v ON v.id = o.vendor_id
      WHERE o.variant_id = $1 AND o.status = 'active' LIMIT 1`,
    [variantId],
  );
  if (!offer) {
    return { model: "multi_vendor", applicable: false, bindingConstraint: "no active vendor offer for this variant" };
  }
  const margin = Number(offer.price_minor) - inputs.landedCostMinor;
  const contribution = floorShare(margin, Number(offer.commission_bps));
  return {
    model: "multi_vendor", applicable: true, expectedContributionMinor: contribution,
    expectedOrderTotalMinor: contribution, typicalQuantity: 1,
    detail: { vendorId: offer.vendor_id, offerPriceMinor: Number(offer.price_minor), rateBps: Number(offer.commission_bps), realisedMarginMinor: margin },
  };
}

async function scoreReseller(client, orgId, { variantId, inputs, enabled }) {
  if (!enabled) return { model: "reseller", applicable: false, bindingConstraint: "reseller is flagged off for this store" };
  if (inputs.costMinor === null) {
    return { model: "reseller", applicable: false, bindingConstraint: "no primary supplier offer for this variant — the landed cost is unknown" };
  }
  const { rows: [priced] } = await client.query(
    `SELECT rp.price_minor, r.id AS reseller_id FROM mv_reseller_price_lists rp
       JOIN mv_resellers r ON r.id = rp.reseller_id
      WHERE rp.variant_id = $1 AND r.status = 'active' ORDER BY rp.price_minor ASC LIMIT 1`,
    [variantId],
  );
  if (!priced) {
    return { model: "reseller", applicable: false, bindingConstraint: "no reseller price for this variant" };
  }
  const floor = await getVariantFloor(client, orgId, variantId);
  if (floor.floorPriceMinor !== null && Number(priced.price_minor) < floor.floorPriceMinor) {
    return { model: "reseller", applicable: false, bindingConstraint: `reseller price ${priced.price_minor} is below the margin floor ${floor.floorPriceMinor}` };
  }
  const contribution = Number(priced.price_minor) - inputs.landedCostMinor;
  return {
    model: "reseller", applicable: true, expectedContributionMinor: contribution,
    expectedOrderTotalMinor: contribution, typicalQuantity: 1,
    detail: { resellerId: priced.reseller_id, priceMinor: Number(priced.price_minor), landedCostMinor: inputs.landedCostMinor },
  };
}

async function scoreAffiliate(client, orgId, { storeId, inputs, enabled }) {
  if (!enabled) return { model: "affiliate", applicable: false, bindingConstraint: "affiliate is flagged off for this store" };
  if (inputs.costMinor === null) {
    return { model: "affiliate", applicable: false, bindingConstraint: "no primary supplier offer for this variant — the landed cost is unknown" };
  }
  const { rows: [affiliate] } = await client.query(
    "SELECT id, code, commission_bps FROM mv_affiliates WHERE org_id = $1 AND store_id = $2 AND status = 'active' ORDER BY commission_bps ASC LIMIT 1",
    [orgId, storeId],
  );
  if (!affiliate) {
    return { model: "affiliate", applicable: false, bindingConstraint: "no active affiliate for this store" };
  }
  const margin = inputs.priceMinor - inputs.landedCostMinor;
  const contribution = floorShare(margin, Number(affiliate.commission_bps));
  return {
    model: "affiliate", applicable: true, expectedContributionMinor: contribution,
    expectedOrderTotalMinor: contribution, typicalQuantity: 1,
    detail: { affiliateId: affiliate.id, code: affiliate.code, rateBps: Number(affiliate.commission_bps), realisedMarginMinor: margin },
  };
}

async function scoreSubscription(client, orgId, { variantId, inputs, enabled }) {
  if (!enabled) return { model: "subscription", applicable: false, bindingConstraint: "subscription is flagged off for this store" };
  if (inputs.costMinor === null) {
    return { model: "subscription", applicable: false, bindingConstraint: "no primary supplier offer for this variant — the landed cost is unknown" };
  }
  const { rows: [sub] } = await client.query(
    "SELECT id, discount_bps FROM d2c_subscriptions WHERE variant_id = $1 AND status = 'active' ORDER BY created_at DESC LIMIT 1",
    [variantId],
  );
  if (!sub) {
    return { model: "subscription", applicable: false, bindingConstraint: "no active subscription for this variant" };
  }
  const discountedPrice = Math.floor((inputs.priceMinor * (10000 - Number(sub.discount_bps))) / 10000);
  const floor = await getVariantFloor(client, orgId, variantId);
  if (floor.floorPriceMinor !== null && discountedPrice < floor.floorPriceMinor) {
    return { model: "subscription", applicable: false, bindingConstraint: `subscription price ${discountedPrice} is below the margin floor ${floor.floorPriceMinor}` };
  }
  const contribution = discountedPrice - inputs.landedCostMinor;
  return {
    model: "subscription", applicable: true, expectedContributionMinor: contribution,
    expectedOrderTotalMinor: contribution, typicalQuantity: 1,
    detail: { subscriptionId: sub.id, discountBps: Number(sub.discount_bps), discountedPriceMinor: discountedPrice, landedCostMinor: inputs.landedCostMinor },
  };
}

async function scoreGifting(client, orgId, { storeId, variantId, inputs, enabled }) {
  if (!enabled) return { model: "gifting", applicable: false, bindingConstraint: "corporate gifting is flagged off for this store" };
  if (inputs.costMinor === null) {
    return { model: "gifting", applicable: false, bindingConstraint: "no primary supplier offer for this variant — the landed cost is unknown" };
  }
  const best = await bestCompanyPrice(client, orgId, { storeId, variantId });
  if (!best) {
    return { model: "gifting", applicable: false, bindingConstraint: "no active B2B company for this store" };
  }
  const floor = await getVariantFloor(client, orgId, variantId);
  if (floor.floorPriceMinor !== null && best.priceMinor < floor.floorPriceMinor) {
    return { model: "gifting", applicable: false, bindingConstraint: `gift price ${best.priceMinor} is below the margin floor ${floor.floorPriceMinor}` };
  }
  const { rows: [recipients] } = await client.query(
    `SELECT COALESCE(AVG(n), 1)::int AS typical FROM (
       SELECT COUNT(*)::int AS n FROM mv_gift_recipients r
         JOIN mv_gift_orders g ON g.id = r.gift_order_id
        WHERE g.store_id = $1 GROUP BY r.gift_order_id
     ) s`,
    [storeId],
  );
  const typicalQuantity = Math.max(1, recipients.typical);
  const contribution = best.priceMinor - inputs.landedCostMinor;
  return {
    model: "gifting", applicable: true, expectedContributionMinor: contribution,
    expectedOrderTotalMinor: contribution * typicalQuantity, typicalQuantity,
    detail: { companyId: best.companyId, priceMinor: best.priceMinor, source: best.source, landedCostMinor: inputs.landedCostMinor },
  };
}

function scoreAgent() {
  return {
    model: "agent", applicable: false,
    bindingConstraint: "agent channel is not live yet (Agentic program) — no agent orders exist to price it from",
  };
}

// --- Evaluation ---

export async function evaluateProductMarket(client, orgId, { storeId, productId, country }) {
  if (typeof country !== "string" || !/^[A-Z]{2}$/.test(country)) {
    throw strategyError("invalid_country", "country must be a two-letter code such as US");
  }
  const inputs = await readInputs(client, orgId, { storeId, productId, country });
  const flags = await getStrategyModelFlags(client, orgId, storeId);
  const scorers = {
    d2c: scoreD2c, b2b_wholesale: scoreB2b, multi_vendor: scoreMultiVendor,
    reseller: scoreReseller, affiliate: scoreAffiliate, subscription: scoreSubscription,
    gifting: scoreGifting, agent: scoreAgent,
  };
  const scored = [];
  for (const model of STRATEGY_MODELS) {
    const score = await scorers[model](client, orgId, {
      storeId, variantId: inputs.variantId, inputs, enabled: flags[model],
    });
    scored.push({
      model,
      applicable: score.applicable,
      expectedContributionMinor: score.applicable ? score.expectedContributionMinor : null,
      expectedOrderTotalMinor: score.applicable ? score.expectedOrderTotalMinor : null,
      typicalQuantity: score.applicable ? score.typicalQuantity : null,
      bindingConstraint: score.bindingConstraint ?? null,
      detail: score.detail ?? {},
      rank: null,
    });
  }
  // Rank by expected contribution per unit, ties alphabetically.
  const ranked = scored
    .filter((s) => s.applicable && s.expectedContributionMinor !== null)
    .sort((a, b) => b.expectedContributionMinor - a.expectedContributionMinor || a.model.localeCompare(b.model));
  ranked.forEach((s, i) => { s.rank = i + 1; });
  const recommended = ranked[0] ?? null;
  const recommendationReason = recommended
    ? `highest expected contribution per unit (${recommended.expectedContributionMinor} minor)`
    : "no model has a known contribution for this product in this market";

  const { rows: [evaluation] } = await client.query(
    `INSERT INTO strategy_evaluations
       (org_id, store_id, product_id, variant_id, country, currency, inputs, unknowns, recommended_model, recommendation_reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10) RETURNING *`,
    [orgId, storeId, productId, inputs.variantId, country, inputs.currency,
     JSON.stringify(inputs), JSON.stringify(inputs.unknowns),
     recommended ? recommended.model : null, recommendationReason],
  );
  for (const s of scored) {
    await client.query(
      `INSERT INTO strategy_model_scores
         (org_id, evaluation_id, model, applicable, expected_contribution_minor, expected_order_total_minor, typical_quantity, binding_constraint, detail, rank)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)`,
      [orgId, evaluation.id, s.model, s.applicable, s.expectedContributionMinor,
       s.expectedOrderTotalMinor, s.typicalQuantity, s.bindingConstraint, JSON.stringify(s.detail), s.rank],
    );
  }
  await walkMachine(client, "strategy_evaluations", "strategy_evaluations", evaluation.id, "computed");
  let predictionId = null;
  if (recommended) {
    const horizon = new Date(Date.now() + STRATEGY_PREDICTION_HORIZON_DAYS * 24 * 60 * 60 * 1000);
    const prediction = await recordPrediction(client, orgId, {
      storeId,
      subjectType: "forecast",
      subjectId: evaluation.id,
      rule: "strategy_recommendation",
      department: "ai_ceo",
      predicted: { value: recommended.expectedContributionMinor, unit: "minor" },
      horizonAt: horizon.toISOString(),
      note: `Strategy Engine: ${recommended.model} recommended for product ${productId} in ${country}`,
    });
    predictionId = prediction.id;
    await client.query("UPDATE strategy_evaluations SET prediction_id = $1 WHERE id = $2", [predictionId, evaluation.id]);
  }
  return {
    evaluation: { ...evaluation, prediction_id: predictionId, status: "computed" },
    inputs,
    scores: scored,
    recommended: recommended ? recommended.model : null,
    recommendationReason,
  };
}

export async function getStrategyEvaluation(client, orgId, evaluationId) {
  const { rows: [evaluation] } = await client.query("SELECT * FROM strategy_evaluations WHERE id = $1", [evaluationId]);
  if (!evaluation) throw strategyError("evaluation_not_found", "no such strategy evaluation");
  void orgId;
  const { rows: scores } = await client.query(
    "SELECT * FROM strategy_model_scores WHERE evaluation_id = $1 ORDER BY rank NULLS LAST, model ASC",
    [evaluationId],
  );
  return { evaluation, scores };
}

export async function listStrategyEvaluations(client, orgId, { storeId = null, limit = 20 } = {}) {
  const params = [limit];
  const conditions = [];
  if (storeId) {
    params.push(storeId);
    conditions.push(`store_id = $${params.length}`);
  }
  const { rows } = await client.query(
    `SELECT e.*, p.name AS product_name
       FROM strategy_evaluations e JOIN products p ON p.id = e.product_id
      ${conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""}
      ORDER BY e.created_at DESC LIMIT $1`,
    params,
  );
  void orgId;
  return rows;
}

// Grade the recommendation against what actually happened: the
// realised per-unit contribution of paid orders for the variant in
// this market since the evaluation, measured the SAME way the
// prediction was — line revenue minus supplier cost, freight, tax
// and PSP fees, per unit — then adjusted by the recommended model's
// take (affiliate / multi-vendor keep only 1 − rate of the margin)
// and, for D2C, by the acquisition cost recomputed at grade time.
// Only orders of the predicted size count (the prediction prices a
// typical order — a 10-unit order spreads freight very differently
// from a 1-unit one), and only single-variant orders (a mixed
// order's supplier cost cannot be attributed per variant from the
// margin alone). No such orders means no grade — never an invented
// actual.
export async function gradeStrategyEvaluation(client, orgId, { evaluationId }) {
  const { evaluation, scores } = await getStrategyEvaluation(client, orgId, evaluationId);
  if (evaluation.status !== "computed") {
    throw strategyError("strategy_not_computed", `only a computed evaluation can be graded (this one is ${evaluation.status})`);
  }
  if (!evaluation.recommended_model || !evaluation.prediction_id) {
    return { graded: false, reason: "the evaluation recommended no model, so there is no prediction to grade" };
  }
  const recommendedScore = scores.find((s) => s.model === evaluation.recommended_model);
  const typicalQuantity = recommendedScore?.typical_quantity ?? 1;
  const { rows: orders } = await client.query(
    `SELECT mo.id AS order_id, mo.freight_minor, mo.tax_minor,
            (SELECT COALESCE(SUM(mol2.quantity), 0)::int FROM merchant_order_lines mol2
              WHERE mol2.order_id = mo.id AND mol2.variant_id = $1) AS units,
            (SELECT COALESCE(SUM(mol2.quantity * mol2.unit_price_minor), 0)::int FROM merchant_order_lines mol2
              WHERE mol2.order_id = mo.id AND mol2.variant_id = $1) AS line_revenue_minor
       FROM merchant_orders mo
       JOIN checkout_price_quotes q ON q.id = mo.price_quote_id
      WHERE mo.store_id = $2 AND mo.status = ANY($3) AND mo.created_at >= $4 AND q.country = $5
        AND NOT EXISTS (SELECT 1 FROM merchant_order_lines mol3 WHERE mol3.order_id = mo.id AND mol3.variant_id <> $1)
      ORDER BY mo.created_at DESC LIMIT 50`,
    [evaluation.variant_id, evaluation.store_id, PAID_ORDER_STATUSES, evaluation.created_at, evaluation.country],
  );
  let totalRealised = 0;
  let totalUnits = 0;
  let complete = 0;
  for (const order of orders) {
    if (order.units !== typicalQuantity) continue;
    const margin = await computeOrderMargin(client, orgId, order.order_id);
    if (margin.marginStatus !== "complete" || margin.supplierCostMinor === null || margin.pspFeesMinor === null) continue;
    totalRealised += order.line_revenue_minor - margin.supplierCostMinor - Number(order.freight_minor) - Number(order.tax_minor) - margin.pspFeesMinor;
    totalUnits += order.units;
    complete += 1;
  }
  if (complete === 0 || totalUnits === 0) {
    return { graded: false, reason: `no paid single-variant order of ${typicalQuantity} unit(s) for this product in this market since the evaluation` };
  }
  let realised = totalRealised / totalUnits;
  if (evaluation.recommended_model === "d2c") {
    const cacMinor = await readCac(client, orgId, evaluation.store_id);
    if (cacMinor === null) {
      return { graded: false, reason: "no paid units in the CAC window at grade time, so the acquisition cost is unknown" };
    }
    realised -= cacMinor;
  }
  const detail = recommendedScore?.detail ?? {};
  const takeRate = evaluation.recommended_model === "affiliate" || evaluation.recommended_model === "multi_vendor"
    ? Number(detail.rateBps ?? 0)
    : 0;
  realised = Math.floor(realised * (10000 - takeRate) / 10000);
  const prediction = await recordActual(client, orgId, evaluation.prediction_id, {
    actual: { value: realised, unit: "minor" },
    note: `Strategy Engine grade: ${complete} paid order(s), ${totalUnits} unit(s) in ${evaluation.country} since the evaluation`,
  });
  await client.query("UPDATE strategy_evaluations SET graded_at = now() WHERE id = $1", [evaluationId]);
  await walkMachine(client, "strategy_evaluations", "strategy_evaluations", evaluationId, "graded");
  return {
    graded: true,
    realisedMinor: realised,
    predictedMinor: prediction.predicted_value?.value ?? null,
    accuracy: prediction.accuracy ?? null,
    orders: complete,
    units: totalUnits,
  };
}
