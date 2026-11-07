// @botsteam-commerce/storefront — translations (Phase 6 workstream E).
//
// Entire store in your own language: a store enables languages
// (store_locales — English plus the 22 scheduled languages
// IndicTrans2 covers), and AI translation jobs draft translations
// of product names/descriptions, collection/page titles and blog
// post titles/bodies (translations).
//
// THE DRAFT-FIRST RULE, twice over: machine translation is a draft
// until a human approves it — a wrong translation on a PDP is a
// wrong product. A translation is born 'draft' and only a
// 'published' one ever renders, via draft -> approved -> published
// (draft/approved -> rejected). Nothing auto-publishes, and a draft
// never resolves. One live translation per (subject, field, locale);
// rejecting the old one frees the slot for a re-draft.
// The test adapter translates deterministically ([TEST:hi] text);
// the real adapter is IndicTrans2 (standing Sutra decision).

import { escapeHtml } from "./render.mjs";
import { SUPPORTED_LOCALES, localeCodeSchema, translationInsertSchema } from "@botsteam-commerce/commerce-core";
import { createAiJob, transitionAiJob } from "../../../packages/ai/src/jobs.mjs";
import { createTestProvider } from "../../../packages/ai/src/test-provider.mjs";

const FIELD_BY_SUBJECT = {
  product: ["name", "description"],
  collection: ["title"],
  page: ["title"],
  post: ["title", "body"],
};

const TABLE_BY_SUBJECT = {
  product: "products",
  collection: "collections",
  page: "pages",
  post: "posts",
};

/** The store's enabled languages, default first. */
export async function listStoreLocales(client, storeId) {
  const { rows } = await client.query(
    "SELECT id, locale, is_default FROM store_locales WHERE store_id = $1 ORDER BY is_default DESC, locale",
    [storeId],
  );
  return rows;
}

/** Enable a language for a store. Idempotent: enabling twice returns the same row. */
export async function enableLocale(client, orgId, storeId, locale) {
  const parsed = localeCodeSchema.parse(locale);
  if (!SUPPORTED_LOCALES.some((l) => l.code === parsed)) {
    throw new Error(`Language '${parsed}' is not supported yet.`);
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO store_locales (org_id, store_id, locale, is_default)
     VALUES ($1, $2, $3, false)
     ON CONFLICT (store_id, locale) DO NOTHING
     RETURNING id, locale, is_default`,
    [orgId, storeId, parsed],
  );
  if (row) return row;
  const { rows: [existing] } = await client.query(
    "SELECT id, locale, is_default FROM store_locales WHERE store_id = $1 AND locale = $2",
    [storeId, parsed],
  );
  return existing;
}

/** Make one enabled language the store's default; null when it is not this store's. */
export async function setDefaultLocale(client, storeId, localeId) {
  const { rows: [row] } = await client.query(
    "SELECT id, locale FROM store_locales WHERE id = $1 AND store_id = $2",
    [localeId, storeId],
  );
  if (!row) return null;
  await client.query("UPDATE store_locales SET is_default = false WHERE store_id = $1", [storeId]);
  await client.query("UPDATE store_locales SET is_default = true WHERE id = $1", [localeId]);
  return row;
}

/**
 * Resolve the display language for a request: the requested one
 * when the store enabled it, else the store's default, else 'en'
 * (the language the content is stored in). A store with enabled
 * languages but no explicit default stays English by default.
 */
export async function resolveLocale(client, storeId, requested) {
  const locales = await listStoreLocales(client, storeId);
  if (requested && locales.some((l) => l.locale === requested)) return { locale: requested, locales };
  const def = locales.find((l) => l.is_default);
  return { locale: def?.locale ?? "en", locales };
}

async function loadSourceText(client, subjectType, subjectId, field, storeId) {
  const allowed = FIELD_BY_SUBJECT[subjectType];
  if (!allowed || !allowed.includes(field)) {
    throw new Error(`Field '${field}' cannot be translated for a ${subjectType}.`);
  }
  const table = TABLE_BY_SUBJECT[subjectType];
  const { rows: [row] } = await client.query(
    `SELECT ${field} AS text FROM ${table} WHERE id = $1 AND store_id = $2`,
    [subjectId, storeId],
  );
  if (!row || !row.text) throw new Error("Nothing to translate — the source field is empty.");
  return row.text;
}

/**
 * Draft a translation with AI. The language must be enabled for
 * the store first, and a live translation for the same field and
 * language must not already exist — the owner reviews that one
 * first (or rejects it, which frees the slot). Returns the
 * translation row (born draft) and the job id.
 */
export async function draftTranslation(client, orgId, { storeId, subjectType, subjectId, field, locale }) {
  const locales = await listStoreLocales(client, storeId);
  if (!locales.some((l) => l.locale === locale)) {
    throw new Error("Enable that language for this store first.");
  }
  const sourceText = await loadSourceText(client, subjectType, subjectId, field, storeId);
  const { rows: [existing] } = await client.query(
    `SELECT id, status FROM translations
      WHERE subject_type = $1 AND subject_id = $2 AND field = $3 AND locale = $4 AND status <> 'rejected'`,
    [subjectType, subjectId, field, locale],
  );
  if (existing) {
    throw new Error("A translation for this field and language already exists — review it first.");
  }
  const job = await createAiJob(client, orgId, { storeId, kind: "translate", provider: "test", input: { text: sourceText, targetLanguage: locale } });
  let translatedText = null;
  // The job machine is queued -> running -> succeeded/failed: the
  // draft runs synchronously here, so walk both edges.
  await transitionAiJob(client, job.id, "running");
  try {
    const out = await createTestProvider().translate({ text: sourceText, targetLanguage: locale });
    translatedText = out.text;
    await transitionAiJob(client, job.id, "succeeded", { output: out, costMinor: 0 });
  } catch (err) {
    await transitionAiJob(client, job.id, "failed", { error: err.message });
    throw err;
  }
  const parsed = translationInsertSchema.parse({ storeId, subjectType, subjectId, field, locale, sourceText, translatedText, aiJobId: job.id });
  const { rows: [row] } = await client.query(
    `INSERT INTO translations (org_id, store_id, subject_type, subject_id, field, locale, source_text, translated_text, status, ai_job_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9) RETURNING id, status`,
    [orgId, parsed.storeId, parsed.subjectType, parsed.subjectId, parsed.field, parsed.locale, parsed.sourceText, parsed.translatedText, parsed.aiJobId],
  );
  return { translation: row, jobId: job.id };
}

/** The published translation for one field, or null. Drafts never resolve. */
export async function getPublishedTranslation(client, { subjectType, subjectId, field, locale }) {
  const { rows: [row] } = await client.query(
    `SELECT translated_text FROM translations
      WHERE subject_type = $1 AND subject_id = $2 AND field = $3 AND locale = $4 AND status = 'published'
      ORDER BY updated_at DESC LIMIT 1`,
    [subjectType, subjectId, field, locale],
  );
  return row?.translated_text ?? null;
}

/** The published product texts for a locale, as { field: text }. */
export async function getPublishedProductTexts(client, productId, locale) {
  const { rows } = await client.query(
    `SELECT field, translated_text FROM translations
      WHERE subject_type = 'product' AND subject_id = $1 AND locale = $2 AND status = 'published'`,
    [productId, locale],
  );
  return Object.fromEntries(rows.map((r) => [r.field, r.translated_text]));
}

/** Swap published names/descriptions onto a list of product rows (one query). Rows without a published translation keep their own text. */
export async function applyProductTranslations(client, products, locale) {
  if (products.length === 0) return products;
  const ids = products.map((p) => p.id);
  const { rows } = await client.query(
    `SELECT subject_id, field, translated_text FROM translations
      WHERE subject_type = 'product' AND subject_id = ANY($1::uuid[]) AND locale = $2 AND status = 'published'`,
    [ids, locale],
  );
  const byId = new Map();
  for (const r of rows) {
    const cur = byId.get(r.subject_id) ?? {};
    cur[r.field] = r.translated_text;
    byId.set(r.subject_id, cur);
  }
  return products.map((p) => {
    const t = byId.get(p.id);
    return t ? { ...p, name: t.name ?? p.name, description: t.description ?? p.description } : p;
  });
}

/** Move a translation along its machine; null when it is not this org's or the edge does not exist. */
export async function transitionTranslation(client, orgId, translationId, toStatus) {
  const { rows: [row] } = await client.query(
    "SELECT id, status FROM translations WHERE id = $1 AND org_id = $2",
    [translationId, orgId],
  );
  if (!row) return null;
  const { rows: [edge] } = await client.query(
    "SELECT 1 FROM state_transitions WHERE entity = 'translations' AND from_status IS NOT DISTINCT FROM $1 AND to_status = $2",
    [row.status, toStatus],
  );
  if (!edge) return null;
  const { rows: [updated] } = await client.query(
    "UPDATE translations SET status = $2, updated_at = now() WHERE id = $1 RETURNING id, status",
    [translationId, toStatus],
  );
  return updated;
}

/** Language switcher links: the stored language (English) plus the enabled locales; the current one is plain text. Empty when the store has no non-English language enabled. */
export function renderLanguageSwitcher(locales, currentLocale, currentPath) {
  if (!locales.some((l) => l.locale !== "en")) return "";
  const entries = [{ code: "en", name: "English" }];
  for (const l of locales) {
    if (l.locale === "en") continue;
    entries.push({ code: l.locale, name: SUPPORTED_LOCALES.find((s) => s.code === l.locale)?.name ?? l.locale });
  }
  const links = entries.map((e) =>
    e.code === currentLocale
      ? `<strong>${escapeHtml(e.name)}</strong>`
      : `<a href="${escapeHtml(currentPath)}?lang=${escapeHtml(e.code)}">${escapeHtml(e.name)}</a>`,
  ).join(" | ");
  return `<p class="language-switcher">Read in: ${links}</p>`;
}
