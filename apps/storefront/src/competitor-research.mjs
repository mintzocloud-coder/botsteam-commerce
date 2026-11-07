// @botsteam-commerce/storefront — competitor research (Phase 6 workstream F).
//
// Research jobs + findings store: price and assortment tracking for
// named competitors, change alerts, gap analysis (what they sell
// that we don't, at what price). The framework ships first with
// manual entry + the test adapter; live data comes only from sources
// Harshal approves per source — no scraping against a site's terms,
// so there is no live connector in this slice.
//
// THE NUMBERS RULE: every number in a report's findings comes from
// stored rows — our variant price, recorded observations, entered
// assortment. The AI writes only the summary prose from those
// findings, and the price change is computed, never written by the
// AI. A report is born 'draft' and only a 'published' one counts;
// drafts never leave the admin.

import { formatPrice } from "./render.mjs";
import {
  competitorInsertSchema,
  competitorProductInsertSchema,
  competitorPriceInsertSchema,
  competitorReportFindingsSchema,
} from "@botsteam-commerce/commerce-core";
import { createAiJob, transitionAiJob } from "../../../packages/ai/src/jobs.mjs";
import { createTestProvider } from "../../../packages/ai/src/test-provider.mjs";

/** Add a named competitor to a store. */
export async function addCompetitor(client, orgId, input) {
  const parsed = competitorInsertSchema.parse(input);
  const { rows: [row] } = await client.query(
    `INSERT INTO competitors (org_id, store_id, name, website_url)
     VALUES ($1, $2, $3, $4) RETURNING id, name, status`,
    [orgId, parsed.storeId, parsed.name, parsed.websiteUrl ?? null],
  );
  return row;
}

/** Pause or resume a competitor (a plain owner flag, not a machine). Null when it is not this org's. */
export async function setCompetitorStatus(client, orgId, competitorId, status) {
  if (status !== "active" && status !== "paused") return null;
  const { rows: [row] } = await client.query(
    "UPDATE competitors SET status = $2, updated_at = now() WHERE id = $1 AND org_id = $3 RETURNING id, name, status",
    [competitorId, status, orgId],
  );
  return row ?? null;
}

/** Enter one of the rival's products (their assortment, as the owner records it). */
export async function addCompetitorProduct(client, orgId, input) {
  const parsed = competitorProductInsertSchema.parse(input);
  const { rows: [row] } = await client.query(
    `INSERT INTO competitor_products (org_id, store_id, competitor_id, product_id, name, price_minor, currency, url)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, name`,
    [orgId, parsed.storeId, parsed.competitorId, parsed.productId ?? null, parsed.name, parsed.priceMinor ?? null, parsed.currency, parsed.url ?? null],
  );
  return row;
}

/** Link a rival's item to OUR product when it is the same item (so it leaves the gap). Null when either row is not this store's. */
export async function linkCompetitorProduct(client, orgId, competitorProductId, productId) {
  const { rows: [cp] } = await client.query(
    "SELECT id, store_id FROM competitor_products WHERE id = $1 AND org_id = $2",
    [competitorProductId, orgId],
  );
  if (!cp) return null;
  const { rows: [product] } = await client.query(
    "SELECT id FROM products WHERE id = $1 AND store_id = $2",
    [productId, cp.store_id],
  );
  if (!product) return null;
  const { rows: [row] } = await client.query(
    "UPDATE competitor_products SET product_id = $2, updated_at = now() WHERE id = $1 RETURNING id, name, product_id",
    [competitorProductId, productId],
  );
  return row;
}

/** Record one price observation for a competitor (manual or test source). */
export async function recordPrice(client, orgId, input) {
  const parsed = competitorPriceInsertSchema.parse(input);
  const { rows: [row] } = await client.query(
    `INSERT INTO competitor_prices (org_id, store_id, competitor_id, product_id, price_minor, currency, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, price_minor, currency`,
    [orgId, parsed.storeId, parsed.competitorId, parsed.productId ?? null, parsed.priceMinor, parsed.currency, parsed.source],
  );
  return row;
}

function changeText(latest, previous) {
  if (previous === null || previous === undefined) return "First observation — no previous price to compare.";
  if (previous === 0) return "Previous price was zero — change cannot be computed.";
  const pct = (((latest - previous) / previous) * 100).toFixed(1);
  return `${latest > previous ? "+" : ""}${pct}% since the last observation`;
}

/**
 * Draft a competitor report. The findings are built from stored
 * rows only; the AI writes the summary prose from them. A
 * price_check needs at least one recorded observation, an
 * assortment report needs at least one entered product; a gap
 * report with no unmatched items says so plainly. Returns the
 * report row (born draft) and the job id.
 */
export async function draftCompetitorReport(client, orgId, { storeId, competitorId, kind, productId = null }) {
  const { rows: [competitor] } = await client.query(
    "SELECT id, name FROM competitors WHERE id = $1 AND store_id = $2",
    [competitorId, storeId],
  );
  if (!competitor) throw new Error("That competitor does not exist.");
  let findings = [];
  let subject = competitor.name;
  if (kind === "price_check") {
    if (!productId) throw new Error("Pick a product to compare.");
    const { rows: [product] } = await client.query(
      "SELECT p.name FROM products p WHERE p.id = $1 AND p.store_id = $2",
      [productId, storeId],
    );
    if (!product) throw new Error("That product does not exist.");
    const { rows: [variant] } = await client.query(
      "SELECT price_minor, currency FROM product_variants WHERE product_id = $1 AND status = 'active' ORDER BY created_at LIMIT 1",
      [productId],
    );
    const { rows: observations } = await client.query(
      `SELECT price_minor, currency FROM competitor_prices
        WHERE competitor_id = $1 AND product_id = $2 ORDER BY observed_at DESC, id DESC LIMIT 2`,
      [competitorId, productId],
    );
    if (observations.length === 0) throw new Error("No price observations yet — record one first.");
    const [latest, previous] = observations;
    findings = [
      { label: "Our price", value: variant ? formatPrice(variant.price_minor, variant.currency) : "No active variant" },
      { label: "Competitor price", value: formatPrice(latest.price_minor, latest.currency) },
      ...(previous ? [{ label: "Previous competitor price", value: formatPrice(previous.price_minor, previous.currency) }] : []),
      { label: "Change", value: changeText(latest.price_minor, previous?.price_minor ?? null) },
    ];
    subject = `${competitor.name} vs ${product.name}`;
  } else if (kind === "assortment") {
    const { rows: items } = await client.query(
      "SELECT name, price_minor, currency FROM competitor_products WHERE competitor_id = $1 ORDER BY name LIMIT 50",
      [competitorId],
    );
    if (items.length === 0) throw new Error("No assortment recorded yet — add a competitor product first.");
    findings = items.map((i) => ({
      label: i.name,
      value: i.price_minor === null || i.price_minor === undefined ? "Price not recorded" : formatPrice(i.price_minor, i.currency),
    }));
  } else if (kind === "gap") {
    const { rows: unmatched } = await client.query(
      "SELECT name, price_minor, currency FROM competitor_products WHERE competitor_id = $1 AND product_id IS NULL ORDER BY name LIMIT 50",
      [competitorId],
    );
    findings = unmatched.length === 0
      ? [{ label: "Result", value: "No unmatched products found" }]
      : unmatched.map((i) => ({
        label: i.name,
        value: i.price_minor === null || i.price_minor === undefined ? "Price not recorded" : formatPrice(i.price_minor, i.currency),
      }));
  } else {
    throw new Error(`Unknown report kind '${kind}'.`);
  }
  const parsed = competitorReportFindingsSchema.parse(findings);
  const facts = parsed.map((f) => `${f.label}: ${f.value}`).join("; ");
  const prompt = `Summarise this competitor research for the store owner in 2-3 sentences — ${subject}. Facts: ${facts}. Reword only — every number must come from these facts; never invent prices or claims.`;
  const job = await createAiJob(client, orgId, { storeId, kind: "text", provider: "test", input: { prompt } });
  let summary = null;
  // The job machine is queued -> running -> succeeded/failed: the
  // draft runs synchronously here, so walk both edges.
  await transitionAiJob(client, job.id, "running");
  try {
    const out = await createTestProvider().generateText({ prompt });
    summary = out.text;
    await transitionAiJob(client, job.id, "succeeded", { output: out, costMinor: 0 });
  } catch (err) {
    await transitionAiJob(client, job.id, "failed", { error: err.message });
    throw err;
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO competitor_reports (org_id, store_id, competitor_id, product_id, kind, summary, findings, status, ai_job_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'draft', $8) RETURNING id, kind, status`,
    [orgId, storeId, competitorId, productId, kind, summary, JSON.stringify(parsed), job.id],
  );
  return { report: row, jobId: job.id };
}

/** Move a report along its machine; null when it is not this org's or the edge does not exist. */
export async function transitionCompetitorReport(client, orgId, reportId, toStatus) {
  const { rows: [row] } = await client.query(
    "SELECT id, status FROM competitor_reports WHERE id = $1 AND org_id = $2",
    [reportId, orgId],
  );
  if (!row) return null;
  const { rows: [edge] } = await client.query(
    "SELECT 1 FROM state_transitions WHERE entity = 'competitor_reports' AND from_status IS NOT DISTINCT FROM $1 AND to_status = $2",
    [row.status, toStatus],
  );
  if (!edge) return null;
  const { rows: [updated] } = await client.query(
    "UPDATE competitor_reports SET status = $2, updated_at = now() WHERE id = $1 RETURNING id, kind, status",
    [reportId, toStatus],
  );
  return updated;
}
