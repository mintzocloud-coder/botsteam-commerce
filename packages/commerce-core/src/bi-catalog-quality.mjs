// bi-catalog-quality.mjs — Wave 0061 BI Wave 1: Catalog Quality Scoring.
//
// Per-product completeness / quality score, 0–100, with the
// per-dimension breakdown stored in bi_catalog_scores.dimensions
// (never a single opaque number). Read-only engine: it aggregates
// live catalog data and records scores; it never changes products,
// prices, or offers. It never BEGINs or COMMITs — the caller owns
// the transaction (and the org context, via asOrg / withOrgTx,
// exactly like every other engine). Errors are Error objects with
// a .code property.
//
// Dimension weights (must sum to 100 — asserted by the test):
//
//   title           15  name non-blank AND description non-blank
//                       (products.name / products.description)
//   images          20  >= 1 primary image AND >= 2 images total
//                       (product_media, media_type = 'image')
//   variants        20  >= 1 variant; every variant has a non-blank
//                       SKU, price_minor > 0, and an
//                       inventory_records row (stock state known).
//                       product_variants carries NO stock column —
//                       stock state lives in inventory_records
//                       (available/reserved quantity) and in
//                       supplier_offers.stock_status.
//   seo             15  meta_title present in seo_overrides AND a
//                       description present — either
//                       products.description or a
//                       seo_overrides.meta_description. The
//                       description predicate is the same one
//                       multi-store runSeoChecklist uses (a product
//                       counts as described when its description
//                       is non-blank OR an seo_overrides row
//                       carries a meta_description); the store-level
//                       function itself is NOT reused because it
//                       writes store_seo_checks rows, which a
//                       read-only per-product scorer must not do.
//                       products has NO meta_title /
//                       meta_description columns — SEO lives only
//                       in seo_overrides (migration 0044).
//   brand           10  products.brand_id present. The P2 brand
//                       checks (p2_brand_checks / store_brand_kits)
//                       are STORE-scoped, not per-product — there
//                       is no per-product brand-kit data source, so
//                       the per-product brand dimension is the
//                       brand assignment itself.
//   primaryOffer    10  a supplier_offers row with is_primary for
//                       any variant of the product.
//   collection      10  the product is in >= 1 collection /
//                       category via collection_products.
//   importValidation 0  INFORMATIONAL, never moves the score.
//                       Import validation results live in
//                       import_job_rows, which carry no product_id
//                       — only the raw spreadsheet row (raw JSONB,
//                       keyed by canonical column names, so a
//                       Products-sheet row carries product_id and
//                       handle) — and only failed / retry rows are
//                       persisted. So this dimension reports "fail"
//                       when a failed import row references this
//                       product (matched on raw product_id or raw
//                       handle = products.slug), and "unknown"
//                       otherwise: no failed row recorded for the
//                       product. It is NOT a second import
//                       validator — it reuses imports.mjs results
//                       where they exist. The live-data dimensions
//                       above already cover what import validation
//                       would flag (missing title, price, images,
//                       SEO), so a failed import row is evidence,
//                       not a double penalty.
//   attributes      0  INFORMATIONAL, never moves the score.
//                       Pass when every REQUIRED attribute of the
//                       product's ACTIVE pim_attribute_sets has a
//                       product-level pim_attribute_values row;
//                       fail when some required attribute is
//                       missing; unknown (with a named reason) when
//                       the product's store has no active attribute
//                       set at all. A variant-level value does not
//                       satisfy a required attribute — completeness
//                       is a product-level claim. Added by the PIM
//                       wave (0064); weight 0 keeps the scored
//                       weights summing to 100 and every existing
//                       weight identical.
//
// A dimension with no data source is reported "unknown" with a
// named reason, never scored 0 and never guessed. Today that is
// importValidation (when no failed import row references the
// product) and attributes (when the store has no active attribute
// set); every scored dimension has a verified live source.
//
// Recompute triggers: scoreCatalog is the function the scheduler
// job catalog_quality_recompute calls (coordinator wires it).
// There is NO per-save / import-commit hook in this module: the
// only catalog write path is commitImportJob in imports.mjs (there
// is no standalone product-save function), and wiring scoring into
// that shared flow would risk the import commit itself. Recompute
// is on-demand (scoreProduct / scoreCatalog) + scheduled; a
// per-save hook is a follow-up for the coordinator.
// This scoring system is THE one — the PIM wave (0064) builds on
// it, it does not replace it.

function catalogError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const DIMENSION_WEIGHTS = Object.freeze({
  title: 15,
  images: 20,
  variants: 20,
  seo: 15,
  brand: 10,
  primaryOffer: 10,
  collection: 10,
  // Informational only — never moves the 0–100 score.
  importValidation: 0,
  attributes: 0,
});

// The scored weights sum to 100; importValidation and attributes
// are weight 0 and excluded from the sum by construction (they are
// listed here so the breakdown always names them).
export const TOTAL_WEIGHT = Object.values(DIMENSION_WEIGHTS).reduce((sum, w) => sum + w, 0);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function resolveDate(date) {
  if (date === undefined || date === null) return new Date().toISOString().slice(0, 10);
  if (typeof date !== "string" || !DATE_RE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    throw catalogError("invalid_date", "date must be a YYYY-MM-DD calendar date");
  }
  return date;
}

function requireId(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw catalogError("invalid_arg", `${name} is required`);
  }
  return value;
}

function dim(points, max, passed, extra = {}) {
  return {
    points,
    max,
    passed,
    status: passed ? "pass" : "fail",
    ...extra,
  };
}

function unknownDim(reason, extra = {}) {
  return { points: 0, max: 0, passed: false, status: "unknown", reason, ...extra };
}

async function loadProduct(client, orgId, productId) {
  const { rows: [product] } = await client.query(
    `SELECT p.id, p.store_id, p.slug, p.name, p.description, p.brand_id
     FROM products p JOIN stores s ON s.id = p.store_id
     WHERE p.id = $1 AND s.org_id = $2`,
    [productId, orgId],
  );
  if (!product) throw catalogError("product_not_found", `no product ${productId} in this org`);
  return product;
}

async function computeDimensions(client, orgId, product) {
  const dimensions = {};

  // title — products.name is NOT NULL but may be blank; description is nullable.
  const hasName = typeof product.name === "string" && product.name.trim() !== "";
  const hasDescription = typeof product.description === "string" && product.description.trim() !== "";
  dimensions.title = dim(
    hasName && hasDescription ? DIMENSION_WEIGHTS.title : 0,
    DIMENSION_WEIGHTS.title,
    hasName && hasDescription,
    { details: { hasName, hasDescription } },
  );

  // images — primary image + count, image media only (product_media
  // also holds video / model rows, which are not PDP images).
  const { rows: [media] } = await client.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE is_primary)::int AS primary_count
     FROM product_media WHERE product_id = $1 AND org_id = $2 AND media_type = 'image'`,
    [product.id, orgId],
  );
  const hasPrimaryImage = media.primary_count > 0;
  const imagesPass = media.total > 0 && hasPrimaryImage && media.total >= 2;
  dimensions.images = dim(
    imagesPass ? DIMENSION_WEIGHTS.images : 0,
    DIMENSION_WEIGHTS.images,
    imagesPass,
    { details: { totalImages: media.total, primaryImages: media.primary_count } },
  );

  // variants — every variant complete: non-blank SKU, priced, and a
  // stock state on record (inventory_records row for the variant).
  const { rows: variants } = await client.query(
    `SELECT v.id, v.sku, v.price_minor,
            EXISTS (SELECT 1 FROM inventory_records r WHERE r.variant_id = v.id) AS has_stock
     FROM product_variants v WHERE v.product_id = $1 ORDER BY v.created_at`,
    [product.id],
  );
  const incompleteVariants = variants.filter(
    (v) => typeof v.sku !== "string" || v.sku.trim() === "" || !(Number(v.price_minor) > 0) || !v.has_stock,
  );
  const variantsPass = variants.length > 0 && incompleteVariants.length === 0;
  dimensions.variants = dim(
    variantsPass ? DIMENSION_WEIGHTS.variants : 0,
    DIMENSION_WEIGHTS.variants,
    variantsPass,
    {
      details: {
        variantCount: variants.length,
        incompleteVariants: incompleteVariants.map((v) => v.id),
      },
    },
  );

  // seo — same predicates as multi-store runSeoChecklist: a product
  // counts as described when products.description is non-blank OR
  // an seo_overrides row carries a meta_description. A meta_title
  // can only come from seo_overrides.
  const { rows: [seo] } = await client.query(
    `SELECT COUNT(*) FILTER (WHERE meta_title IS NOT NULL AND btrim(meta_title) <> '')::int AS titled,
            COUNT(*) FILTER (WHERE meta_description IS NOT NULL AND btrim(meta_description) <> '')::int AS described
     FROM seo_overrides WHERE product_id = $1 AND org_id = $2`,
    [product.id, orgId],
  );
  const hasMetaTitle = seo.titled > 0;
  const seoDescribed = hasDescription || seo.described > 0;
  const seoPass = hasMetaTitle && seoDescribed;
  dimensions.seo = dim(
    seoPass ? DIMENSION_WEIGHTS.seo : 0,
    DIMENSION_WEIGHTS.seo,
    seoPass,
    { details: { hasMetaTitle, hasDescription, hasMetaDescription: seo.described > 0 } },
  );

  // brand — products.brand_id present (FK guarantees the brand row exists).
  const hasBrand = product.brand_id !== null && product.brand_id !== undefined;
  dimensions.brand = dim(
    hasBrand ? DIMENSION_WEIGHTS.brand : 0,
    DIMENSION_WEIGHTS.brand,
    hasBrand,
    { details: { brandId: product.brand_id ?? null } },
  );

  // primaryOffer — a primary supplier offer mapped to any variant.
  const { rows: [offer] } = await client.query(
    `SELECT EXISTS (
       SELECT 1 FROM supplier_offers o
       JOIN product_variants v ON v.id = o.variant_id
       WHERE v.product_id = $1 AND o.is_primary
     ) AS has_primary`,
    [product.id],
  );
  dimensions.primaryOffer = dim(
    offer.has_primary ? DIMENSION_WEIGHTS.primaryOffer : 0,
    DIMENSION_WEIGHTS.primaryOffer,
    Boolean(offer.has_primary),
    { details: { hasPrimaryOffer: Boolean(offer.has_primary) } },
  );

  // collection — in at least one collection / category.
  const { rows: [coll] } = await client.query(
    "SELECT EXISTS (SELECT 1 FROM collection_products WHERE product_id = $1) AS assigned",
    [product.id],
  );
  dimensions.collection = dim(
    coll.assigned ? DIMENSION_WEIGHTS.collection : 0,
    DIMENSION_WEIGHTS.collection,
    Boolean(coll.assigned),
    { details: { assigned: Boolean(coll.assigned) } },
  );

  // importValidation — reuse of imports.mjs results where they
  // exist (see header). Only failed / retry rows persist, matched
  // on the raw row's product_id or handle (= products.slug).
  const { rows: [failedRow] } = await client.query(
    `SELECT r.sheet, r.row_number, r.error, j.filename, j.created_at
     FROM import_job_rows r JOIN import_jobs j ON j.id = r.job_id
     WHERE j.org_id = $1 AND j.store_id = $2 AND r.status = 'failed'
       AND (r.raw ->> 'product_id' = $3 OR r.raw ->> 'handle' = $4)
     ORDER BY j.created_at DESC, r.row_number DESC LIMIT 1`,
    [orgId, product.store_id, product.id, product.slug],
  );
  if (failedRow) {
    dimensions.importValidation = {
      points: 0,
      max: 0,
      passed: false,
      status: "fail",
      reason: "a failed import row references this product",
      details: {
        sheet: failedRow.sheet,
        rowNumber: failedRow.row_number,
        filename: failedRow.filename,
        errors: failedRow.error ?? null,
      },
    };
  } else {
    dimensions.importValidation = unknownDim(
      "no failed import row references this product — import_job_rows persist only failed/retry rows and carry no product_id, so there is no per-product validation result to reuse",
    );
  }

  // attributes — informational (weight 0): pass when every REQUIRED
  // attribute of the product's ACTIVE sets has a product-level
  // value; fail when some required attribute is missing; unknown
  // when the store has no active attribute set at all. A
  // variant-level value does not satisfy a required attribute.
  const { rows: [activeSets] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM pim_attribute_sets
     WHERE org_id = $1 AND store_id = $2 AND status = 'active'`,
    [orgId, product.store_id],
  );
  if (activeSets.n === 0) {
    dimensions.attributes = unknownDim(
      "no active attribute set for this product's store — there is no required-attribute list to check against",
      { details: { requiredAttributes: [], missingAttributes: [] } },
    );
  } else {
    const { rows: requiredAttrs } = await client.query(
      `SELECT a.id, a.key FROM pim_attributes a
       JOIN pim_attribute_sets s ON s.id = a.attribute_set_id
       WHERE a.org_id = $1 AND a.store_id = $2 AND s.status = 'active' AND a.required
       ORDER BY a.key`,
      [orgId, product.store_id],
    );
    const { rows: valued } = await client.query(
      `SELECT attribute_id FROM pim_attribute_values
       WHERE org_id = $1 AND product_id = $2 AND variant_id IS NULL`,
      [orgId, product.id],
    );
    const valuedIds = new Set(valued.map((r) => r.attribute_id));
    const missing = requiredAttrs.filter((a) => !valuedIds.has(a.id)).map((a) => a.key);
    dimensions.attributes = dim(
      0,
      0,
      missing.length === 0,
      {
        details: {
          requiredAttributes: requiredAttrs.map((a) => a.key),
          missingAttributes: missing,
        },
      },
    );
  }

  return dimensions;
}

function normalizeScoreRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    productId: row.product_id,
    scoreDate: row.score_date instanceof Date ? row.score_date.toISOString().slice(0, 10) : row.score_date,
    score: row.score,
    dimensions: row.dimensions,
    computedAt: row.computed_at instanceof Date ? row.computed_at.toISOString() : row.computed_at,
  };
}

// Score one product, upserting its bi_catalog_scores row for the
// date. Returns { productId, score, dimensions }.
export async function scoreProduct(client, orgId, productId, { date } = {}) {
  requireId(orgId, "orgId");
  requireId(productId, "productId");
  const scoreDate = resolveDate(date);
  const product = await loadProduct(client, orgId, productId);
  const dimensions = await computeDimensions(client, orgId, product);
  const score = Object.values(dimensions).reduce((sum, d) => sum + (d.points ?? 0), 0);
  const { rows: [row] } = await client.query(
    `INSERT INTO bi_catalog_scores (org_id, store_id, product_id, score_date, score, dimensions)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     ON CONFLICT (org_id, product_id, score_date)
     DO UPDATE SET store_id = EXCLUDED.store_id, score = EXCLUDED.score,
                   dimensions = EXCLUDED.dimensions, computed_at = now()
     RETURNING *`,
    [orgId, product.store_id, product.id, scoreDate, score, JSON.stringify(dimensions)],
  );
  void row;
  return { productId: product.id, score, dimensions };
}

// Score every product of a store. Returns { scored, averageScore,
// worst } with worst-first ordering. averageScore is null when the
// store has no products.
export async function scoreCatalog(client, orgId, { storeId, date } = {}) {
  requireId(orgId, "orgId");
  requireId(storeId, "storeId");
  const scoreDate = resolveDate(date);
  const { rows: [store] } = await client.query(
    "SELECT id FROM stores WHERE id = $1 AND org_id = $2",
    [storeId, orgId],
  );
  if (!store) throw catalogError("store_not_found", `no store ${storeId} in this org`);
  const { rows: products } = await client.query(
    "SELECT id FROM products WHERE store_id = $1 ORDER BY created_at",
    [storeId],
  );
  const results = [];
  for (const product of products) {
    results.push(await scoreProduct(client, orgId, product.id, { date: scoreDate }));
  }
  results.sort((a, b) => a.score - b.score || (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0));
  const averageScore = results.length === 0
    ? null
    : Math.round(results.reduce((sum, r) => sum + r.score, 0) / results.length);
  return { scored: results.length, averageScore, worst: results };
}

// Latest score row for a product, or null. Org-scoped: another
// org's scores are invisible.
export async function getProductScore(client, orgId, productId) {
  requireId(orgId, "orgId");
  requireId(productId, "productId");
  const { rows: [row] } = await client.query(
    `SELECT * FROM bi_catalog_scores
     WHERE org_id = $1 AND product_id = $2
     ORDER BY score_date DESC, computed_at DESC LIMIT 1`,
    [orgId, productId],
  );
  return normalizeScoreRow(row);
}

// List recorded scores. worstFirst orders worst (lowest score)
// first; otherwise newest date first. Org-scoped.
export async function listCatalogScores(client, orgId, { storeId = null, date = null, limit = 50, worstFirst = false } = {}) {
  requireId(orgId, "orgId");
  const scoreDate = date === null || date === undefined ? null : resolveDate(date);
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 500);
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId) {
    params.push(storeId);
    conditions.push(`store_id = $${params.length}`);
  }
  if (scoreDate) {
    params.push(scoreDate);
    conditions.push(`score_date = $${params.length}`);
  }
  params.push(safeLimit);
  const orderBy = worstFirst
    ? "score ASC, score_date DESC, computed_at DESC"
    : "score_date DESC, score ASC, computed_at DESC";
  const { rows } = await client.query(
    `SELECT * FROM bi_catalog_scores WHERE ${conditions.join(" AND ")}
     ORDER BY ${orderBy} LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeScoreRow);
}
