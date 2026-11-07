// @botsteam-commerce/commerce-core — Multi-Store Engine, part 1:
// lifecycle machine + portfolio dashboard + niche discovery +
// brand generation + page builder + theme library.
//
// Store lifecycle: draft → configured → tested → staged → live →
// (paused | archived). 'active' is a legacy sellable value kept in
// the stores CHECK — the machine governs the new lifecycle, and a
// store is sellable when live or (legacy) active.
//
// Authorization, from the design doc: going live and archiving are
// the owner's explicit yes — transitionStore walks the machine, but
// the staged→live and live→archived edges are only ever called
// from the admin route by the owner, never from an autonomous path.
// Configuration, QA, staging, draft content, and recommendations
// run freely inside the authority mode and are audited.

import { walkMachine } from "./ai-manager.mjs";
import { themeTokensSchema } from "./validation.mjs";

export const STORE_STATUSES = ["draft", "configured", "tested", "staged", "live", "active", "paused", "archived"];
export const NICHE_STATUSES = ["proposed", "accepted", "rejected"];
export const BRAND_KIT_STATUSES = ["draft", "approved", "applied"];
export const PAGE_STATUSES = ["draft", "published"];
export const PAGE_SECTION_TYPES = ["hero", "collection_grid", "product_feature", "story", "faq"];

function msError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

// The built-in defaults — these MUST match
// apps/storefront/src/theme.mjs DEFAULT_TOKENS. A palette or a
// library theme is a partial token set; it is merged over these
// defaults before validation, so a brand that only sets a primary
// color is valid, while a non-hex color still fails.
const DEFAULT_TOKENS = {
  colors: { background: "#ffffff", surface: "#f7f7f7", text: "#1a1a1a", muted: "#6b7280", primary: "#111827", accent: "#2563eb" },
  fonts: { body: "system-ui, sans-serif", heading: "system-ui, sans-serif" },
  spacing: { radius: "8px", containerMaxWidth: 1200 },
};

function mergeTokens(base, override) {
  const merged = {};
  for (const section of ["colors", "fonts", "spacing"]) {
    merged[section] = { ...(base?.[section] ?? {}), ...(override?.[section] ?? {}) };
  }
  return merged;
}

function resolveTokens(tokens) {
  // Merge over the defaults, then validate — so a theme that
  // leaves anything out still renders, while an invalid value
  // (a non-hex color) still fails.
  return themeTokensSchema.parse(mergeTokens(DEFAULT_TOKENS, tokens ?? {}));
}

function slugify(name) {
  return String(name).toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "store";
}

// --- Store lifecycle ---

export async function getStore(client, orgId, storeId) {
  const { rows: [row] } = await client.query("SELECT * FROM stores WHERE id = $1", [storeId]);
  if (!row) throw msError("store_not_found", "no such store");
  void orgId;
  return row;
}

export async function transitionStore(client, orgId, storeId, to) {
  const store = await getStore(client, orgId, storeId);
  void store;
  return walkMachine(client, "stores", "stores", storeId, to);
}

export async function listStoresPortfolio(client, orgId, { limit = 20, offset = 0 } = {}) {
  const pageSize = Math.max(1, Math.min(100, Number(limit) || 20));
  const pageOffset = Math.max(0, Number(offset) || 0);
  const { rows: [count] } = await client.query("SELECT COUNT(*)::int AS n FROM stores");
  const { rows: stores } = await client.query(
    `SELECT s.id, s.slug, s.name, s.status, s.default_currency,
            (SELECT hostname FROM domains d WHERE d.store_id = s.id AND d.is_primary LIMIT 1) AS primary_domain,
            (SELECT COUNT(*)::int FROM products p WHERE p.store_id = s.id) AS products,
            (SELECT COUNT(*)::int FROM merchant_orders o WHERE o.store_id = s.id) AS orders,
            (SELECT COUNT(*)::int FROM ai_incidents i WHERE i.store_id = s.id AND i.status IN ('open', 'investigating', 'recovering', 'failed')) AS open_incidents,
            (SELECT revenue_minor FROM ai_daily_truth t WHERE t.store_id = s.id ORDER BY t.date DESC LIMIT 1) AS latest_revenue_minor,
            (SELECT profit_minor FROM ai_daily_truth t WHERE t.store_id = s.id ORDER BY t.date DESC LIMIT 1) AS latest_profit_minor,
            (SELECT currency FROM ai_daily_truth t WHERE t.store_id = s.id ORDER BY t.date DESC LIMIT 1) AS latest_currency
       FROM stores s ORDER BY s.name LIMIT $1 OFFSET $2`,
    [pageSize, pageOffset],
  );
  const { rows: [opportunities] } = await client.query(
    "SELECT COUNT(*)::int AS n FROM ai_opportunities WHERE status IN ('new', 'researching', 'approved', 'planned', 'executing')",
  );
  void orgId;
  return {
    stores: stores.map((s) => ({
      ...s,
      latest_revenue_minor: s.latest_revenue_minor === null ? null : Number(s.latest_revenue_minor),
      latest_profit_minor: s.latest_profit_minor === null ? null : Number(s.latest_profit_minor),
    })),
    total: count.n,
    openOpportunities: opportunities.n,
    limit: pageSize,
    offset: pageOffset,
  };
}

// --- Niche discovery ---

// Score a niche from real evidence. Every input is a measured
// number the caller supplies (competitor rows, demand signals,
// landed-cost margins); the formula is fixed so the same evidence
// always scores the same. Weights: demand 40%, margin 25%,
// unsaturation 20%, low competition 15%.
export function scoreNiche(evidence) {
  const { competitorCount, demandIndex, avgMarginBps, saturationIndex } = evidence ?? {};
  const missing = [];
  if (!Number.isFinite(competitorCount)) missing.push("competitorCount");
  if (!Number.isFinite(demandIndex) || demandIndex < 0 || demandIndex > 100) missing.push("demandIndex (0–100)");
  if (!Number.isFinite(avgMarginBps) || avgMarginBps < 0) missing.push("avgMarginBps");
  if (!Number.isFinite(saturationIndex) || saturationIndex < 0 || saturationIndex > 100) missing.push("saturationIndex (0–100)");
  if (missing.length > 0) throw msError("niche_evidence_incomplete", `niche evidence is missing: ${missing.join(", ")}`);
  const marginScore = Math.min(100, avgMarginBps / 10);
  const competitionScore = Math.max(0, 100 - competitorCount * 10);
  const score = 0.40 * demandIndex + 0.25 * marginScore + 0.20 * (100 - saturationIndex) + 0.15 * competitionScore;
  return Math.round(Math.max(0, Math.min(100, score)) * 100) / 100;
}

export async function proposeNiche(client, orgId, { name, category, evidence }) {
  if (typeof name !== "string" || name.trim().length === 0 || name.trim().length > 200) {
    throw msError("invalid_niche_name", "niche name must be 1–200 characters");
  }
  if (typeof category !== "string" || category.trim().length === 0 || category.trim().length > 200) {
    throw msError("invalid_niche_category", "niche category must be 1–200 characters");
  }
  const score = scoreNiche(evidence);
  const { rows: [row] } = await client.query(
    `INSERT INTO store_niches (org_id, name, category, score, evidence)
     VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING *`,
    [orgId, name.trim(), category.trim(), score, JSON.stringify(evidence)],
  );
  return row;
}

export async function getNiche(client, orgId, nicheId) {
  const { rows: [row] } = await client.query("SELECT * FROM store_niches WHERE id = $1", [nicheId]);
  if (!row) throw msError("niche_not_found", "no such niche");
  void orgId;
  return row;
}

export async function listNiches(client, orgId, { status = null, limit = 20 } = {}) {
  const params = [];
  let where = "";
  if (status) {
    params.push(status);
    where = "WHERE status = $1";
  }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM store_niches ${where} ORDER BY score DESC, created_at DESC LIMIT $${params.length}`,
    params,
  );
  void orgId;
  return rows.map((r) => ({ ...r, score: Number(r.score) }));
}

export async function acceptNiche(client, orgId, nicheId, { storeSlug, storeName, currency = "USD", country = "US" } = {}) {
  const niche = await getNiche(client, orgId, nicheId);
  if (niche.status !== "proposed") throw msError("niche_not_proposed", `niche is ${niche.status}, not proposed`);
  const slug = slugify(storeSlug ?? niche.name);
  const name = (storeName ?? niche.name).trim();
  const brandSlug = `${slugify(niche.name)}-brand`;
  const { rows: [brand] } = await client.query(
    "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (org_id, slug) DO UPDATE SET name = EXCLUDED.name RETURNING id",
    [orgId, brandSlug, `${name} Brand`],
  );
  const { rows: [store] } = await client.query(
    `INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'draft') RETURNING *`,
    [orgId, brand.id, slug, name, currency, country],
  );
  await walkMachine(client, "store_niches", "store_niches", nicheId, "accepted");
  await client.query("UPDATE store_niches SET store_id = $2 WHERE id = $1", [nicheId, store.id]);
  return { niche: await getNiche(client, orgId, nicheId), store };
}

export async function rejectNiche(client, orgId, nicheId) {
  const niche = await getNiche(client, orgId, nicheId);
  if (niche.status !== "proposed") throw msError("niche_not_proposed", `niche is ${niche.status}, not proposed`);
  await walkMachine(client, "store_niches", "store_niches", nicheId, "rejected");
  return getNiche(client, orgId, nicheId);
}

// --- Brand generation ---

export async function createBrandKit(client, orgId, storeId, { names, story, palette, voice }) {
  await getStore(client, orgId, storeId);
  if (!Array.isArray(names) || names.length === 0 || names.some((n) => typeof n !== "string" || n.trim().length === 0)) {
    throw msError("invalid_brand_names", "brand kit needs at least one name candidate");
  }
  if (typeof story !== "string" || story.trim().length === 0) throw msError("invalid_brand_story", "brand kit needs a story");
  const parsed = themeTokensSchema.safeParse(mergeTokens(DEFAULT_TOKENS, palette ?? {}));
  if (!parsed.success) throw msError("invalid_palette", "brand palette is not a valid theme token set");
  const { rows: [row] } = await client.query(
    `INSERT INTO store_brand_kits (org_id, store_id, names, story, palette, voice)
     VALUES ($1, $2, $3::jsonb, $4, $5::jsonb, $6) RETURNING *`,
    [orgId, storeId, JSON.stringify(names.map((n) => n.trim())), story.trim(), JSON.stringify(parsed.data), voice ?? ""],
  );
  return row;
}

export async function getBrandKit(client, orgId, kitId) {
  const { rows: [row] } = await client.query("SELECT * FROM store_brand_kits WHERE id = $1", [kitId]);
  if (!row) throw msError("brand_kit_not_found", "no such brand kit");
  void orgId;
  return row;
}

export async function listBrandKits(client, orgId, storeId) {
  const { rows } = await client.query(
    "SELECT * FROM store_brand_kits WHERE store_id = $1 ORDER BY created_at DESC",
    [storeId],
  );
  void orgId;
  return rows;
}

export async function approveBrandKit(client, orgId, kitId) {
  const kit = await getBrandKit(client, orgId, kitId);
  if (kit.status !== "draft") throw msError("brand_kit_not_draft", `brand kit is ${kit.status}, not draft`);
  await walkMachine(client, "store_brand_kits", "store_brand_kits", kitId, "approved");
  return getBrandKit(client, orgId, kitId);
}

// Applying a kit saves its palette as a library theme, assigns it
// to the store, and turns its story into the store's story page
// (draft — the owner publishes it).
export async function applyBrandKit(client, orgId, kitId) {
  const kit = await getBrandKit(client, orgId, kitId);
  if (kit.status !== "approved") throw msError("brand_kit_not_approved", `brand kit is ${kit.status}, not approved`);
  const store = await getStore(client, orgId, kit.store_id);
  const themeName = `${store.name} brand theme`;
  const theme = await saveLibraryTheme(client, orgId, { name: themeName, tokens: kit.palette });
  await applyThemeToStore(client, orgId, store.id, theme.id, {});
  await createStorePage(client, orgId, store.id, {
    slug: "our-story",
    title: "Our Story",
    sections: [{ type: "story", content: { title: store.name, body: kit.story } }],
  }).catch((err) => {
    // A story page that already exists keeps its content; the kit
    // still applies. Anything else is a real failure.
    if (err.code !== "23505") throw err;
  });
  await walkMachine(client, "store_brand_kits", "store_brand_kits", kitId, "applied");
  return getBrandKit(client, orgId, kitId);
}

// --- Theme library ---

export async function saveLibraryTheme(client, orgId, { name, tokens }) {
  if (typeof name !== "string" || name.trim().length === 0 || name.trim().length > 200) {
    throw msError("invalid_theme_name", "library theme name must be 1–200 characters");
  }
  const parsed = themeTokensSchema.safeParse(mergeTokens(DEFAULT_TOKENS, tokens ?? {}));
  if (!parsed.success) throw msError("invalid_theme_tokens", "library theme tokens are not valid");
  const { rows: [row] } = await client.query(
    `INSERT INTO library_themes (org_id, name, tokens) VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (org_id, name) DO UPDATE SET tokens = EXCLUDED.tokens, updated_at = now() RETURNING *`,
    [orgId, name.trim(), JSON.stringify(parsed.data)],
  );
  return row;
}

export async function listLibraryThemes(client, orgId) {
  const { rows } = await client.query("SELECT * FROM library_themes ORDER BY name");
  void orgId;
  return rows;
}

export async function applyThemeToStore(client, orgId, storeId, libraryThemeId, overrides = {}) {
  await getStore(client, orgId, storeId);
  const { rows: [theme] } = await client.query("SELECT * FROM library_themes WHERE id = $1", [libraryThemeId]);
  if (!theme) throw msError("library_theme_not_found", "no such library theme");
  // The merged tokens must validate — an override that breaks the
  // token set is refused, never stored.
  resolveTokens(mergeTokens(theme.tokens, overrides));
  const { rows: [row] } = await client.query(
    `INSERT INTO store_theme_assignments (org_id, store_id, library_theme_id, overrides)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (org_id, store_id) DO UPDATE SET library_theme_id = EXCLUDED.library_theme_id, overrides = EXCLUDED.overrides, updated_at = now()
     RETURNING *`,
    [orgId, storeId, libraryThemeId, JSON.stringify(overrides)],
  );
  return row;
}

export async function getStoreTheme(client, orgId, storeId) {
  await getStore(client, orgId, storeId);
  const { rows: [assignment] } = await client.query(
    `SELECT lt.tokens, sta.overrides FROM store_theme_assignments sta
     JOIN library_themes lt ON lt.id = sta.library_theme_id
     WHERE sta.store_id = $1 ORDER BY sta.updated_at DESC LIMIT 1`,
    [storeId],
  );
  if (assignment) return { source: "library", tokens: resolveTokens(mergeTokens(assignment.tokens, assignment.overrides)) };
  const { rows: [active] } = await client.query(
    "SELECT tokens FROM themes WHERE store_id = $1 AND is_active ORDER BY created_at DESC LIMIT 1",
    [storeId],
  );
  if (active) return { source: "store", tokens: resolveTokens(active.tokens) };
  return { source: "default", tokens: resolveTokens({}) };
}

// --- Page builder ---

function validateSections(sections) {
  if (!Array.isArray(sections) || sections.length === 0) throw msError("invalid_sections", "a page needs at least one section");
  for (const section of sections) {
    if (!section || typeof section !== "object" || !PAGE_SECTION_TYPES.includes(section.type)) {
      throw msError("invalid_section_type", `section type must be one of ${PAGE_SECTION_TYPES.join(", ")}`);
    }
    if (!section.content || typeof section.content !== "object") throw msError("invalid_section_content", "every section needs a content object");
  }
  return sections;
}

export async function createStorePage(client, orgId, storeId, { slug, title, sections }) {
  await getStore(client, orgId, storeId);
  if (typeof slug !== "string" || slugify(slug) !== slug || slug.length > 200) {
    throw msError("invalid_page_slug", "page slug must be lowercase letters, digits and dashes");
  }
  if (typeof title !== "string" || title.trim().length === 0 || title.trim().length > 200) {
    throw msError("invalid_page_title", "page title must be 1–200 characters");
  }
  validateSections(sections);
  const { rows: [row] } = await client.query(
    `INSERT INTO store_pages (org_id, store_id, slug, title, sections)
     VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING *`,
    [orgId, storeId, slug, title.trim(), JSON.stringify(sections)],
  );
  return row;
}

export async function getStorePage(client, orgId, pageId) {
  const { rows: [row] } = await client.query("SELECT * FROM store_pages WHERE id = $1", [pageId]);
  if (!row) throw msError("store_page_not_found", "no such store page");
  void orgId;
  return row;
}

export async function listStorePages(client, orgId, storeId) {
  const { rows } = await client.query(
    "SELECT * FROM store_pages WHERE store_id = $1 ORDER BY created_at",
    [storeId],
  );
  void orgId;
  return rows;
}

export async function publishStorePage(client, orgId, pageId) {
  const page = await getStorePage(client, orgId, pageId);
  if (page.status !== "draft") throw msError("store_page_not_draft", `store page is ${page.status}, not draft`);
  await walkMachine(client, "store_pages", "store_pages", pageId, "published");
  return getStorePage(client, orgId, pageId);
}

export async function unpublishStorePage(client, orgId, pageId) {
  const page = await getStorePage(client, orgId, pageId);
  if (page.status !== "published") throw msError("store_page_not_published", `store page is ${page.status}, not published`);
  await walkMachine(client, "store_pages", "store_pages", pageId, "draft");
  return getStorePage(client, orgId, pageId);
}

// Server-side render of a published page's sections with the
// store's theme tokens. A section that references a collection or
// product that does not exist renders as a named placeholder —
// never an invented product.
export async function renderStorePage(client, orgId, storeId, slug) {
  const { rows: [page] } = await client.query(
    "SELECT * FROM store_pages WHERE store_id = $1 AND slug = $2 AND status = 'published'",
    [storeId, slug],
  );
  if (!page) throw msError("store_page_not_published", `no published page ${slug} for this store`);
  const { tokens } = await getStoreTheme(client, orgId, storeId);
  const parts = [`<div style="background:${tokens.colors.background};color:${tokens.colors.text};font-family:${tokens.fonts.body};max-width:${tokens.spacing.containerMaxWidth}px;margin:0 auto">`];
  for (const section of page.sections) {
    if (section.type === "hero") {
      parts.push(`<section class="hero" style="background:${tokens.colors.surface};border-radius:${tokens.spacing.radius}"><h1 style="font-family:${tokens.fonts.heading}">${escapeHtml(section.content.heading ?? "")}</h1>${section.content.subheading ? `<p>${escapeHtml(section.content.subheading)}</p>` : ""}</section>`);
    } else if (section.type === "story") {
      parts.push(`<section class="story"><h2>${escapeHtml(section.content.title ?? "")}</h2><p>${escapeHtml(section.content.body ?? "")}</p></section>`);
    } else if (section.type === "faq") {
      const items = Array.isArray(section.content.items) ? section.content.items : [];
      parts.push(`<section class="faq">${items.map((item) => `<div><h3>${escapeHtml(item.q ?? "")}</h3><p>${escapeHtml(item.a ?? "")}</p></div>`).join("")}</section>`);
    } else if (section.type === "collection_grid") {
      const { rows: [collection] } = await client.query(
        "SELECT id, title FROM collections WHERE store_id = $1 AND slug = $2 LIMIT 1",
        [storeId, section.content.collectionSlug ?? ""],
      );
      if (!collection) {
        parts.push(`<section class="collection-grid"><p>Collection “${escapeHtml(section.content.collectionSlug ?? "")}” not found — add it before publishing.</p></section>`);
        continue;
      }
      const { rows: products } = await client.query(
        `SELECT p.name, v.price_minor, v.currency FROM collection_products cp
         JOIN products p ON p.id = cp.product_id
         JOIN product_variants v ON v.product_id = p.id
         WHERE cp.collection_id = $1 ORDER BY cp.position LIMIT 12`,
        [collection.id],
      );
      parts.push(`<section class="collection-grid"><h2>${escapeHtml(collection.title)}</h2>${products.map((p) => `<div><span>${escapeHtml(p.name)}</span> <span>${p.price_minor} ${escapeHtml(p.currency ?? "")}</span></div>`).join("") || "<p>No products in this collection yet.</p>"}</section>`);
    } else if (section.type === "product_feature") {
      const { rows: [product] } = await client.query(
        `SELECT p.name, v.price_minor, v.currency FROM products p
         JOIN product_variants v ON v.product_id = p.id
         WHERE p.store_id = $1 AND p.slug = $2 LIMIT 1`,
        [storeId, section.content.productSlug ?? ""],
      );
      if (!product) {
        parts.push(`<section class="product-feature"><p>Product “${escapeHtml(section.content.productSlug ?? "")}” not found — add it before publishing.</p></section>`);
        continue;
      }
      parts.push(`<section class="product-feature"><h2>${escapeHtml(product.name)}</h2><p>${product.price_minor} ${escapeHtml(product.currency ?? "")}</p></section>`);
    }
  }
  parts.push("</div>");
  return { page, html: parts.join("") };
}
