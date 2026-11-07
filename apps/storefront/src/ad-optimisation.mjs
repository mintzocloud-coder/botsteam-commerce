// @botsteam-commerce/storefront — ad optimisation (Phase 6 workstream I).
//
// Recommendations engine over campaign metrics. Phase 3 P5
// analytics does not exist yet, so this slice works on the metrics
// the owner enters (pasted from the Meta/Google dashboards) plus
// the test adapter — live sync needs ad platform accounts + keys,
// BLOCKED_EXTERNAL until Harshal connects them.
//
// THE MONEY RULE: the rules are COMPUTED from stored metrics, never
// written by the AI, and a recommendation never spends, raises a
// budget, or launches anything. The owner approves a draft, then
// applies it BY HAND on the platform and marks it 'applied' — we
// never touch the platform. The one AI-written piece is ad copy,
// drafted from the product's real facts (published A+ content when
// it exists), test-tagged. Every recommendation is born 'draft'.

import { formatPrice } from "./render.mjs";
import {
  adCampaignInsertSchema,
  adMetricsInsertSchema,
  assertStoreBudget,
} from "@botsteam-commerce/commerce-core";
import { createAiJob, transitionAiJob } from "../../../packages/ai/src/jobs.mjs";
import { createTestProvider } from "../../../packages/ai/src/test-provider.mjs";
import { getPublishedAPlus } from "./a-plus.mjs";

/** Add a campaign on a platform. A store whose active marketing
 * budget is already spent refuses the launch — the cap is a
 * real gate, not a warning. */
export async function addCampaign(client, orgId, input) {
  const parsed = adCampaignInsertSchema.parse(input);
  await assertStoreBudget(client, orgId, parsed.storeId, "ads");
  const { rows: [row] } = await client.query(
    `INSERT INTO ad_campaigns (org_id, store_id, platform, name, daily_budget_minor, currency)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, name, status`,
    [orgId, parsed.storeId, parsed.platform, parsed.name, parsed.dailyBudgetMinor ?? null, parsed.currency],
  );
  return row;
}

/** Pause, resume or end a campaign (a plain owner flag, not a machine). Null when it is not this org's.
 * Activating a campaign is a launch: the store's marketing
 * budget gate applies here too, so a paused campaign the AI CEO
 * created cannot start spending over the cap. */
export async function setCampaignStatus(client, orgId, campaignId, status) {
  if (status !== "active" && status !== "paused" && status !== "ended") return null;
  if (status === "active") {
    const { rows: [campaign] } = await client.query("SELECT store_id FROM ad_campaigns WHERE id = $1 AND org_id = $2", [campaignId, orgId]);
    if (campaign) await assertStoreBudget(client, orgId, campaign.store_id, "ads");
  }
  const { rows: [row] } = await client.query(
    "UPDATE ad_campaigns SET status = $2, updated_at = now() WHERE id = $1 AND org_id = $3 RETURNING id, name, status",
    [campaignId, status, orgId],
  );
  return row ?? null;
}

/** Record (or correct) one day's metrics for a campaign. Null when the campaign is not this org's. */
export async function recordMetrics(client, orgId, input) {
  const parsed = adMetricsInsertSchema.parse(input);
  const { rows: [campaign] } = await client.query(
    "SELECT id, store_id FROM ad_campaigns WHERE id = $1 AND org_id = $2",
    [parsed.campaignId, orgId],
  );
  if (!campaign) return null;
  const { rows: [row] } = await client.query(
    `INSERT INTO ad_metrics (org_id, store_id, campaign_id, metric_date, spend_minor, impressions, clicks, conversions, revenue_minor, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (campaign_id, metric_date) DO UPDATE SET
       spend_minor = EXCLUDED.spend_minor, impressions = EXCLUDED.impressions,
       clicks = EXCLUDED.clicks, conversions = EXCLUDED.conversions,
       revenue_minor = EXCLUDED.revenue_minor, source = EXCLUDED.source, updated_at = now()
     RETURNING id, metric_date`,
    [orgId, parsed.storeId, parsed.campaignId, parsed.metricDate, parsed.spendMinor, parsed.impressions, parsed.clicks, parsed.conversions, parsed.revenueMinor, parsed.source],
  );
  return row;
}

async function insertRecommendation(client, orgId, { storeId, campaignId, productId, kind, title, rationale, suggestedAction, aiJobId = null }) {
  // One open recommendation per kind per campaign — re-running the
  // engine does not spam the owner with duplicates.
  const { rows: [open] } = await client.query(
    `SELECT id FROM ad_recommendations
      WHERE campaign_id IS NOT DISTINCT FROM $1 AND kind = $2 AND status IN ('draft', 'approved')`,
    [campaignId, kind],
  );
  if (open) return null;
  const { rows: [row] } = await client.query(
    `INSERT INTO ad_recommendations (org_id, store_id, campaign_id, product_id, kind, title, rationale, suggested_action, status, ai_job_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9) RETURNING id, kind, title, status`,
    [orgId, storeId, campaignId, productId ?? null, kind, title, rationale, suggestedAction, aiJobId],
  );
  return row;
}

/**
 * Generate recommendations for a campaign from its stored metrics.
 * Returns the drafts created (empty when there is nothing to say,
 * or when the same kinds are already open). Throws when the campaign
 * does not exist or has no metrics yet.
 */
export async function generateRecommendations(client, orgId, { storeId, campaignId }) {
  const { rows: [campaign] } = await client.query(
    "SELECT id, name, currency FROM ad_campaigns WHERE id = $1 AND store_id = $2",
    [campaignId, storeId],
  );
  if (!campaign) throw new Error("That campaign does not exist.");
  const { rows: [totals] } = await client.query(
    `SELECT COALESCE(SUM(spend_minor), 0)::bigint AS spend, COALESCE(SUM(impressions), 0)::bigint AS impressions,
            COALESCE(SUM(clicks), 0)::bigint AS clicks, COALESCE(SUM(conversions), 0)::bigint AS conversions,
            COALESCE(SUM(revenue_minor), 0)::bigint AS revenue
       FROM ad_metrics WHERE campaign_id = $1`,
    [campaignId],
  );
  const spend = Number(totals.spend);
  const impressions = Number(totals.impressions);
  const clicks = Number(totals.clicks);
  const conversions = Number(totals.conversions);
  const revenue = Number(totals.revenue);
  if (spend === 0 && impressions === 0 && clicks === 0 && conversions === 0) {
    throw new Error("No metrics yet — record a day's numbers first.");
  }
  const created = [];
  const ctr = impressions > 0 ? clicks / impressions : 0;
  const roas = spend > 0 ? revenue / spend : 0;
  if (spend > 0 && conversions === 0 && impressions > 0) {
    const rec = await insertRecommendation(client, orgId, {
      storeId, campaignId, kind: "underperforming",
      title: "Spending without conversions",
      rationale: `${formatPrice(spend, campaign.currency)} spent on ${impressions.toLocaleString("en-IN")} impressions with ${clicks} clicks and zero conversions.`,
      suggestedAction: "Pause the campaign or fix the landing page before spending more — do not raise the budget.",
    });
    if (rec) created.push(rec);
  }
  if (impressions >= 1000 && ctr < 0.01) {
    const rec = await insertRecommendation(client, orgId, {
      storeId, campaignId, kind: "creative",
      title: "Low click-through rate",
      rationale: `CTR is ${(ctr * 100).toFixed(2)}% on ${impressions.toLocaleString("en-IN")} impressions — the creative is not earning clicks.`,
      suggestedAction: "Try new creative: a different headline or image. Draft new ad copy from the product's A+ content first.",
    });
    if (rec) created.push(rec);
  }
  if (spend > 0 && roas > 3) {
    const rec = await insertRecommendation(client, orgId, {
      storeId, campaignId, kind: "budget_shift",
      title: "Strong return — consider a budget increase",
      rationale: `ROAS is ${roas.toFixed(2)} on ${formatPrice(spend, campaign.currency)} spend with ${formatPrice(revenue, campaign.currency)} revenue.`,
      suggestedAction: "Consider raising the daily budget — only with an approved limit, and only by hand on the platform. This engine never changes budgets itself.",
    });
    if (rec) created.push(rec);
  }
  return created;
}

/**
 * Draft ad copy for a product from its real facts (published A+
 * content when it exists, else name / price / brand / category).
 * The AI writes only the copy; every fact comes from stored rows.
 * Returns the draft recommendation and the job id.
 */
export async function draftAdCopy(client, orgId, { storeId, campaignId, productId }) {
  const { rows: [campaign] } = await client.query(
    "SELECT id FROM ad_campaigns WHERE id = $1 AND store_id = $2",
    [campaignId, storeId],
  );
  if (!campaign) throw new Error("That campaign does not exist.");
  const { rows: [product] } = await client.query(
    `SELECT p.name, p.description, b.name AS brand_name, c.title AS category_title
       FROM products p LEFT JOIN brands b ON b.id = p.brand_id
       LEFT JOIN collection_products cp ON cp.product_id = p.id
       LEFT JOIN collections c ON c.id = cp.collection_id AND c.kind = 'category'
      WHERE p.id = $1 AND p.store_id = $2 LIMIT 1`,
    [productId, storeId],
  );
  if (!product) throw new Error("That product does not exist.");
  const { rows: [variant] } = await client.query(
    "SELECT price_minor, currency FROM product_variants WHERE product_id = $1 AND status = 'active' ORDER BY created_at LIMIT 1",
    [productId],
  );
  const aPlus = await getPublishedAPlus(client, productId);
  const facts = [
    `Name: ${product.name}`,
    ...(product.description ? [`Description: ${product.description}`] : []),
    ...(variant ? [`Price: ${formatPrice(variant.price_minor, variant.currency)}`] : []),
    ...(product.brand_name ? [`Brand: ${product.brand_name}`] : []),
    ...(product.category_title ? [`Category: ${product.category_title}`] : []),
    ...(aPlus ? [`Published A+ story: ${aPlus.body.modules.filter((m) => m.kind === "brand_story").map((m) => m.story).join(" ")}`] : []),
  ].join("; ");
  const prompt = `Write a short ad for this product in 2-3 lines: ${facts}. Reword only — every price, name and claim must come from these facts; never invent discounts, delivery dates or claims.`;
  const job = await createAiJob(client, orgId, { storeId, kind: "text", provider: "test", input: { prompt } });
  let copy = null;
  await transitionAiJob(client, job.id, "running");
  try {
    const out = await createTestProvider().generateText({ prompt });
    copy = out.text;
    await transitionAiJob(client, job.id, "succeeded", { output: out, costMinor: 0 });
  } catch (err) {
    await transitionAiJob(client, job.id, "failed", { error: err.message });
    throw err;
  }
  const rec = await insertRecommendation(client, orgId, {
    storeId, campaignId, productId, kind: "ad_copy",
    title: `Ad copy for ${product.name}`,
    rationale: "Drafted from the product's real facts (published A+ content when available).",
    suggestedAction: copy,
    aiJobId: job.id,
  });
  if (!rec) throw new Error("An ad-copy draft for this campaign is already open — review it first.");
  return { recommendation: rec, jobId: job.id };
}

/** Move a recommendation along its machine; null when it is not this org's or the edge does not exist. */
export async function transitionRecommendation(client, orgId, recommendationId, toStatus) {
  const { rows: [row] } = await client.query(
    "SELECT id, status FROM ad_recommendations WHERE id = $1 AND org_id = $2",
    [recommendationId, orgId],
  );
  if (!row) return null;
  const { rows: [edge] } = await client.query(
    "SELECT 1 FROM state_transitions WHERE entity = 'ad_recommendations' AND from_status IS NOT DISTINCT FROM $1 AND to_status = $2",
    [row.status, toStatus],
  );
  if (!edge) return null;
  const { rows: [updated] } = await client.query(
    "UPDATE ad_recommendations SET status = $2, updated_at = now() WHERE id = $1 RETURNING id, kind, title, status",
    [recommendationId, toStatus],
  );
  return updated;
}
