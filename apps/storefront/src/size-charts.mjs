// @botsteam-commerce/storefront — size charts (Phase 6 workstream C).
//
// A size chart is the store's own measurements for a category (or
// one product): rows of size labels with measurements, e.g.
// M | chest_cm=96, length_cm=68. Wrong sizes are the #1 return
// reason, so the chart must come from REAL measurements, and the AI
// draft is a starting point, never the source of truth:
// - source 'manual' or 'ai_draft'. An AI-drafted chart carries the
//   AI's advisory text in ai_draft (which sizes and which
//   measurements to include) — the numbers in the rows are always
//   the owner's own measurements, entered by hand.
// - A chart is born 'draft' and only a 'published' chart is ever
//   shown on a PDP, via draft -> approved -> published
//   (draft/approved -> rejected). Nothing auto-publishes.
// - Resolution: a product's own chart wins; otherwise the product's
//   category's published chart; otherwise nothing. A category here
//   is a collection of kind 'category'.
//
// The admin enters rows as one line per size:
//   M | chest_cm=96, length_cm=68
// parseSizeChartRows turns that into validated rows, with a
// plain-language error naming the bad line instead of a stack trace.

import { escapeHtml } from "./render.mjs";
import { sizeChartInsertSchema } from "@botsteam-commerce/commerce-core";
import { createAiJob, transitionAiJob } from "../../../packages/ai/src/jobs.mjs";
import { createTestProvider } from "../../../packages/ai/src/test-provider.mjs";

/**
 * Parse the admin's rows textarea: one size per line,
 * `M | chest_cm=96, length_cm=68`. Returns { ok, rows } or
 * { ok: false, error } with the offending line named.
 */
export function parseSizeChartRows(text) {
  const lines = String(text ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return { ok: false, error: "Add at least one size row, for example: M | chest_cm=96, length_cm=68" };
  const rows = [];
  for (const line of lines) {
    const [labelPart, measuresPart] = line.split("|").map((p) => p.trim());
    if (!labelPart || !measuresPart) {
      return { ok: false, error: `Line "${line}" needs the form SIZE | measurement=value, measurement=value` };
    }
    const measurements = {};
    for (const pair of measuresPart.split(",")) {
      const [key, value] = pair.split("=").map((p) => p.trim());
      const num = Number(value);
      if (!key || value === undefined || value === "" || !Number.isFinite(num) || num < 0) {
        return { ok: false, error: `Line "${line}": "${pair.trim()}" is not a measurement like chest_cm=96` };
      }
      measurements[key] = num;
    }
    if (Object.keys(measurements).length === 0) {
      return { ok: false, error: `Line "${line}" has no measurements` };
    }
    rows.push({ sizeLabel: labelPart, measurements });
  }
  return { ok: true, rows };
}

/** Create a chart from the owner's own measurements. Born 'draft'. */
export async function createSizeChart(client, orgId, { storeId, categoryId, name, rows, source = "manual", aiDraft = null }) {
  const parsed = sizeChartInsertSchema.parse({ storeId, categoryId: categoryId ?? null, name, source, aiDraft, rows });
  const { rows: [chart] } = await client.query(
    `INSERT INTO size_charts (org_id, store_id, category_id, name, source, ai_draft, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'draft') RETURNING id, name, source, status`,
    [orgId, parsed.storeId, parsed.categoryId, parsed.name, parsed.source, parsed.aiDraft],
  );
  for (let i = 0; i < parsed.rows.length; i += 1) {
    await client.query(
      "INSERT INTO size_chart_rows (org_id, chart_id, size_label, measurements, sort_order) VALUES ($1, $2, $3, $4::jsonb, $5)",
      [orgId, chart.id, parsed.rows[i].sizeLabel, JSON.stringify(parsed.rows[i].measurements), i],
    );
  }
  return chart;
}

/**
 * Draft a chart with the AI service: the AI advises which sizes and
 * which measurements to include, from the product's name and its
 * category — it never supplies the numbers. The owner still enters
 * the real measurements, and the chart is born 'draft' like any
 * other. Returns the chart; the ai_job row is the audit trail.
 */
export async function draftSizeChartWithAi(client, orgId, { storeId, productId = null, categoryId, name, rows }) {
  const product = productId
    ? (await client.query("SELECT name FROM products WHERE id = $1 AND store_id = $2", [productId, storeId])).rows[0]
    : null;
  const { rows: [category] } = await client.query(
    "SELECT title FROM collections WHERE id = $1 AND store_id = $2 AND kind = 'category'",
    [categoryId, storeId],
  );
  const prompt = `Suggest a size chart for the product "${product?.name ?? "product"}"${category ? ` in category "${category.title}"` : ""}: which sizes (for example S, M, L, XL) and which measurements (for example chest_cm, length_cm, waist_cm) should the chart list? Answer with the size labels and measurement names only — never invent measurement values.`;
  const job = await createAiJob(client, orgId, { storeId, kind: "text", provider: "test", input: { prompt } });
  let aiDraft = null;
  // The job machine is queued -> running -> succeeded/failed: the
  // draft runs synchronously here, so walk both edges.
  await transitionAiJob(client, job.id, "running");
  try {
    const out = await createTestProvider().generateText({ prompt });
    aiDraft = out.text;
    await transitionAiJob(client, job.id, "succeeded", { output: out, costMinor: 0 });
  } catch (err) {
    await transitionAiJob(client, job.id, "failed", { error: err.message });
    throw err;
  }
  const chart = await createSizeChart(client, orgId, { storeId, categoryId, name, rows, source: "ai_draft", aiDraft });
  return { chart, jobId: job.id };
}

/** Move a chart along its machine; null when the edge does not exist. */
export async function transitionSizeChart(client, chartId, toStatus) {
  const { rows: [chart] } = await client.query("SELECT id, status FROM size_charts WHERE id = $1", [chartId]);
  if (!chart) return null;
  const { rows: [edge] } = await client.query(
    "SELECT 1 FROM state_transitions WHERE entity = 'size_charts' AND from_status IS NOT DISTINCT FROM $1 AND to_status = $2",
    [chart.status, toStatus],
  );
  if (!edge) return null;
  const { rows: [row] } = await client.query(
    "UPDATE size_charts SET status = $2, updated_at = now() WHERE id = $1 RETURNING id, name, status",
    [chartId, toStatus],
  );
  return row;
}

/** Point a product at a chart (its own override). Upserts; returns the row. */
export async function assignSizeChartToProduct(client, orgId, productId, chartId) {
  const { rows: [row] } = await client.query(
    `INSERT INTO product_size_charts (product_id, chart_id, org_id) VALUES ($1, $2, $3)
     ON CONFLICT (product_id) DO UPDATE SET chart_id = EXCLUDED.chart_id RETURNING product_id, chart_id`,
    [productId, chartId, orgId],
  );
  return row;
}

/**
 * The published chart for a product: its own override first, then
 * its category's published chart, else null. Drafts never resolve.
 */
export async function getSizeChartForProduct(client, productId) {
  // The override wins outright; the category chart is the fallback.
  const { rows: [override] } = await client.query(
    `SELECT sc.id, sc.name FROM product_size_charts psc
       JOIN size_charts sc ON sc.id = psc.chart_id
      WHERE psc.product_id = $1 AND sc.status = 'published'`,
    [productId],
  );
  const { rows: [byCategory] } = await client.query(
    `SELECT sc.id, sc.name FROM collection_products cp
       JOIN size_charts sc ON sc.category_id = cp.collection_id
      WHERE cp.product_id = $1 AND sc.status = 'published'
      ORDER BY sc.created_at ASC LIMIT 1`,
    [productId],
  );
  const chosen = override ?? byCategory ?? null;
  if (!chosen) return null;
  const { rows: rows } = await client.query(
    "SELECT size_label, measurements FROM size_chart_rows WHERE chart_id = $1 ORDER BY sort_order ASC, created_at ASC",
    [chosen.id],
  );
  return { chart: chosen, rows };
}

/** The PDP section: a table of sizes and their measurements. */
export function renderSizeChartSection({ chart, rows }) {
  if (!rows || rows.length === 0) return "";
  const keys = [];
  for (const r of rows) {
    for (const k of Object.keys(r.measurements ?? {})) {
      if (!keys.includes(k)) keys.push(k);
    }
  }
  const head = ["Size", ...keys].map((h) => `<th>${escapeHtml(h)}</th>`).join("");
  const body = rows
    .map((r) => {
      const cells = keys.map((k) => `<td>${r.measurements?.[k] ?? "—"}</td>`).join("");
      return `<tr><td>${escapeHtml(r.size_label)}</td>${cells}</tr>`;
    })
    .join("\n");
  return `<h2>Size chart — ${escapeHtml(chart.name)}</h2>
<p class="muted">Measurements as listed by the store.</p>
<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}
