// @botsteam-commerce/commerce-core — Master Spec v1.1 §36 delight UX.
//
// Facets live in the storefront's catalog reads (catalog.mjs); this
// module owns the writes: product comparison, the concierge quiz, and
// shoppable video. All three are guest-facing and honest by
// construction: comparison shows only real prices, ratings and stock;
// the quiz matches the live catalog and stores its answers + results
// so the recommendation is auditable; a video is born 'draft' and
// only a 'published' one ever renders (mirroring voice_assets).
import { walkMachine } from "./ai-manager.mjs";

export const UX_COMPARE_MAX = 4;
export const UX_QUIZ_MAX_RESULTS = 6;

export const UX_QUIZ_RECIPIENTS = ["myself", "someone_else"];
export const UX_QUIZ_OCCASIONS = ["birthday", "wedding", "festival", "just_because", "other"];
export const UX_VIDEO_STATUSES = ["draft", "approved", "published", "rejected"];

function uxError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// --- Stock: one product's sellable state, from real inventory rows.
// A variant with no inventory row is sellable (the store does not
// track stock for it); a variant is out only when every tracked row
// is exhausted. A product with no active variants is unavailable.
export function stockStatusSql(productAlias = "p") {
  return `(CASE
    WHEN NOT EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = ${productAlias}.id AND v.status = 'active') THEN 'unavailable'
    WHEN EXISTS (
      SELECT 1 FROM product_variants v WHERE v.product_id = ${productAlias}.id AND v.status = 'active'
      AND (NOT EXISTS (SELECT 1 FROM inventory_records ir WHERE ir.variant_id = v.id)
           OR EXISTS (SELECT 1 FROM inventory_records ir WHERE ir.variant_id = v.id AND ir.available_quantity - ir.reserved_quantity > 0))
    ) THEN 'in_stock'
    ELSE 'out_of_stock'
  END)`;
}

async function assertActiveProduct(client, storeId, productId) {
  const { rows: [product] } = await client.query(
    "SELECT id, slug, name FROM products WHERE id = $1 AND store_id = $2 AND status = 'active'",
    [productId, storeId],
  );
  if (!product) throw uxError("ux_product_not_found", "no such active product in this store");
  return product;
}

// --- Comparison ---

export async function getCompareList(client, orgId, storeId, sessionTokenHash) {
  const { rows: [list] } = await client.query(
    `INSERT INTO ux_compare_lists (org_id, store_id, session_token_hash)
     VALUES ($1, $2, $3)
     ON CONFLICT (org_id, store_id, session_token_hash) DO NOTHING
     RETURNING *`,
    [orgId, storeId, sessionTokenHash],
  );
  if (list) return list;
  const { rows: [existing] } = await client.query(
    "SELECT * FROM ux_compare_lists WHERE org_id = $1 AND store_id = $2 AND session_token_hash = $3",
    [orgId, storeId, sessionTokenHash],
  );
  return existing;
}

export async function addToCompare(client, orgId, storeId, sessionTokenHash, productId) {
  await assertActiveProduct(client, storeId, productId);
  const list = await getCompareList(client, orgId, storeId, sessionTokenHash);
  const { rows: [count] } = await client.query(
    "SELECT count(*)::int AS n FROM ux_compare_items WHERE list_id = $1",
    [list.id],
  );
  const { rows: [existing] } = await client.query(
    "SELECT id FROM ux_compare_items WHERE list_id = $1 AND product_id = $2",
    [list.id, productId],
  );
  if (existing) return list;
  if (count.n >= UX_COMPARE_MAX) {
    throw uxError("ux_compare_full", `comparison holds at most ${UX_COMPARE_MAX} products — remove one first`);
  }
  await client.query(
    "INSERT INTO ux_compare_items (org_id, list_id, product_id) VALUES ($1, $2, $3)",
    [orgId, list.id, productId],
  );
  return list;
}

export async function removeFromCompare(client, orgId, storeId, sessionTokenHash, productId) {
  const list = await getCompareList(client, orgId, storeId, sessionTokenHash);
  await client.query("DELETE FROM ux_compare_items WHERE list_id = $1 AND product_id = $2", [list.id, productId]);
  return list;
}

export async function listCompareProducts(client, orgId, storeId, sessionTokenHash) {
  const list = await getCompareList(client, orgId, storeId, sessionTokenHash);
  const { rows } = await client.query(
    `SELECT p.id, p.slug, p.name, p.description,
            MIN(v.price_minor) AS price_minor, COUNT(DISTINCT v.id)::int AS variant_count,
            (SELECT AVG(rating)::float FROM reviews WHERE product_id = p.id AND status = 'approved') AS average_rating,
            (SELECT COUNT(*)::int FROM reviews WHERE product_id = p.id AND status = 'approved') AS review_count,
            ${stockStatusSql("p")} AS stock_status
     FROM ux_compare_items ci
     JOIN products p ON p.id = ci.product_id
     JOIN product_variants v ON v.product_id = p.id AND v.status = 'active'
     WHERE ci.list_id = $1
     GROUP BY p.id, ci.created_at
     ORDER BY ci.created_at ASC`,
    [list.id],
  );
  void orgId;
  return rows;
}

// --- Concierge quiz ---

export async function runQuiz(client, orgId, storeId, sessionTokenHash, { recipient, occasion, maxPriceMinor = null, categorySlug = null } = {}) {
  if (!UX_QUIZ_RECIPIENTS.includes(recipient)) throw uxError("ux_quiz_bad_recipient", "recipient is myself or someone_else");
  if (!UX_QUIZ_OCCASIONS.includes(occasion)) throw uxError("ux_quiz_bad_occasion", "occasion is birthday, wedding, festival, just_because or other");
  if (maxPriceMinor !== null && (!Number.isInteger(maxPriceMinor) || maxPriceMinor < 0)) {
    throw uxError("ux_quiz_bad_budget", "the budget must be a whole number of minor units, or empty");
  }
  if (categorySlug !== null && categorySlug !== "") {
    const { rows: [cat] } = await client.query(
      `SELECT c.id FROM collections c WHERE c.store_id = $1 AND c.kind = 'category' AND c.slug = $2 AND c.status = 'published'`,
      [storeId, categorySlug],
    );
    if (!cat) throw uxError("ux_quiz_bad_category", "no such published category in this store");
  }
  const params = [storeId];
  const where = ["p.store_id = $1", "p.status = 'active'", "v.status = 'active'"];
  const joins = ["JOIN product_variants v ON v.product_id = p.id"];
  if (categorySlug) {
    params.push(categorySlug);
    joins.push(`JOIN collection_products cp ON cp.product_id = p.id JOIN collections c ON c.id = cp.collection_id AND c.kind = 'category' AND c.slug = $${params.length}`);
  }
  if (maxPriceMinor !== null) {
    params.push(maxPriceMinor);
    where.push(`v.price_minor <= $${params.length}`);
  }
  const { rows } = await client.query(
    `SELECT p.id, p.slug, p.name, p.description, MIN(v.price_minor) AS price_minor,
            (SELECT AVG(rating)::float FROM reviews WHERE product_id = p.id AND status = 'approved') AS average_rating,
            (SELECT COUNT(*)::int FROM reviews WHERE product_id = p.id AND status = 'approved') AS review_count
     FROM products p ${joins.join(" ")}
     WHERE ${where.join(" AND ")}
     GROUP BY p.id
     ORDER BY average_rating DESC NULLS LAST, price_minor ASC, p.slug ASC
     LIMIT ${UX_QUIZ_MAX_RESULTS}`,
    params,
  );
  const { rows: [session] } = await client.query(
    `INSERT INTO ux_quiz_sessions (org_id, store_id, session_token_hash, recipient, occasion, max_price_minor, category_slug, result_product_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb) RETURNING *`,
    [orgId, storeId, sessionTokenHash, recipient, occasion, maxPriceMinor, categorySlug || null, JSON.stringify(rows.map((r) => r.id))],
  );
  return { session, products: rows };
}

// --- Shoppable video ---

export async function createVideo(client, orgId, storeId, productId, { videoUrl, title, caption = null, thumbnailUrl = null } = {}) {
  await assertActiveProduct(client, storeId, productId);
  if (typeof videoUrl !== "string" || !videoUrl.startsWith("https://")) {
    throw uxError("ux_video_bad_url", "the video URL must be an https link");
  }
  if (typeof title !== "string" || title.trim().length < 1 || title.trim().length > 200) {
    throw uxError("ux_video_bad_title", "the video title must be 1–200 characters");
  }
  if (thumbnailUrl !== null && (typeof thumbnailUrl !== "string" || !thumbnailUrl.startsWith("https://"))) {
    throw uxError("ux_video_bad_thumbnail", "the thumbnail URL must be an https link");
  }
  const { rows: [video] } = await client.query(
    `INSERT INTO ux_product_videos (org_id, store_id, product_id, video_url, title, caption, thumbnail_url)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [orgId, storeId, productId, videoUrl, title.trim(), caption, thumbnailUrl],
  );
  return video;
}

export async function setVideoStatus(client, orgId, videoId, to) {
  if (!UX_VIDEO_STATUSES.includes(to)) throw uxError("ux_video_bad_status", "status is draft, approved, published or rejected");
  const { rows: [video] } = await client.query("SELECT * FROM ux_product_videos WHERE id = $1", [videoId]);
  if (!video) throw uxError("ux_video_not_found", "no such video");
  void orgId;
  return walkMachine(client, "ux_product_videos", "ux_product_videos", videoId, to);
}

export async function listPublishedVideos(client, storeId, productId) {
  const { rows } = await client.query(
    `SELECT * FROM ux_product_videos WHERE store_id = $1 AND product_id = $2 AND status = 'published' ORDER BY sort_order ASC, created_at ASC`,
    [storeId, productId],
  );
  return rows;
}

export async function listVideosForAdmin(client, orgId, storeId) {
  const { rows } = await client.query(
    `SELECT v.*, p.name AS product_name, p.slug AS product_slug
     FROM ux_product_videos v JOIN products p ON p.id = v.product_id
     WHERE v.store_id = $1 ORDER BY v.created_at DESC`,
    [storeId],
  );
  void orgId;
  return rows;
}

// --- Bundles on the PDP ---

export async function listApprovedBundlesForProduct(client, storeId, productId) {
  const { rows: variants } = await client.query(
    "SELECT id FROM product_variants WHERE product_id = $1 AND status = 'active'",
    [productId],
  );
  if (variants.length === 0) return [];
  const probes = variants.map((v) => JSON.stringify([v.id]));
  const { rows: bundles } = await client.query(
    `SELECT * FROM d2c_bundles WHERE store_id = $1 AND status = 'approved'
     AND member_variant_ids @> ANY($2::jsonb[]) ORDER BY created_at ASC`,
    [storeId, probes],
  );
  for (const bundle of bundles) {
    const { rows: members } = await client.query(
      `SELECT v.id AS variant_id, v.price_minor, v.currency, p.id AS product_id, p.name AS product_name, p.slug AS product_slug
       FROM product_variants v JOIN products p ON p.id = v.product_id
       WHERE v.id = ANY($1::uuid[]) ORDER BY p.name ASC`,
      [bundle.member_variant_ids],
    );
    bundle.members = members;
  }
  return bundles;
}
