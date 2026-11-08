// @botsteam-commerce/storefront — Wave 0065, BI Wave 2:
// Review sentiment admin pages.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { sentimentPage, sentimentProductPage,
//     sentimentRecomputeRoute } from "./bi65-sentiment-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the BI routes):
//   //   /admin/bi/sentiment/recompute -> sentimentRecomputeRoute(client, orgId, { form, memberId, traceId })
//   // handleAdmin GET:
//   //   /admin/bi/sentiment            -> sentimentPage(client, orgId, url)
//   //   /admin/bi/sentiment/product/:id -> sentimentProductPage(client, orgId, productId, url)
//   //   + ADMIN_NAV entry { href: "/admin/bi/sentiment", label: "Review Sentiment" }.
//   // The recompute POST is guarded by the bi.manage permission
//   // (denyWithoutPermission, same as the Wave 0061 BI routes).
//
// Honesty rules, enforced here, not just in the engine:
// - Every score is labelled model-scored (lexicon_v1) on the page
//   itself — never presented as verified customer sentiment.
// - Sentiment never triggers an action from this page: no
//   auto-delist, no auto-reply, no link from a negative score to
//   any write. The page is read-only apart from recompute.
// - An unscored review (no lexicon word matched) is stored as
//   score 0 / neutral with an empty matched-words list; the page
//   shows it as neutral, never as a measured 0.
//
// Conventions copied from cx-returns-pages.mjs: helpers
// (renderAdminPage / table / getStores / getOrgName /
// writeAdminAudit / denyWithoutPermission) are imported from
// ./admin.mjs — no local copies.

import { escapeHtml } from "./render.mjs";
import {
  renderAdminPage,
  table,
  getStores,
  getOrgName,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
import {
  SENTIMENT_METHOD,
  POSITIVE_THRESHOLD,
  NEGATIVE_THRESHOLD,
  listSentimentScores,
  listReviewSentiments,
  recomputeSentiment,
} from "../../../packages/commerce-core/src/bi-sentiment.mjs";

const METHOD_NOTE = `Scores are model-scored by a transparent word-list scorer (method ${SENTIMENT_METHOD}: score = (positive − negative) / (positive + negative); above ${POSITIVE_THRESHOLD} is positive, below ${NEGATIVE_THRESHOLD} is negative, otherwise neutral). They are NOT verified customer sentiment. Sentiment alone never triggers any action — no auto-delist, no auto-reply.`;

async function productNames(client, productIds) {
  const names = new Map();
  if (productIds.length === 0) return names;
  const { rows } = await client.query(
    `SELECT id, name FROM products WHERE id = ANY($1::uuid[])`,
    [productIds],
  );
  for (const row of rows) names.set(row.id, row.name);
  return names;
}

/** GET /admin/bi/sentiment — store summary + per-product distribution + trend. */
export async function sentimentPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const scores = await listSentimentScores(client, orgId, { storeId: storeId || null, limit: 100 });
  const names = await productNames(client, [...new Set(scores.map((s) => s.productId))]);
  const totalReviews = scores.reduce((sum, s) => sum + s.reviewCount, 0);
  const totalPositive = scores.reduce((sum, s) => sum + s.positiveCount, 0);
  const totalNegative = scores.reduce((sum, s) => sum + s.negativeCount, 0);
  const totalNeutral = scores.reduce((sum, s) => sum + s.neutralCount, 0);
  const weightedAvg = totalReviews === 0 ? null : scores.reduce((sum, s) => sum + s.avgScore * s.reviewCount, 0) / totalReviews;
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Review Sentiment</h1>
<p>${escapeHtml(METHOD_NOTE)}</p>
<form method="get" action="/admin/bi/sentiment"><label>Store <select name="store"><option value="">All stores</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
<form method="post" action="/admin/bi/sentiment/recompute">${storeId ? `<input type="hidden" name="store_id" value="${escapeHtml(storeId)}">` : ""}<button type="submit">Recompute sentiment</button></form>
<h2>Store summary</h2>
<p>${totalReviews === 0 ? "No scored reviews yet." : `Scored reviews: <strong>${totalReviews}</strong> — positive ${totalPositive}, neutral ${totalNeutral}, negative ${totalNegative}. Weighted average score: <strong>${weightedAvg === null ? "—" : weightedAvg.toFixed(2)}</strong> (model-scored, ${SENTIMENT_METHOD}).`}</p>
<h2>Per-product distribution + trend</h2>
${table(["Product", "Date", "Avg score", "Positive", "Neutral", "Negative", "Reviews", ""], scores.map((s) => [
  escapeHtml(names.get(s.productId) ?? s.productId),
  escapeHtml(s.scoreDate),
  s.avgScore.toFixed(2),
  String(s.positiveCount),
  String(s.neutralCount),
  String(s.negativeCount),
  String(s.reviewCount),
  `<a href="/admin/bi/sentiment/product/${s.productId}">Reviews</a>`,
]))}
<p><a href="/admin/bi/lifecycle">Product Lifecycle</a> &middot; <a href="/admin/bi/returns-prevention">Returns Prevention</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Review Sentiment", body }) };
}

/** GET /admin/bi/sentiment/product/:id — per-review scores + daily aggregates for one product. */
export async function sentimentProductPage(client, orgId, productId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const names = await productNames(client, [productId]);
  const productName = names.get(productId) ?? productId;
  const scores = await listSentimentScores(client, orgId, { productId, limit: 30 });
  const reviews = await listReviewSentiments(client, orgId, { productId, limit: 100 });
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Sentiment — ${escapeHtml(productName)}</h1>
<p>${escapeHtml(METHOD_NOTE)}</p>
<h2>Daily aggregates</h2>
${table(["Date", "Avg score", "Positive", "Neutral", "Negative", "Reviews"], scores.map((s) => [
  escapeHtml(s.scoreDate),
  s.avgScore.toFixed(2),
  String(s.positiveCount),
  String(s.neutralCount),
  String(s.negativeCount),
  String(s.reviewCount),
]))}
<h2>Per-review scores</h2>
${table(["Review", "Score", "Label", "Words matched"], reviews.map((r) => [
  escapeHtml(r.reviewId.slice(0, 8)),
  r.score === null ? "—" : Number(r.score).toFixed(2),
  escapeHtml(r.label),
  escapeHtml((r.wordsMatched ?? []).map((w) => `${w.word} (${w.polarity})`).join(", ") || "none — no lexicon word matched"),
]))}
<p><a href="/admin/bi/sentiment">Back to sentiment</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: `Sentiment — ${productName}`, body }) };
}

/** POST /admin/bi/sentiment/recompute — re-score reviews + re-aggregate (form: store_id, optional). */
export async function sentimentRecomputeRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "bi.manage");
  if (denied) return denied;
  const storeId = (form?.get("store_id") ?? "").trim() || null;
  try {
    const result = await recomputeSentiment(client, orgId, { storeId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_sentiment_scores", entityId: storeId ?? orgId, action: "bi_sentiment_recomputed", details: { scored: result.scored, products: result.products.length }, traceId });
    return { status: 303, redirect: "/admin/bi/sentiment" };
  } catch (err) {
    return sentimentPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}
