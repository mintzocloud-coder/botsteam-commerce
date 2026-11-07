// @botsteam-commerce/storefront — A+ content (Phase 6 workstream D).
//
// Rich PDP modules, Amazon-style: feature banners, comparison tables,
// image+text blocks, brand stories. Stored as ai_contents (kind
// 'a_plus', subject a product) so the draft-first machine applies:
// draft -> approved -> published, draft/approved -> rejected. Only a
// published module set ever renders on a PDP.
//
// THE CLAIM RULE: every claim in a module must trace to a product
// field. The generator may reword, never invent. The module structure
// is built from real fields — banner headline = product name,
// comparison rows = price / brand / category / SKU — and the AI only
// writes the brand-story prose, which is born a draft for the owner
// to approve. No price, discount, delivery date or stock claim is
// ever generated: the numbers come from the product and its variants.
// An image_text module only renders an image when it carries one;
// the auto-draft never invents an image URL.

import { escapeHtml, formatPrice } from "./render.mjs";
import { aPlusBodySchema } from "@botsteam-commerce/commerce-core";
import { createAiJob, transitionAiJob, createAiContent, transitionAiContent } from "../../../packages/ai/src/jobs.mjs";
import { createTestProvider } from "../../../packages/ai/src/test-provider.mjs";

/**
 * Draft an A+ module set for a product. The AI writes only the
 * brand-story prose from the product's real facts; the banner and
 * comparison modules are built from those facts directly. Returns
 * the content row (born draft) and the job id. Throws a plain
 * message when the product does not exist or generation fails.
 */
export async function draftAPlusContent(client, orgId, { storeId, productId }) {
  const { rows: [product] } = await client.query(
    `SELECT p.id, p.name, p.description, b.name AS brand_name
       FROM products p JOIN stores s ON s.id = p.store_id
       LEFT JOIN brands b ON b.id = s.brand_id
      WHERE p.id = $1 AND p.store_id = $2`,
    [productId, storeId],
  );
  if (!product) throw new Error("That product does not exist.");
  const { rows: variants } = await client.query(
    "SELECT sku, price_minor, currency FROM product_variants WHERE product_id = $1 AND status = 'active' ORDER BY created_at LIMIT 10",
    [productId],
  );
  const { rows: [category] } = await client.query(
    `SELECT c.title FROM collection_products cp
       JOIN collections c ON c.id = cp.collection_id
      WHERE cp.product_id = $1 AND c.kind = 'category'
      ORDER BY cp.position LIMIT 1`,
    [productId],
  );
  const first = variants[0] ?? null;
  const facts = [
    `name: ${product.name}`,
    product.description ? `description: ${product.description}` : null,
    product.brand_name ? `brand: ${product.brand_name}` : null,
    category ? `category: ${category.title}` : null,
    first ? `price: ${formatPrice(first.price_minor, first.currency)} (SKU ${first.sku})` : null,
  ].filter(Boolean).join("; ");
  const prompt = `Write a short brand story (2-3 sentences) for the product with these facts — ${facts}. Reword only: every claim must come from these facts; never invent features, prices, discounts, delivery dates or stock claims.`;
  const job = await createAiJob(client, orgId, { storeId, kind: "text", provider: "test", input: { prompt } });
  let story = null;
  // The job machine is queued -> running -> succeeded/failed: the
  // draft runs synchronously here, so walk both edges.
  await transitionAiJob(client, job.id, "running");
  try {
    const out = await createTestProvider().generateText({ prompt });
    story = out.text;
    await transitionAiJob(client, job.id, "succeeded", { output: out, costMinor: 0 });
  } catch (err) {
    await transitionAiJob(client, job.id, "failed", { error: err.message });
    throw err;
  }
  const comparisonRows = [
    first ? { label: "Price", value: formatPrice(first.price_minor, first.currency) } : null,
    product.brand_name ? { label: "Brand", value: product.brand_name } : null,
    category ? { label: "Category", value: category.title } : null,
    first ? { label: "SKU", value: first.sku } : null,
  ].filter(Boolean);
  const modules = [
    { type: "banner", headline: product.name, ...(product.description ? { subheadline: product.description } : {}) },
    ...(comparisonRows.length > 0 ? [{ type: "comparison", rows: comparisonRows }] : []),
    { type: "brand_story", story },
  ];
  const body = aPlusBodySchema.parse({ modules, aiNote: story });
  const content = await createAiContent(client, orgId, {
    storeId, kind: "a_plus", subjectType: "product", subjectId: productId, jobId: job.id, body,
  });
  return { content, jobId: job.id };
}

/**
 * The published A+ set for a product, or null. Drafts never resolve,
 * and a body that no longer validates never renders (fail-closed).
 */
export async function getPublishedAPlus(client, productId) {
  const { rows: [row] } = await client.query(
    `SELECT id, body, status FROM ai_contents
      WHERE kind = 'a_plus' AND subject_type = 'product' AND subject_id = $1 AND status = 'published'
      ORDER BY updated_at DESC LIMIT 1`,
    [productId],
  );
  if (!row) return null;
  const parsed = aPlusBodySchema.safeParse(row.body);
  if (!parsed.success) return null;
  return { ...row, body: parsed.data };
}

/** Move an A+ content along the machine; null when it is not this org's or the edge does not exist. */
export async function transitionAPlus(client, orgId, contentId, toStatus) {
  const { rows: [row] } = await client.query(
    "SELECT id FROM ai_contents WHERE id = $1 AND org_id = $2 AND kind = 'a_plus'",
    [contentId, orgId],
  );
  if (!row) return null;
  return transitionAiContent(client, contentId, toStatus);
}

/** Render a published A+ set as PDP HTML. Every value is escaped; the caller passes the pre-rendered HTML to the page. */
export function renderAPlusSection(content) {
  const blocks = content.body.modules.map((m) => {
    if (m.type === "banner") {
      return `<section class="a-plus a-plus-banner"><h2>${escapeHtml(m.headline)}</h2>${m.subheadline ? `<p>${escapeHtml(m.subheadline)}</p>` : ""}</section>`;
    }
    if (m.type === "comparison") {
      return `<section class="a-plus a-plus-comparison"><h2>${escapeHtml(m.title ?? "At a glance")}</h2><table>${m.rows.map((r) => `<tr><th>${escapeHtml(r.label)}</th><td>${escapeHtml(r.value)}</td></tr>`).join("")}</table></section>`;
    }
    if (m.type === "image_text") {
      return `<section class="a-plus a-plus-image-text"><h2>${escapeHtml(m.heading)}</h2>${m.imageUrl ? `<img src="${escapeHtml(m.imageUrl)}" alt="${escapeHtml(m.heading)}">` : ""}<p>${escapeHtml(m.body)}</p></section>`;
    }
    if (m.type === "brand_story") {
      return `<section class="a-plus a-plus-brand-story"><h2>${escapeHtml(m.heading ?? "Our story")}</h2><p>${escapeHtml(m.story)}</p></section>`;
    }
    return "";
  }).join("\n");
  return `<div class="a-plus-content">\n${blocks}\n</div>`;
}
