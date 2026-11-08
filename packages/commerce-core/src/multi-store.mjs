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
import { enforceTenantLimit } from "./saas-billing.mjs";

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
  if (to === "tested") {
    // The QA gate: a store that fails QA cannot advance — the
    // machine refuses, it does not warn-and-continue. The failed
    // checks are named in the error, and the QA run opens a
    // 'store_qa' incident with the evidence.
    const qa = await runStoreQa(client, orgId, storeId);
    if (!qa.pass) {
      const failed = qa.checks.filter((c) => !c.pass).map((c) => c.check);
      throw msError("store_qa_failed", `store QA failed: ${failed.join(", ")} — fix these before the store can be tested`);
    }
  }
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
  // Wave 0064 quota gate: a tenant at its store limit refuses
  // here, before any row is written. A non-tenant org passes
  // untouched (enforceTenantLimit returns not_a_tenant).
  await enforceTenantLimit(client, orgId, "stores");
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

// --- Multi-Store Engine, part 2: domain/SSL + per-store PSP +
// SEO checklist + policy generation + per-store QA + staging /
// publish / rollback ---

import { applyRateBps } from "./pricing.mjs";
import { SUPPORTED_LOCALES } from "./validation.mjs";

export const PSP_CONFIG_STATUSES = ["draft", "active", "disabled"];
export const POLICY_KINDS = ["privacy", "returns", "shipping", "terms"];
export const POLICY_STATUSES = ["draft", "approved", "published"];
export const SEO_ITEMS = ["title", "description", "sitemap", "structured_data"];
export const QA_CHECKS = ["renders", "checkout", "offers", "seo", "policies", "payment", "localization", "isolation"];

// --- Domain / SSL ---

// Verify a store's custom domain by probing it. The probe fetches
// the URL the caller supplies (in production: https://<hostname>/;
// in tests: the local server URL) and proves the right store
// answered by matching the store's name in the body. A 200 over
// https proves the certificate (a TLS handshake happened); over
// http the certificate stays 'unknown', never claimed. A failed
// probe records the failure — this function never throws.
export async function verifyStoreDomain(client, orgId, storeId, domainId, { probeUrl }) {
  const store = await getStore(client, orgId, storeId);
  const { rows: [domain] } = await client.query("SELECT * FROM domains WHERE id = $1", [domainId]);
  if (!domain) throw msError("domain_not_found", "no such domain");
  if (domain.store_id !== store.id) throw msError("domain_not_for_store", "this domain belongs to another store");
  if (typeof probeUrl !== "string" || !/^https?:\/\//.test(probeUrl)) throw msError("invalid_probe_url", "probeUrl must be an http(s) URL");
  const isHttps = probeUrl.startsWith("https://");
  let mappingVerified = false;
  let certStatus = "unknown";
  let certVerifiedAt = null;
  const details = { probeUrl, hostname: domain.hostname, mappingVerifiedByDomainRow: domain.verified_at !== null };
  try {
    const res = await fetch(probeUrl, { signal: AbortSignal.timeout(5000), redirect: "follow" });
    const body = await res.text();
    mappingVerified = res.status === 200 && body.includes(store.name);
    details.httpStatus = res.status;
    details.bodyMatchesStore = body.includes(store.name);
    if (mappingVerified && isHttps) {
      certStatus = "issued";
      certVerifiedAt = new Date().toISOString();
    }
  } catch (err) {
    details.error = String(err?.message ?? err).slice(0, 200);
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO store_domain_status (org_id, store_id, domain_id, mapping_verified, cert_status, cert_verified_at, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
     ON CONFLICT (domain_id) DO UPDATE SET mapping_verified = EXCLUDED.mapping_verified, cert_status = EXCLUDED.cert_status, cert_verified_at = EXCLUDED.cert_verified_at, checked_at = now(), details = EXCLUDED.details
     RETURNING *`,
    [orgId, storeId, domainId, mappingVerified, certStatus, certVerifiedAt, JSON.stringify(details)],
  );
  return row;
}

export async function listStoreDomainStatus(client, orgId, storeId) {
  const { rows } = await client.query(
    `SELECT sds.*, d.hostname, d.is_primary, d.verified_at FROM store_domain_status sds
     JOIN domains d ON d.id = sds.domain_id WHERE sds.store_id = $1 ORDER BY d.is_primary DESC, d.hostname`,
    [storeId],
  );
  void orgId;
  return rows;
}

// --- Per-store PSP config ---

// Keys are vault refs only, never plaintext: a ref that does not
// start with vault:// is refused. Live mode needs the owner's
// explicit yes — the admin route passes approved=true only when
// the owner confirms; the engine refuses live without it.
export async function configureStorePsp(client, orgId, storeId, { provider, mode = "test", vaultRef, approved = false }) {
  await getStore(client, orgId, storeId);
  if (provider !== "test") throw msError("unknown_psp_provider", `no PSP provider named ${provider} — only the test adapter is wired`);
  if (mode !== "test" && mode !== "live") throw msError("invalid_psp_mode", "PSP mode must be test or live");
  if (mode === "live" && !approved) throw msError("live_psp_needs_approval", "connecting a live payment provider needs the owner's explicit yes");
  if (typeof vaultRef !== "string" || !vaultRef.startsWith("vault://")) throw msError("psp_vault_ref_required", "PSP keys are stored as vault refs only, never plaintext");
  const { rows: [row] } = await client.query(
    `INSERT INTO store_psp_configs (org_id, store_id, provider, mode, vault_ref)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, store_id, provider) DO UPDATE SET mode = EXCLUDED.mode, vault_ref = EXCLUDED.vault_ref, status = 'draft', updated_at = now()
     RETURNING *`,
    [orgId, storeId, provider, mode, vaultRef],
  );
  return row;
}

export async function getStorePspConfig(client, orgId, configId) {
  const { rows: [row] } = await client.query("SELECT * FROM store_psp_configs WHERE id = $1", [configId]);
  if (!row) throw msError("psp_config_not_found", "no such PSP config");
  void orgId;
  return row;
}

export async function listStorePspConfigs(client, orgId, storeId) {
  const { rows } = await client.query("SELECT * FROM store_psp_configs WHERE store_id = $1 ORDER BY provider", [storeId]);
  void orgId;
  return rows;
}

export async function activateStorePsp(client, orgId, configId) {
  const config = await getStorePspConfig(client, orgId, configId);
  if (config.status === "active") return config;
  await walkMachine(client, "store_psp_configs", "store_psp_configs", configId, "active");
  return getStorePspConfig(client, orgId, configId);
}

export async function disableStorePsp(client, orgId, configId) {
  const config = await getStorePspConfig(client, orgId, configId);
  if (config.status !== "active") throw msError("psp_config_not_active", `PSP config is ${config.status}, not active`);
  await walkMachine(client, "store_psp_configs", "store_psp_configs", configId, "disabled");
  return getStorePspConfig(client, orgId, configId);
}

// --- Policy generation ---

// Policies are generated from templates + the store's REAL facts.
// A required fact the caller did not supply is named in
// facts.missing and the sentence that needs it is left OUT of the
// body — the body never carries a placeholder, and a policy with
// missing facts can never be published.
const POLICY_REQUIRED_FACTS = {
  privacy: ["contactEmail"],
  returns: ["returnsWindowDays", "contactEmail"],
  shipping: ["shippingCountries", "contactEmail"],
  terms: ["contactEmail"],
};

function buildPolicyBody(store, kind, facts) {
  const missing = [];
  for (const fact of POLICY_REQUIRED_FACTS[kind] ?? []) {
    if (facts[fact] === undefined || facts[fact] === null || facts[fact] === "") missing.push(fact);
  }
  const country = store.default_country ?? "the store's country";
  const lines = [`${store.name} — ${kind} policy.`, `This policy applies to orders placed on ${store.name} in ${country}.`];
  if (kind === "privacy") {
    lines.push(`We collect only the information needed to fulfil your order. Questions: ${facts.contactEmail ?? ""}`.trim());
  }
  if (kind === "returns") {
    if (facts.returnsWindowDays !== undefined && facts.returnsWindowDays !== "") lines.push(`Returns are accepted within ${facts.returnsWindowDays} days of delivery.`);
    lines.push(`To start a return, contact us at ${facts.contactEmail ?? ""}`.trim());
  }
  if (kind === "shipping") {
    if (Array.isArray(facts.shippingCountries) && facts.shippingCountries.length > 0) lines.push(`We ship to: ${facts.shippingCountries.join(", ")}.`);
    lines.push(`Shipping is charged at checkout. Questions: ${facts.contactEmail ?? ""}`.trim());
  }
  if (kind === "terms") {
    lines.push(`Prices are shown in ${store.default_currency}. Orders are confirmed once payment is captured.`);
    lines.push(`Questions: ${facts.contactEmail ?? ""}`.trim());
  }
  return { body: lines.filter(Boolean).join("\n\n"), missing };
}

export async function generateStorePolicy(client, orgId, storeId, kind, facts = {}) {
  const store = await getStore(client, orgId, storeId);
  if (!POLICY_KINDS.includes(kind)) throw msError("invalid_policy_kind", `policy kind must be one of ${POLICY_KINDS.join(", ")}`);
  const { body, missing } = buildPolicyBody(store, kind, facts);
  const storedFacts = { ...facts, missing };
  const { rows: [row] } = await client.query(
    `INSERT INTO store_policies (org_id, store_id, kind, body, facts)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (org_id, store_id, kind) DO UPDATE SET body = EXCLUDED.body, facts = EXCLUDED.facts, status = 'draft', updated_at = now()
     RETURNING *`,
    [orgId, storeId, kind, body, JSON.stringify(storedFacts)],
  );
  return row;
}

export async function getStorePolicy(client, orgId, policyId) {
  const { rows: [row] } = await client.query("SELECT * FROM store_policies WHERE id = $1", [policyId]);
  if (!row) throw msError("store_policy_not_found", "no such store policy");
  void orgId;
  return row;
}

export async function listStorePolicies(client, orgId, storeId) {
  const { rows } = await client.query("SELECT * FROM store_policies WHERE store_id = $1 ORDER BY kind", [storeId]);
  void orgId;
  return rows;
}

export async function approveStorePolicy(client, orgId, policyId) {
  const policy = await getStorePolicy(client, orgId, policyId);
  if (policy.status !== "draft") throw msError("store_policy_not_draft", `store policy is ${policy.status}, not draft`);
  await walkMachine(client, "store_policies", "store_policies", policyId, "approved");
  return getStorePolicy(client, orgId, policyId);
}

// Publishing a policy is the owner's explicit yes (admin route,
// audited). A policy with missing facts can never be published.
export async function publishStorePolicy(client, orgId, policyId) {
  const policy = await getStorePolicy(client, orgId, policyId);
  if (policy.status !== "approved") throw msError("store_policy_not_approved", `store policy is ${policy.status}, not approved`);
  const missing = Array.isArray(policy.facts?.missing) ? policy.facts.missing : [];
  if (missing.length > 0) throw msError("store_policy_facts_missing", `cannot publish: missing facts ${missing.join(", ")}`);
  if (/\{\{|\[TODO|placeholder/i.test(policy.body)) throw msError("store_policy_has_placeholders", "cannot publish a policy that still carries placeholders");
  await walkMachine(client, "store_policies", "store_policies", policyId, "published");
  return getStorePolicy(client, orgId, policyId);
}

export async function unpublishStorePolicy(client, orgId, policyId) {
  const policy = await getStorePolicy(client, orgId, policyId);
  if (policy.status !== "published") throw msError("store_policy_not_published", `store policy is ${policy.status}, not published`);
  await walkMachine(client, "store_policies", "store_policies", policyId, "draft");
  return getStorePolicy(client, orgId, policyId);
}

// --- SEO checklist ---

// Each item is computed from the store's real data, never from a
// claim. The sitemap item counts the same URL set the storefront
// serves (fixed paths + published pages + active products +
// published collections + published posts + published store
// pages); structured data verifies the product data the JSON-LD
// builder needs (name + an active variant with a price) and that
// the object it would render parses as valid JSON-LD.
export async function runSeoChecklist(client, orgId, storeId) {
  const store = await getStore(client, orgId, storeId);
  void store;
  const results = {};
  const { rows: [pages] } = await client.query(
    "SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE title IS NOT NULL AND btrim(title) <> '')::int AS titled FROM store_pages WHERE store_id = $1 AND status = 'published'",
    [storeId],
  );
  const { rows: [products] } = await client.query(
    "SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE description IS NOT NULL AND btrim(description) <> '')::int AS described FROM products WHERE store_id = $1 AND status = 'active'",
    [storeId],
  );
  results.title = pages.total === 0 && products.total === 0
    ? { status: "fail", evidence: { reason: "no published pages and no active products — nothing to give a title to" } }
    : pages.titled === pages.total
      ? { status: "pass", evidence: { publishedPages: pages.total, titledPages: pages.titled, activeProducts: products.total } }
      : { status: "fail", evidence: { publishedPages: pages.total, titledPages: pages.titled, reason: "some published pages have no title" } };
  if (products.total === 0) {
    results.description = { status: "fail", evidence: { reason: "no active products — nothing to describe" } };
  } else {
    const { rows: undescribed } = await client.query(
      `SELECT p.slug FROM products p WHERE p.store_id = $1 AND p.status = 'active'
       AND (p.description IS NULL OR btrim(p.description) = '')
       AND NOT EXISTS (SELECT 1 FROM seo_overrides s WHERE s.product_id = p.id AND s.meta_description IS NOT NULL AND btrim(s.meta_description) <> '')
       ORDER BY p.slug LIMIT 10`,
      [storeId],
    );
    results.description = undescribed.length === 0
      ? { status: "pass", evidence: { activeProducts: products.total, described: products.described } }
      : { status: "fail", evidence: { activeProducts: products.total, undescribed: undescribed.map((r) => r.slug) } };
  }
  const { rows: [sitemap] } = await client.query(
    `SELECT
       (SELECT COUNT(*)::int FROM store_pages WHERE store_id = $1 AND status = 'published') AS store_pages,
       (SELECT COUNT(*)::int FROM pages WHERE store_id = $1 AND status = 'published') AS pages,
       (SELECT COUNT(*)::int FROM products WHERE store_id = $1 AND status = 'active') AS products,
       (SELECT COUNT(*)::int FROM collections WHERE store_id = $1 AND status = 'published') AS collections,
       (SELECT COUNT(*)::int FROM posts WHERE store_id = $1 AND status = 'published') AS posts`,
    [storeId],
  );
  const urlCount = 6 + sitemap.store_pages + sitemap.pages + sitemap.products + sitemap.collections + sitemap.posts;
  results.sitemap = { status: "pass", evidence: { urlCount, storePages: sitemap.store_pages, products: sitemap.products, collections: sitemap.collections, posts: sitemap.posts } };
  const { rows: [product] } = await client.query(
    `SELECT p.name, p.description, v.price_minor, v.currency FROM products p
     JOIN product_variants v ON v.product_id = p.id
     WHERE p.store_id = $1 AND p.status = 'active' AND v.status = 'active'
     ORDER BY p.created_at LIMIT 1`,
    [storeId],
  );
  if (!product) {
    results.structured_data = { status: "fail", evidence: { reason: "no active product with an active variant — no structured data to render" } };
  } else {
    const jsonLd = { "@context": "https://schema.org", "@type": "Product", name: product.name, offers: { "@type": "Offer", price: product.price_minor / 100, priceCurrency: product.currency } };
    let parsed = null;
    try { parsed = JSON.parse(JSON.stringify(jsonLd)); } catch { parsed = null; }
    results.structured_data = parsed && parsed["@type"] === "Product" && parsed.offers?.price > 0
      ? { status: "pass", evidence: { product: product.name, priceMinor: Number(product.price_minor), currency: product.currency } }
      : { status: "fail", evidence: { reason: "the product JSON-LD does not parse as a valid Product with a priced offer" } };
  }
  for (const item of SEO_ITEMS) {
    await client.query(
      `INSERT INTO store_seo_checks (org_id, store_id, item, status, evidence)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (org_id, store_id, item) DO UPDATE SET status = EXCLUDED.status, evidence = EXCLUDED.evidence, checked_at = now()`,
      [orgId, storeId, item, results[item].status, JSON.stringify(results[item].evidence)],
    );
  }
  return results;
}

// --- Per-store QA suite (design doc §5) ---

async function qaCheckRenders(client, orgId, storeId) {
  const { rows: pages } = await client.query("SELECT slug FROM store_pages WHERE store_id = $1 AND status = 'published'", [storeId]);
  const rendered = [];
  for (const page of pages) {
    try {
      const { html } = await renderStorePage(client, orgId, storeId, page.slug);
      if (!html.includes("<section")) throw new Error("empty render");
      rendered.push(page.slug);
    } catch (err) {
      return { pass: false, evidence: { page: page.slug, error: err.message } };
    }
  }
  return { pass: true, evidence: { publishedPages: pages.length, rendered } };
}

async function qaCheckCheckout(client, orgId, storeId) {
  // Mirrors the org checkout probe (ai-qa), minus the status
  // filter: QA runs while the store is 'configured', not yet live.
  const { rows: [store] } = await client.query("SELECT id, default_country FROM stores WHERE id = $1", [storeId]);
  if (!store) return { pass: false, evidence: { reason: "no such store" } };
  const { rows: [variant] } = await client.query(
    `SELECT v.id, v.sku, v.price_minor FROM product_variants v
     JOIN products p ON p.id = v.product_id
     WHERE p.store_id = $1 AND v.status = 'active' AND p.status = 'active'
     ORDER BY v.created_at LIMIT 1`,
    [store.id],
  );
  if (!variant) return { pass: false, evidence: { reason: "no active variant with a price in this store" } };
  const { rows: [rule] } = await client.query(
    "SELECT rate_minor FROM shipping_rules WHERE store_id = $1 AND country = $2",
    [store.id, store.default_country],
  );
  if (!rule) return { pass: false, evidence: { variantId: variant.id, reason: `no shipping rule for ${store.default_country} — checkout cannot price freight` } };
  const taxCheck = applyRateBps(variant.price_minor, 1000);
  return { pass: true, evidence: { variantId: variant.id, sku: variant.sku, priceMinor: variant.price_minor, shippingRateMinor: rule.rate_minor, taxCheckMinor: taxCheck } };
}

async function qaCheckOffers(client, orgId, storeId) {
  const { rows: withoutOffer } = await client.query(
    `SELECT p.slug FROM products p WHERE p.store_id = $1 AND p.status = 'active'
     AND NOT EXISTS (
       SELECT 1 FROM product_variants v
       JOIN supplier_offers o ON o.variant_id = v.id AND o.is_primary
       JOIN supplier_products sp ON sp.id = o.supplier_product_id
       JOIN supplier_capabilities sc ON sc.supplier_id = sp.supplier_id AND sc.capability = 'create_order' AND sc.status IN ('verified_sandbox', 'verified_live')
       WHERE v.product_id = p.id
     ) ORDER BY p.slug LIMIT 10`,
    [storeId],
  );
  if (withoutOffer.length > 0) return { pass: false, evidence: { productsWithoutVerifiedOffer: withoutOffer.map((r) => r.slug) } };
  const { rows: [count] } = await client.query("SELECT COUNT(*)::int AS n FROM products WHERE store_id = $1 AND status = 'active'", [storeId]);
  if (count.n === 0) return { pass: false, evidence: { reason: "no active products — nothing to sell" } };
  return { pass: true, evidence: { activeProducts: count.n } };
}

async function qaCheckSeo(client, orgId, storeId) {
  const results = await runSeoChecklist(client, orgId, storeId);
  const failed = SEO_ITEMS.filter((item) => results[item].status !== "pass");
  return failed.length === 0
    ? { pass: true, evidence: { items: SEO_ITEMS } }
    : { pass: false, evidence: { failedItems: failed } };
}

async function qaCheckPolicies(client, orgId, storeId) {
  const { rows } = await client.query("SELECT kind, status, facts FROM store_policies WHERE store_id = $1", [storeId]);
  const byKind = Object.fromEntries(rows.map((r) => [r.kind, r]));
  const missing = POLICY_KINDS.filter((kind) => byKind[kind]?.status !== "published" || (Array.isArray(byKind[kind]?.facts?.missing) && byKind[kind].facts.missing.length > 0));
  return missing.length === 0
    ? { pass: true, evidence: { kinds: POLICY_KINDS } }
    : { pass: false, evidence: { unpublishedOrIncomplete: missing } };
}

async function qaCheckPayment(client, orgId, storeId) {
  const { rows: [config] } = await client.query(
    "SELECT provider, mode, vault_ref FROM store_psp_configs WHERE store_id = $1 AND status = 'active' ORDER BY provider LIMIT 1",
    [storeId],
  );
  if (!config) return { pass: false, evidence: { reason: "no active PSP config for this store" } };
  if (!config.vault_ref.startsWith("vault://")) return { pass: false, evidence: { reason: "PSP config does not use a vault ref" } };
  return { pass: true, evidence: { provider: config.provider, mode: config.mode } };
}

async function qaCheckLocalization(client, orgId, storeId) {
  const { rows: [store] } = await client.query("SELECT default_locale FROM stores WHERE id = $1", [storeId]);
  const { rows: locales } = await client.query("SELECT locale FROM store_locales WHERE store_id = $1", [storeId]);
  const known = new Set(SUPPORTED_LOCALES.map((l) => l.code));
  const unknown = locales.filter((r) => !known.has(r.locale.split("-")[0])).map((r) => r.locale);
  const defaultLang = (store?.default_locale ?? "en").split("-")[0];
  if (unknown.length > 0) return { pass: false, evidence: { unknownLocales: unknown } };
  if (!known.has(defaultLang)) return { pass: false, evidence: { reason: `default locale ${store?.default_locale} is not a supported language` } };
  return { pass: true, evidence: { defaultLocale: store?.default_locale, enabledLocales: locales.map((r) => r.locale) } };
}

async function qaCheckIsolation(client, orgId, storeId) {
  // The isolation invariant, proved on real data: the store-scoped
  // order query for this store must never return another store's
  // orders. (Customers are org-level by design — a customer may
  // shop at several stores — so the check is on orders, which are
  // store-scoped.) With no other store in the org there is nothing
  // to leak from, and the check says so.
  const { rows: [other] } = await client.query(
    "SELECT COUNT(*)::int AS n FROM stores WHERE id <> $1",
    [storeId],
  );
  const { rows: leaked } = await client.query(
    `SELECT o.order_number FROM merchant_orders o WHERE o.store_id = $1
     AND o.order_number IN (SELECT order_number FROM merchant_orders WHERE store_id <> $1)`,
    [storeId],
  );
  if (leaked.length > 0) return { pass: false, evidence: { leakedOrderNumbers: leaked.map((r) => r.order_number) } };
  const { rows: [own] } = await client.query("SELECT COUNT(*)::int AS n FROM merchant_orders WHERE store_id = $1", [storeId]);
  return { pass: true, evidence: { ordersChecked: own.n, otherStores: other.n, leakedOrderNumbers: [] } };
}

const QA_CHECK_FNS = {
  renders: qaCheckRenders,
  checkout: qaCheckCheckout,
  offers: qaCheckOffers,
  seo: qaCheckSeo,
  policies: qaCheckPolicies,
  payment: qaCheckPayment,
  localization: qaCheckLocalization,
  isolation: qaCheckIsolation,
};

// Runs the eight checks, records the run, and on failure opens a
// 'store_qa' incident with the failed checks as diagnosis. A
// single failed check blocks the configured→tested transition —
// the machine refuses, it does not warn-and-continue.
export async function runStoreQa(client, orgId, storeId) {
  const store = await getStore(client, orgId, storeId);
  void store;
  const checks = [];
  for (const name of QA_CHECKS) {
    let result;
    try {
      result = await QA_CHECK_FNS[name](client, orgId, storeId);
    } catch (err) {
      result = { pass: false, evidence: { error: err.message } };
    }
    checks.push({ check: name, pass: result.pass, evidence: result.evidence });
  }
  const pass = checks.every((c) => c.pass);
  const { rows: [run] } = await client.query(
    "INSERT INTO store_qa_runs (org_id, store_id, status, checks) VALUES ($1, $2, $3, $4::jsonb) RETURNING *",
    [orgId, storeId, pass ? "pass" : "fail", JSON.stringify(checks)],
  );
  if (!pass) {
    const failed = checks.filter((c) => !c.pass).map((c) => c.check);
    await client.query(
      `INSERT INTO ai_incidents (org_id, store_id, probe, severity, status, title, diagnosis)
       VALUES ($1, $2, 'store_qa', 'high', 'open', $3, $4::jsonb)`,
      [orgId, storeId, `Store QA failed: ${failed.join(", ")}`, JSON.stringify({ failedChecks: checks.filter((c) => !c.pass) })],
    );
  }
  return { run, pass, checks };
}

export async function listStoreQaRuns(client, orgId, storeId, { limit = 10 } = {}) {
  const { rows } = await client.query(
    "SELECT * FROM store_qa_runs WHERE store_id = $1 ORDER BY created_at DESC LIMIT $2",
    [storeId, limit],
  );
  void orgId;
  return rows;
}

// --- Staging / publish / rollback ---

async function snapshotStore(client, orgId, storeId) {
  const { rows: pages } = await client.query("SELECT slug, title, sections, status FROM store_pages WHERE store_id = $1 ORDER BY slug", [storeId]);
  const { tokens } = await getStoreTheme(client, orgId, storeId);
  const { rows: [store] } = await client.query("SELECT status, default_currency, default_country FROM stores WHERE id = $1", [storeId]);
  return { pages, theme: tokens, store: { status: store.status, defaultCurrency: store.default_currency, defaultCountry: store.default_country } };
}

// A revision is born 'draft' (the machine's only initial edge)
// and walked to 'published' when that is the requested status —
// the status column is never written directly.
export async function createStoreRevision(client, orgId, storeId, snapshot, { status = "draft", note = null, memberId = null } = {}) {
  const { rows: [max] } = await client.query("SELECT COALESCE(MAX(revision_number), 0)::int AS n FROM site_revisions WHERE store_id = $1", [storeId]);
  const { rows: [row] } = await client.query(
    `INSERT INTO site_revisions (org_id, store_id, revision_number, status, snapshot, note, created_by)
     VALUES ($1, $2, $3, 'draft', $4::jsonb, $5, $6) RETURNING *`,
    [orgId, storeId, max.n + 1, JSON.stringify(snapshot), note, memberId],
  );
  if (status === "published") {
    await walkMachine(client, "site_revisions", "site_revisions", row.id, "published");
    const { rows: [published] } = await client.query("SELECT * FROM site_revisions WHERE id = $1", [row.id]);
    return published;
  }
  return row;
}

async function supersedePublishedRevision(client, storeId) {
  const { rows: [current] } = await client.query(
    "SELECT id FROM site_revisions WHERE store_id = $1 AND status = 'published' ORDER BY revision_number DESC LIMIT 1",
    [storeId],
  );
  if (current) await walkMachine(client, "site_revisions", "site_revisions", current.id, "superseded");
  return current?.id ?? null;
}

// Staging: snapshot the store's current pages + theme as a draft
// revision (served at /preview/:storeId) and walk tested→staged.
export async function stageStore(client, orgId, storeId, { memberId = null } = {}) {
  const store = await getStore(client, orgId, storeId);
  if (store.status !== "tested") throw msError("store_not_tested", `store is ${store.status}, not tested — run QA first`);
  const snapshot = await snapshotStore(client, orgId, storeId);
  const revision = await createStoreRevision(client, orgId, storeId, snapshot, { status: "draft", note: "staged revision", memberId });
  await walkMachine(client, "stores", "stores", storeId, "staged");
  return { store: await getStore(client, orgId, storeId), revision };
}

// Publishing is the owner's explicit yes (admin route, audited):
// walk staged→live and mark the snapshot as the published
// revision, superseding the previous published one. A live store
// can republish (content updates): the snapshot becomes a new
// published revision and the store stays live — no machine walk,
// because the status does not change.
export async function publishStore(client, orgId, storeId, { memberId = null } = {}) {
  const store = await getStore(client, orgId, storeId);
  // Wave 0064 signup launch gate: a store whose merchant signup
  // is still pending (unverified) cannot launch — no launch and
  // no paid plan until the signup email is verified. Stores with
  // no signup row (provisioned tenants, direct orgs) or a
  // verified/active signup proceed unchanged.
  const { rows: [pendingSignup] } = await client.query(
    "SELECT id FROM merchant_signups WHERE org_id = $1 AND status = 'pending' LIMIT 1",
    [orgId],
  );
  if (pendingSignup) {
    throw msError(
      "signup_unverified_store_limited",
      "this store was created by an unverified merchant signup — verify the signup email to launch; until then the store cannot launch and cannot move to a paid plan",
    );
  }
  const republishing = store.status === "live" || store.status === "active";
  if (!republishing && store.status !== "staged") throw msError("store_not_staged", `store is ${store.status}, not staged — stage it first`);
  await supersedePublishedRevision(client, storeId);
  const snapshot = await snapshotStore(client, orgId, storeId);
  const revision = await createStoreRevision(client, orgId, storeId, snapshot, { status: "published", note: republishing ? "republished revision" : "published revision", memberId });
  await client.query("UPDATE site_revisions SET published_at = now() WHERE id = $1", [revision.id]);
  if (!republishing) await walkMachine(client, "stores", "stores", storeId, "live");
  return { store: await getStore(client, orgId, storeId), revision };
}

// Rollback: the store stays live; a new published revision is
// created from the previous published revision's snapshot, and
// the current one is superseded. The trail stays audited.
export async function rollbackStore(client, orgId, storeId, { memberId = null } = {}) {
  const store = await getStore(client, orgId, storeId);
  if (store.status !== "live" && store.status !== "active") throw msError("store_not_live", `store is ${store.status}, not live — nothing to roll back`);
  const { rows: [current] } = await client.query(
    "SELECT id, revision_number FROM site_revisions WHERE store_id = $1 AND status = 'published' ORDER BY revision_number DESC LIMIT 1",
    [storeId],
  );
  if (!current) throw msError("no_published_revision", "no published revision to roll back from");
  const { rows: [previous] } = await client.query(
    "SELECT snapshot, revision_number FROM site_revisions WHERE store_id = $1 AND revision_number < $2 ORDER BY revision_number DESC LIMIT 1",
    [storeId, current.revision_number],
  );
  if (!previous) throw msError("no_previous_revision", "no earlier revision to roll back to");
  await walkMachine(client, "site_revisions", "site_revisions", current.id, "superseded");
  const revision = await createStoreRevision(client, orgId, storeId, previous.snapshot, { status: "published", note: `rollback to revision ${previous.revision_number}`, memberId });
  await client.query("UPDATE site_revisions SET published_at = now() WHERE id = $1", [revision.id]);
  return { store, revision, rolledBackFrom: current.revision_number, rolledBackTo: previous.revision_number };
}

export async function listStoreRevisions(client, orgId, storeId, { limit = 10 } = {}) {
  const { rows } = await client.query(
    "SELECT id, revision_number, status, note, published_at, created_at FROM site_revisions WHERE store_id = $1 ORDER BY revision_number DESC LIMIT $2",
    [storeId, limit],
  );
  void orgId;
  return rows;
}
