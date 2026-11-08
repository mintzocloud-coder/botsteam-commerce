// bi-sentiment.mjs — Wave 0065 BI Wave 2: lexicon sentiment over reviews.
//
// Transparent word-list scorer ('lexicon_v1'). The word lists live
// IN THIS FILE, the formula is named, and every stored score is
// labelled model-scored — never presented as verified customer
// sentiment. There are NO auto-actions from sentiment alone: no
// auto-delist, no auto-reply, nothing in this module writes to any
// table but bi_review_sentiment / bi_sentiment_scores.
//
// Formula (scoreReviewText):
//   score = (pos - neg) / (pos + neg)   when pos + neg > 0
//   score = null, label 'neutral', reason 'no_scored_words' when no
//   lexicon word matches; empty / blank text scores null with
//   reason 'empty_text' and never crashes.
// Label thresholds (named constants):
//   score >  POSITIVE_THRESHOLD (0.2)  -> 'positive'
//   score <  NEGATIVE_THRESHOLD (-0.2) -> 'negative'
//   otherwise                          -> 'neutral'
//
// Conventions (repo-wide): functions take (client, orgId, ...) first,
// never BEGIN/COMMIT (the caller owns the transaction); errors are
// Error objects with a `.code` property; dates bucketed as ::text.

export const SENTIMENT_METHOD = "lexicon_v1";
export const POSITIVE_THRESHOLD = 0.2;
export const NEGATIVE_THRESHOLD = -0.2;

// Transparent lexicon, versioned by method name. Deliberately plain
// English product-review vocabulary; a word matches only as a whole
// token (tokenised on non-letters), never as a substring.
export const POSITIVE_WORDS = Object.freeze([
  "excellent", "amazing", "great", "love", "loved", "perfect", "fantastic",
  "wonderful", "awesome", "brilliant", "superb", "outstanding", "delightful",
  "happy", "pleased", "satisfied", "impressed", "beautiful", "gorgeous",
  "comfortable", "durable", "reliable", "fast", "smooth", "easy", "helpful",
  "quality", "premium", "value", "recommend", "recommended", "best",
  "good", "nice", "fine", "sturdy", "soft", "lightweight", "accurate",
  "exactly", "flawless", "super", "enjoyed", "enjoy",
]);

export const NEGATIVE_WORDS = Object.freeze([
  "terrible", "awful", "horrible", "bad", "worst", "hate", "hated",
  "disappointed", "disappointing", "poor", "broken", "defective", "damaged",
  "faulty", "useless", "waste", "refund", "return", "scam", "fake",
  "cheap", "flimsy", "uncomfortable", "slow", "late", "wrong", "missing",
  "dirty", "stained", "torn", "ripped", "smelly", "noisy", "ugly",
  "overpriced", "misleading", "never", "avoid", "regret", "angry",
  "frustrated", "annoyed", "disgusting", "rubbish",
]);

const POSITIVE_SET = new Set(POSITIVE_WORDS);
const NEGATIVE_SET = new Set(NEGATIVE_WORDS);

function sentimentError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function requireId(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw sentimentError("invalid_id", `${name} is required`);
  }
  return value;
}

function resolveDate(date) {
  if (date === null || date === undefined) return new Date().toISOString().slice(0, 10);
  if (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return date;
  if (date instanceof Date && !Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10);
  throw sentimentError("invalid_date", "date must be a YYYY-MM-DD calendar date");
}

export function labelForScore(score) {
  if (score === null || score === undefined) return "neutral";
  if (score > POSITIVE_THRESHOLD) return "positive";
  if (score < NEGATIVE_THRESHOLD) return "negative";
  return "neutral";
}

/**
 * Pure lexicon scorer — no DB. Returns:
 * { score, label, method, positiveCount, negativeCount,
 *   wordsMatched: [{ word, polarity }], reason }
 * score is null (label 'neutral') when nothing scores, with a named
 * reason: 'empty_text' or 'no_scored_words'. Never throws on text.
 */
export function scoreReviewText(text) {
  const wordsMatched = [];
  if (text === null || text === undefined || typeof text !== "string" || text.trim() === "") {
    return { score: null, label: "neutral", method: SENTIMENT_METHOD, positiveCount: 0, negativeCount: 0, wordsMatched, reason: "empty_text" };
  }
  const tokens = text.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  let positiveCount = 0;
  let negativeCount = 0;
  for (const token of tokens) {
    if (POSITIVE_SET.has(token)) { positiveCount += 1; wordsMatched.push({ word: token, polarity: "positive" }); }
    else if (NEGATIVE_SET.has(token)) { negativeCount += 1; wordsMatched.push({ word: token, polarity: "negative" }); }
  }
  const total = positiveCount + negativeCount;
  if (total === 0) {
    return { score: null, label: "neutral", method: SENTIMENT_METHOD, positiveCount, negativeCount, wordsMatched, reason: "no_scored_words" };
  }
  const score = (positiveCount - negativeCount) / total;
  return { score, label: labelForScore(score), method: SENTIMENT_METHOD, positiveCount, negativeCount, wordsMatched, reason: null };
}

function normalizeReviewRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    productId: row.product_id,
    reviewId: row.review_id,
    score: row.score === null ? null : Number(row.score),
    label: row.label,
    method: row.method,
    wordsMatched: row.words_matched ?? [],
    createdAt: row.created_at,
  };
}

/** Score one review and upsert its bi_review_sentiment row. */
export async function scoreReview(client, orgId, reviewId) {
  requireId(orgId, "orgId");
  requireId(reviewId, "reviewId");
  const { rows: [review] } = await client.query(
    `SELECT id, store_id, product_id, body FROM reviews WHERE id = $1 AND org_id = $2`,
    [reviewId, orgId],
  );
  if (!review) throw sentimentError("review_not_found", `no review ${reviewId} in this org`);
  const scored = scoreReviewText(review.body);
  // The score column is NOT NULL: an unscored review (empty text
  // or no lexicon word) is stored as score 0 / label 'neutral'
  // with an empty words_matched list. The named reason
  // ('empty_text' / 'no_scored_words') lives on this function's
  // return value — the row itself never pretends a score was
  // measured when none was.
  const storedScore = scored.score === null ? 0 : scored.score;
  const { rows: [row] } = await client.query(
    `INSERT INTO bi_review_sentiment (org_id, store_id, product_id, review_id, score, label, method, words_matched)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
     ON CONFLICT (org_id, review_id)
     DO UPDATE SET store_id = EXCLUDED.store_id, product_id = EXCLUDED.product_id,
                   score = EXCLUDED.score, label = EXCLUDED.label,
                   method = EXCLUDED.method, words_matched = EXCLUDED.words_matched
     RETURNING *`,
    [orgId, review.store_id, review.product_id, review.id, storedScore, scored.label, SENTIMENT_METHOD, JSON.stringify(scored.wordsMatched)],
  );
  return { ...normalizeReviewRow(row), reason: scored.reason, positiveCount: scored.positiveCount, negativeCount: scored.negativeCount };
}

export async function getReviewSentiment(client, orgId, reviewId) {
  requireId(orgId, "orgId");
  requireId(reviewId, "reviewId");
  const { rows: [row] } = await client.query(
    `SELECT * FROM bi_review_sentiment WHERE org_id = $1 AND review_id = $2`,
    [orgId, reviewId],
  );
  return normalizeReviewRow(row);
}

/**
 * Aggregate scored reviews into bi_sentiment_scores for one product
 * and date. avg_score is the mean of stored scores (an unscored
 * review is stored as 0 / neutral — see scoreReview — so it pulls
 * the mean toward neutral rather than being dropped silently).
 * A product with no scored reviews gets no row — avg_score is NOT
 * NULL, so a zero-review row would have to invent a score.
 */
export async function aggregateProductSentiment(client, orgId, productId, { date } = {}) {
  requireId(orgId, "orgId");
  requireId(productId, "productId");
  const scoreDate = resolveDate(date);
  const { rows: [agg] } = await client.query(
    `SELECT store_id,
            COUNT(*)::int AS review_count,
            COUNT(*) FILTER (WHERE label = 'positive')::int AS positive_count,
            COUNT(*) FILTER (WHERE label = 'neutral')::int AS neutral_count,
            COUNT(*) FILTER (WHERE label = 'negative')::int AS negative_count,
            AVG(score) AS avg_score
       FROM bi_review_sentiment
      WHERE org_id = $1 AND product_id = $2
      GROUP BY store_id`,
    [orgId, productId],
  );
  if (!agg || agg.review_count === 0) return null;
  const avgScore = agg.avg_score === null ? 0 : Number(agg.avg_score);
  const { rows: [row] } = await client.query(
    `INSERT INTO bi_sentiment_scores (org_id, store_id, product_id, score_date, avg_score, positive_count, neutral_count, negative_count, review_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (org_id, store_id, product_id, score_date)
     DO UPDATE SET avg_score = EXCLUDED.avg_score, positive_count = EXCLUDED.positive_count,
                   neutral_count = EXCLUDED.neutral_count, negative_count = EXCLUDED.negative_count,
                   review_count = EXCLUDED.review_count
     RETURNING *`,
    [orgId, agg.store_id, productId, scoreDate, avgScore, agg.positive_count, agg.neutral_count, agg.negative_count, agg.review_count],
  );
  return row;
}

function normalizeScoreRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    productId: row.product_id,
    scoreDate: row.score_date instanceof Date ? row.score_date.toISOString().slice(0, 10) : row.score_date,
    avgScore: Number(row.avg_score),
    positiveCount: Number(row.positive_count),
    neutralCount: Number(row.neutral_count),
    negativeCount: Number(row.negative_count),
    reviewCount: Number(row.review_count),
    createdAt: row.created_at,
  };
}

export async function listSentimentScores(client, orgId, { storeId = null, productId = null, limit = 50 } = {}) {
  requireId(orgId, "orgId");
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 500);
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (productId) { params.push(productId); conditions.push(`product_id = $${params.length}`); }
  params.push(safeLimit);
  const { rows } = await client.query(
    `SELECT * FROM bi_sentiment_scores WHERE ${conditions.join(" AND ")} ORDER BY score_date DESC, product_id LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeScoreRow);
}

export async function listReviewSentiments(client, orgId, { storeId = null, productId = null, limit = 100 } = {}) {
  requireId(orgId, "orgId");
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (productId) { params.push(productId); conditions.push(`product_id = $${params.length}`); }
  params.push(safeLimit);
  const { rows } = await client.query(
    `SELECT * FROM bi_review_sentiment WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeReviewRow);
}

// Scheduler job function (coordinator registers as
// `sentiment_recompute`): score every review in scope, then
// aggregate each touched product. Returns { scored, products, date }.
export async function recomputeSentiment(client, orgId, { storeId = null, productId = null, date } = {}) {
  requireId(orgId, "orgId");
  const scoreDate = resolveDate(date);
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (productId) { params.push(productId); conditions.push(`product_id = $${params.length}`); }
  const { rows: reviews } = await client.query(
    `SELECT id FROM reviews WHERE ${conditions.join(" AND ")} ORDER BY created_at`,
    params,
  );
  const touched = new Set();
  for (const review of reviews) {
    const scored = await scoreReview(client, orgId, review.id);
    touched.add(scored.productId);
  }
  const products = [];
  for (const pid of touched) {
    const row = await aggregateProductSentiment(client, orgId, pid, { date: scoreDate });
    if (row) products.push(normalizeScoreRow(row));
  }
  return { scored: reviews.length, products, date: scoreDate };
}
