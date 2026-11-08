// @botsteam-commerce/commerce-core — Master Spec v1.1 §35:
// Enterprise spreadsheet catalog import/export.
//
// One durable job per upload (import_jobs). The file lives in the
// job row, so dry-run, commit, retry and rollback never depend on
// an orphan file. The wizard is: upload → dry-run validation →
// owner review (before/after diff + margin guardrails) → approval
// → transactional commit by batch → manifest + rollback snapshot.
// An unknown input is a row error, never a guessed value. A
// formula cell contributes its cached value only. Cost prices never
// change through a localized price sheet — master supplier costs
// change only through the SupplierOffers sheet. Money is always
// integer minor units in the database; sheets show decimals.
//
// Sheets the platform can commit today: Categories, Collections,
// Products, Variants, Prices, Inventory, SEO, Images,
// SupplierOffers, Translations. Sheets with no backing table yet
// (Bundles, BundleComponents, B2BPricing, Markets, Metafields,
// ShippingProfiles, DigitalAssets) are validated for shape and
// reported as skipped — never silently dropped, never faked as
// applied. Images are stored (product_media) and the storefront
// gallery renders them in the §36 delight build; the manifest
// says so.

import { createHash, randomUUID } from "node:crypto";
import { walkMachine } from "./ai-manager.mjs";
import { enforceTenantLimit } from "./saas-billing.mjs";
import { parseSpreadsheet, excelSerialToIso } from "./spreadsheet.mjs";
import { renderXlsxWorkbook, renderCsv } from "./exports.mjs";
import { SUPPORTED_LOCALES } from "./validation.mjs";

export const SCHEMA_VERSION = "1.1";

export const IMPORT_KINDS = [
  "create", "update", "upsert", "append_variants", "stock_only",
  "price_only", "seo_only", "media_only", "supplier_mapping",
  "translations", "category_assignment", "bundle_components",
  "b2b_tier_prices",
];

export const MAX_IMPORT_FILE_BYTES = 25 * 1024 * 1024;
export const COMMIT_BATCH_SIZE = 500;

const KIND_SHEETS = {
  create: ["Categories", "Collections", "Products", "Variants", "Prices", "Inventory", "SEO", "Images", "SupplierOffers", "Translations"],
  update: ["Categories", "Collections", "Products", "Variants", "Prices", "Inventory", "SEO", "Images", "SupplierOffers", "Translations"],
  upsert: ["Categories", "Collections", "Products", "Variants", "Prices", "Inventory", "SEO", "Images", "SupplierOffers", "Translations"],
  append_variants: ["Variants", "Prices", "Inventory"],
  stock_only: ["Inventory"],
  price_only: ["Prices"],
  seo_only: ["SEO"],
  media_only: ["Images"],
  supplier_mapping: ["SupplierOffers"],
  translations: ["Translations"],
  category_assignment: ["Categories", "Collections", "Products"],
  bundle_components: ["Bundles", "BundleComponents"],
  b2b_tier_prices: ["B2BPricing"],
};

// Sheets with no backing table yet — validated for shape, reported
// as skipped with a reason, never applied.
export const UNSUPPORTED_SHEETS = {
  Bundles: "bundle definitions arrive with the Commerce Models build",
  BundleComponents: "bundle definitions arrive with the Commerce Models build",
  B2BPricing: "B2B tier pricing arrives with the Commerce Models B2B build",
  Markets: "markets are not yet modelled — prices apply per store",
  Metafields: "metafields are not yet modelled",
  ShippingProfiles: "shipping profiles are not yet modelled",
  DigitalAssets: "digital assets are not yet modelled",
};

export const CATALOG_SHEETS = {
  ReadMe: { columns: ["field", "value"], note: "How to use this workbook." },
  Products: {
    columns: ["product_id", "handle", "title", "subtitle", "description_html_or_richtext", "brand", "product_type", "category_id", "status", "tags", "product_kind", "country_of_origin", "hs_code", "tax_code"],
    note: "One row per product. product_id (UUID) or handle identifies the product; blank product_id + new handle = create. status: draft, active, archived.",
  },
  Variants: {
    columns: ["variant_id", "product_id", "handle", "sku", "barcode", "option1_name", "option1_value", "option2_name", "option2_value", "option3_name", "option3_value", "weight_grams", "status"],
    note: "One row per variant. variant_id or sku (+ product) identifies the variant. price lives on the Prices sheet; this sheet carries identity + weight + status.",
  },
  Prices: {
    columns: ["variant_id", "sku", "handle", "market_id", "currency", "cost_amount", "selling_price", "compare_at_price", "minimum_allowed_price", "effective_from", "effective_to", "tax_inclusion"],
    note: "selling_price and compare_at_price apply to the variant. cost_amount is informational only — it never overwrites the supplier cost. market_id must be blank (one price per variant; markets arrive later). minimum_allowed_price is enforced by the margin-floor check.",
  },
  Inventory: {
    columns: ["variant_id", "sku", "handle", "location_id", "supplier_id", "supplier_name", "available_quantity", "reserved_quantity", "lead_time_days", "last_synced_at", "inventory_policy"],
    note: "available_quantity must be >= reserved_quantity. inventory_policy: deny_oversell, allow_oversell, track_only.",
  },
  Images: {
    columns: ["product_id", "handle", "variant_id", "sku", "source_url", "asset_id", "position", "alt_text", "media_type", "is_primary"],
    note: "source_url must be a public http(s) image URL (jpg, jpeg, png, webp, avif, gif). The file is never fetched at import — the URL is validated and stored. media_type: image, video, model.",
  },
  Collections: {
    columns: ["collection_id", "handle", "title", "description", "status", "kind", "parent_id"],
    note: "kind: collection or category. A missing kind defaults to collection.",
  },
  Categories: {
    columns: ["category_id", "name", "parent_id", "slug"],
    note: "Categories are collections of kind 'category'. slug must be unique per store.",
  },
  SEO: {
    columns: ["product_id", "handle", "locale", "meta_title", "meta_description", "canonical_path", "slug", "index_policy"],
    note: "locale must be a supported locale code. index_policy: index or noindex.",
  },
  Suppliers: {
    columns: ["supplier_id", "name", "adapter", "status"],
    note: "Reference only — suppliers are integrations and are never created by an import. Unknown supplier = row error.",
  },
  SupplierOffers: {
    columns: ["supplier_id", "supplier_name", "supplier_sku", "supplier_product_id", "variant_id", "sku", "handle", "cost_minor", "currency", "is_primary", "moq", "lead_time_days"],
    note: "cost_minor is integer minor units. is_primary: only one primary offer per variant — setting one unsets the previous primary.",
  },
  ShippingProfiles: {
    columns: ["shipping_profile_id", "name", "country", "rate_minor", "currency"],
    note: "Not yet modelled — rows are validated for shape and skipped.",
  },
  Bundles: {
    columns: ["bundle_id", "title", "status", "market_id", "pricing_method", "bundle_price", "valid_from", "valid_to"],
    note: "Not yet modelled — rows are validated for shape and skipped.",
  },
  BundleComponents: {
    columns: ["bundle_id", "variant_id", "sku", "quantity", "required", "group_id"],
    note: "Not yet modelled — rows are validated for shape and skipped.",
  },
  B2BPricing: {
    columns: ["company_group_id", "variant_id", "sku", "market_id", "min_qty", "max_qty", "unit_price", "currency", "moq", "order_multiple", "effective_from", "effective_to"],
    note: "Not yet modelled — rows are validated for shape and skipped.",
  },
  Markets: {
    columns: ["market_id", "country", "currency", "status"],
    note: "Not yet modelled — rows are validated for shape and skipped.",
  },
  Translations: {
    columns: ["product_id", "handle", "locale", "field", "value", "status"],
    note: "field: name or description. value is the translated text; the current text is kept as the source.",
  },
  Metafields: {
    columns: ["owner_id", "owner_type", "key", "value", "value_type"],
    note: "Not yet modelled — rows are validated for shape and skipped.",
  },
  DigitalAssets: {
    columns: ["asset_id", "source_url", "alt_text", "media_type", "rights_status"],
    note: "Not yet modelled — rows are validated for shape and skipped.",
  },
};

function importError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// ---- value parsing (never guess) ----

const CURRENCY_PRECISION = { JPY: 0, KRW: 0, VND: 0, CLP: 0, BHD: 3, KWD: 3, OMR: 3, JOD: 3, IQD: 3, LYD: 3, TND: 3 };
const KNOWN_CURRENCIES = new Set([
  "USD", "EUR", "GBP", "INR", "AED", "JPY", "KRW", "VND", "CLP", "BHD", "KWD", "OMR", "JOD", "IQD", "LYD", "TND",
  "AUD", "CAD", "CHF", "CNY", "HKD", "SGD", "NZD", "SEK", "NOK", "DKK", "PLN", "CZK", "HUF", "ILS", "MXN", "BRL",
  "ZAR", "TRY", "THB", "MYR", "IDR", "PHP", "PKR", "BDT", "LKR", "NPR", "SAR", "QAR", "KZT", "UAH", "RON", "BGN",
]);

export function parseMoneyDecimal(value, currency) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof currency !== "string" || !KNOWN_CURRENCIES.has(currency)) {
    throw importError("invalid_currency", `unknown currency "${currency}" — use a 3-letter ISO code`);
  }
  const num = typeof value === "number" ? value : Number(String(value).trim().replace(/,/g, ""));
  if (!Number.isFinite(num)) throw importError("invalid_money", `"${value}" is not a number`);
  if (num < 0) throw importError("negative_money", `money cannot be negative (got ${num})`);
  const precision = CURRENCY_PRECISION[currency] ?? 2;
  return Math.round(num * 10 ** precision);
}

export function minorToDecimal(minor, currency = "USD") {
  if (minor === null || minor === undefined) return null;
  const precision = CURRENCY_PRECISION[currency] ?? 2;
  return minor / 10 ** precision;
}

export function parseIntCell(value, { field, min = null, required = false } = {}) {
  if (value === null || value === undefined || value === "") {
    if (required) throw importError("missing_value", `${field} is required`);
    return null;
  }
  const num = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isInteger(num)) throw importError("invalid_integer", `${field} must be a whole number (got "${value}")`);
  if (min !== null && num < min) throw importError("out_of_range", `${field} must be >= ${min} (got ${num})`);
  return num;
}

export function parseBoolCell(value, { field, required = false } = {}) {
  if (value === null || value === undefined || value === "") {
    if (required) throw importError("missing_value", `${field} is required`);
    return null;
  }
  if (typeof value === "boolean") return value;
  const text = String(value).trim().toLowerCase();
  if (["true", "1", "yes", "y"].includes(text)) return true;
  if (["false", "0", "no", "n"].includes(text)) return false;
  throw importError("invalid_boolean", `${field} must be true/false (got "${value}")`);
}

export function parseTextCell(value, { field, required = false, maxLength = null } = {}) {
  if (value === null || value === undefined || value === "") {
    if (required) throw importError("missing_value", `${field} is required`);
    return null;
  }
  const text = String(value).trim();
  if (text === "" && required) throw importError("missing_value", `${field} is required`);
  if (maxLength !== null && text.length > maxLength) throw importError("too_long", `${field} is ${text.length} characters; the limit is ${maxLength}`);
  return text === "" ? null : text;
}

export function parseDateCell(value, { field, required = false } = {}) {
  if (value === null || value === undefined || value === "") {
    if (required) throw importError("missing_value", `${field} is required`);
    return null;
  }
  if (typeof value === "number") {
    const iso = excelSerialToIso(value);
    if (!iso) throw importError("invalid_date", `${field} is not a valid Excel date (got ${value})`);
    return iso;
  }
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) throw importError("invalid_date", `${field} must be an ISO date (YYYY-MM-DD) or an Excel date (got "${text}")`);
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw importError("invalid_date", `${field} is not a valid date (got "${text}")`);
  return text.slice(0, 10);
}

const IMAGE_EXTENSIONS = new Set(["jpg", "jpeg", "png", "webp", "avif", "gif"]);
const PRIVATE_HOST = /^(localhost|127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|0\.0\.0\.0|\[::1\])/i;

export function validateImageUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw importError("invalid_url", `"${url}" is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw importError("invalid_url", `image URLs must be http(s) (got ${parsed.protocol})`);
  }
  if (PRIVATE_HOST.test(parsed.hostname)) {
    throw importError("unsafe_url", `image host "${parsed.hostname}" is private or local — only public hosts are accepted`);
  }
  const ext = parsed.pathname.split(".").pop()?.toLowerCase().split("?")[0] ?? "";
  if (!IMAGE_EXTENSIONS.has(ext)) {
    throw importError("invalid_image", `image URL must end in jpg, jpeg, png, webp, avif or gif (got "${url}")`);
  }
  return url;
}

export function isValidLocale(code) {
  return SUPPORTED_LOCALES.some((l) => l.code === code);
}

// ---- templates + catalog export ----

export function catalogTemplateSheets() {
  const sheets = [{
    name: "ReadMe",
    columns: ["field", "value"],
    rows: [
      { field: "schema_version", value: SCHEMA_VERSION },
      { field: "instructions", value: "One sheet per entity. Fill in rows under the header; leave a sheet empty to change nothing in it. IDs identify existing records; a blank ID + new handle/SKU creates. Unknown columns are warned, never reinterpreted. Money is a decimal amount in the row's currency. Dates are YYYY-MM-DD." },
      { field: "matching", value: "Products match by product_id, then handle. Variants match by variant_id, then sku within the product. A row matching more than one record is an error." },
      { field: "blank", value: "Blank means unchanged, unless the import settings say blank = clear." },
      { field: "limits", value: "Max file 25 MB, max 50,000 rows per sheet, max 25 sheets. .xlsx and .csv only; .xls is not parsed." },
    ],
  }];
  for (const [name, def] of Object.entries(CATALOG_SHEETS)) {
    if (name === "ReadMe") continue;
    sheets.push({ name, columns: def.columns, rows: [] });
  }
  return sheets;
}

export function catalogTemplate({ format = "xlsx" } = {}) {
  if (format !== "xlsx" && format !== "csv") throw importError("unsupported_format", `templates come as .xlsx or .csv (got ${format})`);
  const sheets = catalogTemplateSheets();
  if (format === "csv") {
    const products = sheets.find((s) => s.name === "Products");
    return { filename: "catalog-template.csv", contentType: "text/csv; charset=utf-8", bytes: Buffer.from(renderCsv(products.columns, []), "utf8") };
  }
  return {
    filename: "catalog-template.xlsx",
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    bytes: renderXlsxWorkbook(sheets),
  };
}

// ---- catalog export (the round-trip source) ----

export async function exportCatalog(client, orgId, { storeId = null, format = "xlsx" } = {}) {
  if (format !== "xlsx" && format !== "csv") throw importError("unsupported_format", `catalog exports come as .xlsx or .csv (got ${format})`);
  const storeFilter = storeId ? "AND s.id = $2" : "";
  const params = storeId ? [orgId, storeId] : [orgId];
  const q = (sql, p = params) => client.query(sql, p);
  const { rows: products } = await q(
    `SELECT p.id, p.slug, p.name, p.description, p.status, p.hs_code, p.country_of_origin, b.name AS brand
     FROM products p JOIN stores s ON s.id = p.store_id LEFT JOIN brands b ON b.id = p.brand_id
     WHERE s.org_id = $1 ${storeFilter} ORDER BY p.slug`, params);
  const { rows: variants } = await q(
    `SELECT v.id, v.product_id, v.sku, v.price_minor, v.currency, v.compare_at_minor, v.min_price_minor, v.weight_grams, v.status, p.slug AS handle
     FROM product_variants v JOIN products p ON p.id = v.product_id JOIN stores s ON s.id = p.store_id
     WHERE s.org_id = $1 ${storeFilter} ORDER BY p.slug, v.sku`, params);
  const { rows: inventory } = await q(
    `SELECT r.variant_id, v.sku, p.slug AS handle, r.location_id, r.supplier_id, s2.name AS supplier_name, r.available_quantity, r.reserved_quantity, r.lead_time_days, r.last_synced_at, r.inventory_policy
     FROM inventory_records r JOIN product_variants v ON v.id = r.variant_id JOIN products p ON p.id = v.product_id JOIN stores s ON s.id = p.store_id LEFT JOIN suppliers s2 ON s2.id = r.supplier_id
     WHERE s.org_id = $1 ${storeFilter} ORDER BY p.slug, v.sku`, params);
  const { rows: seo } = await q(
    `SELECT o.product_id, p.slug AS handle, o.locale, o.meta_title, o.meta_description, o.canonical_path, o.slug, o.index_policy
     FROM seo_overrides o JOIN products p ON p.id = o.product_id JOIN stores s ON s.id = p.store_id
     WHERE s.org_id = $1 ${storeFilter} ORDER BY p.slug, o.locale`, params);
  const { rows: media } = await q(
    `SELECT m.product_id, p.slug AS handle, m.variant_id, v.sku, m.source_url, m.asset_id, m.position, m.alt_text, m.media_type, m.is_primary
     FROM product_media m JOIN products p ON p.id = m.product_id JOIN stores s ON s.id = p.store_id LEFT JOIN product_variants v ON v.id = m.variant_id
     WHERE s.org_id = $1 ${storeFilter} ORDER BY p.slug, m.position`, params);
  const { rows: collections } = await q(
    `SELECT c.id, c.slug, c.title, c.description, c.status, c.kind FROM collections c JOIN stores s ON s.id = c.store_id
     WHERE s.org_id = $1 ${storeFilter} ORDER BY c.kind, c.slug`, params);
  const { rows: offers } = await q(
    `SELECT o.variant_id, v.sku, p.slug AS handle, o.supplier_product_id, sp.supplier_sku, sp.supplier_id, s2.name AS supplier_name, o.cost_minor, o.currency, o.is_primary, o.moq, o.lead_time_days
     FROM supplier_offers o JOIN product_variants v ON v.id = o.variant_id JOIN products p ON p.id = v.product_id JOIN stores s ON s.id = p.store_id JOIN supplier_products sp ON sp.id = o.supplier_product_id JOIN suppliers s2 ON s2.id = sp.supplier_id
     WHERE s.org_id = $1 ${storeFilter} ORDER BY p.slug, v.sku`, params);
  const { rows: translations } = await q(
    `SELECT t.subject_id AS product_id, p.slug AS handle, t.locale, t.field, t.translated_text AS value, t.status
     FROM translations t JOIN products p ON p.id = t.subject_id JOIN stores s ON s.id = p.store_id
     WHERE s.org_id = $1 AND t.subject_type = 'product' ${storeFilter} ORDER BY p.slug, t.locale`, params);
  const dec = (minor, currency) => (minor === null || minor === undefined ? null : minorToDecimal(minor, currency));
  const sheets = [
    { name: "ReadMe", columns: ["field", "value"], rows: [
      { field: "schema_version", value: SCHEMA_VERSION },
      { field: "store_id", value: storeId ?? "all stores in this org" },
      { field: "generated_at", value: new Date().toISOString() },
      { field: "products", value: products.length },
      { field: "variants", value: variants.length },
      { field: "note", value: "Re-import this file to update exactly these records. SKUs and barcodes are text — never retype them as numbers." },
    ] },
    { name: "Products", columns: CATALOG_SHEETS.Products.columns, rows: products.map((p) => ({ product_id: p.id, handle: p.slug, title: p.name, subtitle: null, description_html_or_richtext: p.description, brand: p.brand, product_type: null, category_id: null, status: p.status, tags: null, product_kind: null, country_of_origin: p.country_of_origin, hs_code: p.hs_code, tax_code: null })) },
    { name: "Variants", columns: CATALOG_SHEETS.Variants.columns, rows: variants.map((v) => ({ variant_id: v.id, product_id: v.product_id, handle: v.handle, sku: v.sku, barcode: null, option1_name: null, option1_value: null, option2_name: null, option2_value: null, option3_name: null, option3_value: null, weight_grams: v.weight_grams, status: v.status })) },
    { name: "Prices", columns: CATALOG_SHEETS.Prices.columns, rows: variants.map((v) => ({ variant_id: v.id, sku: v.sku, handle: v.handle, market_id: null, currency: v.currency, cost_amount: null, selling_price: dec(v.price_minor, v.currency), compare_at_price: dec(v.compare_at_minor, v.currency), minimum_allowed_price: dec(v.min_price_minor, v.currency), effective_from: null, effective_to: null, tax_inclusion: null })) },
    { name: "Inventory", columns: CATALOG_SHEETS.Inventory.columns, rows: inventory.map((r) => ({ variant_id: r.variant_id, sku: r.sku, handle: r.handle, location_id: r.location_id, supplier_id: r.supplier_id, supplier_name: r.supplier_name, available_quantity: r.available_quantity, reserved_quantity: r.reserved_quantity, lead_time_days: r.lead_time_days, last_synced_at: r.last_synced_at ? new Date(r.last_synced_at).toISOString().slice(0, 10) : null, inventory_policy: r.inventory_policy })) },
    { name: "Images", columns: CATALOG_SHEETS.Images.columns, rows: media.map((m) => ({ product_id: m.product_id, handle: m.handle, variant_id: m.variant_id, sku: m.sku, source_url: m.source_url, asset_id: m.asset_id, position: m.position, alt_text: m.alt_text, media_type: m.media_type, is_primary: m.is_primary })) },
    { name: "Collections", columns: CATALOG_SHEETS.Collections.columns, rows: collections.filter((c) => c.kind !== "category").map((c) => ({ collection_id: c.id, handle: c.slug, title: c.title, description: c.description, status: c.status, kind: c.kind, parent_id: null })) },
    { name: "Categories", columns: CATALOG_SHEETS.Categories.columns, rows: collections.filter((c) => c.kind === "category").map((c) => ({ category_id: c.id, name: c.title, parent_id: null, slug: c.slug })) },
    { name: "SEO", columns: CATALOG_SHEETS.SEO.columns, rows: seo.map((o) => ({ product_id: o.product_id, handle: o.handle, locale: o.locale, meta_title: o.meta_title, meta_description: o.meta_description, canonical_path: o.canonical_path, slug: o.slug, index_policy: o.index_policy })) },
    { name: "SupplierOffers", columns: CATALOG_SHEETS.SupplierOffers.columns, rows: offers.map((o) => ({ supplier_id: o.supplier_id, supplier_name: o.supplier_name, supplier_sku: o.supplier_sku, supplier_product_id: o.supplier_product_id, variant_id: o.variant_id, sku: o.sku, handle: o.handle, cost_minor: o.cost_minor, currency: o.currency, is_primary: o.is_primary, moq: o.moq, lead_time_days: o.lead_time_days })) },
    { name: "Translations", columns: CATALOG_SHEETS.Translations.columns, rows: translations.map((t) => ({ product_id: t.product_id, handle: t.handle, locale: t.locale, field: t.field, value: t.value, status: t.status })) },
  ];
  const sha256 = createHash("sha256").update(JSON.stringify(sheets)).digest("hex");
  if (format === "csv") {
    const productsSheet = sheets.find((s) => s.name === "Products");
    return { filename: "catalog-export.csv", contentType: "text/csv; charset=utf-8", bytes: Buffer.from(renderCsv(productsSheet.columns, productsSheet.rows), "utf8"), manifest: { format, storeId, sheets: sheets.map((s) => ({ name: s.name, rows: s.rows.length })), sha256, generatedAt: new Date().toISOString() } };
  }
  return {
    filename: "catalog-export.xlsx",
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    bytes: renderXlsxWorkbook(sheets),
    manifest: { format, storeId, sheets: sheets.map((s) => ({ name: s.name, rows: s.rows.length })), sha256, generatedAt: new Date().toISOString() },
  };
}

// ---- job lifecycle ----

export async function createImportJob(client, orgId, { storeId = null, kind = "upsert", filename, contentType, fileBytes, mapping = {}, settings = {}, idempotencyKey = null, createdBy = null }) {
  if (!IMPORT_KINDS.includes(kind)) throw importError("invalid_import_kind", `kind must be one of ${IMPORT_KINDS.join(", ")}`);
  if (!Buffer.isBuffer(fileBytes) || fileBytes.length === 0) throw importError("empty_file", "the uploaded file is empty");
  if (fileBytes.length > MAX_IMPORT_FILE_BYTES) throw importError("file_too_large", `this file is ${(fileBytes.length / 1048576).toFixed(1)} MB; the limit is ${MAX_IMPORT_FILE_BYTES / 1048576} MB`);
  if (typeof filename !== "string" || filename.trim() === "") throw importError("invalid_filename", "the upload needs a filename");
  if (!storeId) throw importError("missing_store", "an import needs a store — the catalog is store-scoped");
  {
    const { rows: [store] } = await client.query("SELECT id FROM stores WHERE id = $1", [storeId]);
    if (!store) throw importError("unknown_store", "no such store in this org");
  }
  const key = idempotencyKey ?? randomUUID();
  const sha256 = createHash("sha256").update(fileBytes).digest("hex");
  const { rows: [job] } = await client.query(
    `INSERT INTO import_jobs (org_id, store_id, kind, filename, content_type, file_bytes, file_sha256, schema_version, mapping, settings, idempotency_key, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12)
     ON CONFLICT (org_id, idempotency_key) DO NOTHING
     RETURNING id, org_id, store_id, kind, status, filename, content_type, file_sha256, schema_version, mapping, settings, manifest, snapshot, idempotency_key, created_at, updated_at`,
    [orgId, storeId, kind, filename.trim(), contentType || "application/octet-stream", fileBytes, sha256, SCHEMA_VERSION, JSON.stringify(mapping), JSON.stringify(settings), key, createdBy],
  );
  if (!job) throw importError("duplicate_import", "an import with this idempotency key already exists — the first upload is the one that counts");
  return job;
}

export async function getImportJob(client, orgId, jobId) {
  const { rows: [job] } = await client.query(
    "SELECT id, org_id, store_id, kind, status, filename, content_type, file_sha256, schema_version, mapping, settings, manifest, snapshot, idempotency_key, created_at, updated_at FROM import_jobs WHERE id = $1",
    [jobId],
  );
  if (!job || job.org_id !== orgId) throw importError("import_not_found", "no such import job");
  return job;
}

export async function listImportJobs(client, orgId, { limit = 20 } = {}) {
  const { rows } = await client.query(
    "SELECT id, kind, status, filename, created_at, updated_at FROM import_jobs ORDER BY created_at DESC LIMIT $1",
    [Math.max(1, Math.min(100, limit))],
  );
  return rows;
}

export async function getImportJobRows(client, orgId, jobId, { status = null, limit = 200 } = {}) {
  await getImportJob(client, orgId, jobId);
  const { rows } = await client.query(
    `SELECT id, sheet, row_number, raw, action, status, error FROM import_job_rows
     WHERE job_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY sheet, row_number LIMIT $3`,
    [jobId, status, Math.max(1, Math.min(1000, limit))],
  );
  return rows;
}

// ---- validation (dry-run) ----

function slugify(text) {
  return String(text).toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function rowError(column, value, message, fix = null) {
  return { column, value: value === null || value === undefined ? null : String(value).slice(0, 200), message, fix };
}

// The pairing key for a variant and its price: product handle (or
// id) + sku, so a new variant and its Prices row find each other.
function planKey(plan) {
  const raw = plan.raw ?? {};
  const product = raw.handle ?? raw.product_id ?? plan.resolved?.plannedHandle ?? "";
  return `${product}:${raw.sku ?? plan.resolved?.sku ?? ""}`;
}

function mapRow(sheet, columns, row, mapping) {
  const mapped = {};
  const unknown = [];
  const lower = new Map(columns.map((c) => [c.toLowerCase(), c]));
  const sheetMapping = mapping?.[sheet] ?? {};
  for (const source of columns) {
    const canonical = sheetMapping[source] ?? sheetMapping[source.toLowerCase()] ?? (CATALOG_SHEETS[sheet]?.columns.includes(source) ? source : null);
    if (canonical) mapped[canonical] = row[source];
    else if (!/^__col_\d+$/.test(source)) unknown.push(source);
  }
  // Default mapping: an exact header match (case-insensitive) for
  // every canonical column not already mapped.
  for (const canonical of CATALOG_SHEETS[sheet]?.columns ?? []) {
    if (mapped[canonical] === undefined && lower.has(canonical.toLowerCase())) mapped[canonical] = row[lower.get(canonical.toLowerCase())];
  }
  return { mapped, unknown };
}

async function loadCatalog(client, orgId, storeId) {
  const [products, variants, suppliers, collections, brands, seo, inventory, media, offers, supplierProducts, translations] = await Promise.all([
    client.query("SELECT id, slug, name, description, status, brand_id, hs_code, country_of_origin FROM products WHERE store_id = $1", [storeId]),
    client.query("SELECT v.id, v.product_id, v.sku, v.price_minor, v.currency, v.compare_at_minor, v.min_price_minor, v.weight_grams, v.status, p.slug AS handle FROM product_variants v JOIN products p ON p.id = v.product_id WHERE p.store_id = $1", [storeId]),
    client.query("SELECT id, name, adapter, status FROM suppliers WHERE org_id = $1", [orgId]),
    client.query("SELECT id, slug, title, description, status, kind FROM collections WHERE store_id = $1", [storeId]),
    client.query("SELECT id, name FROM brands WHERE org_id = $1", [orgId]),
    client.query("SELECT product_id, locale, meta_title, meta_description, canonical_path, slug, index_policy FROM seo_overrides WHERE product_id IN (SELECT id FROM products WHERE store_id = $1)", [storeId]),
    client.query("SELECT variant_id, location_id, available_quantity, reserved_quantity, lead_time_days, inventory_policy, supplier_id FROM inventory_records WHERE variant_id IN (SELECT v.id FROM product_variants v JOIN products p ON p.id = v.product_id WHERE p.store_id = $1)", [storeId]),
    client.query("SELECT product_id, variant_id, source_url, position, alt_text, media_type, is_primary FROM product_media WHERE product_id IN (SELECT id FROM products WHERE store_id = $1)", [storeId]),
    client.query("SELECT variant_id, supplier_product_id, cost_minor, currency, moq, lead_time_days, is_primary FROM supplier_offers WHERE variant_id IN (SELECT v.id FROM product_variants v JOIN products p ON p.id = v.product_id WHERE p.store_id = $1)", [storeId]),
    client.query("SELECT id, supplier_id, supplier_sku FROM supplier_products WHERE supplier_id IN (SELECT id FROM suppliers WHERE org_id = $1)", [orgId]),
    client.query("SELECT subject_id, field, locale, translated_text, status FROM translations WHERE org_id = $1 AND subject_type = 'product'", [orgId]),
  ]);
  return {
    productsById: new Map(products.rows.map((p) => [p.id, p])),
    productsByHandle: new Map(products.rows.map((p) => [p.slug, p])),
    variantsById: new Map(variants.rows.map((v) => [v.id, v])),
    variantsBySku: new Map(variants.rows.map((v) => [`${v.product_id}:${v.sku}`, v])),
    suppliersById: new Map(suppliers.rows.map((s) => [s.id, s])),
    suppliersByName: new Map(suppliers.rows.map((s) => [s.name.toLowerCase(), s])),
    collectionsById: new Map(collections.rows.map((c) => [c.id, c])),
    collectionsBySlugKind: new Map(collections.rows.map((c) => [`${c.kind}:${c.slug}`, c])),
    brandsByName: new Map(brands.rows.map((b) => [b.name.toLowerCase(), b])),
    seoByProductLocale: new Map(seo.rows.map((o) => [`${o.product_id}:${o.locale}`, o])),
    inventoryByVariantLocation: new Map(inventory.rows.map((r) => [`${r.variant_id}:${r.location_id}`, r])),
    mediaByProductUrl: new Map(media.rows.map((m) => [`${m.product_id}:${m.source_url}`, m])),
    offersByVariantSupplierProduct: new Map(offers.rows.map((o) => [`${o.variant_id}:${o.supplier_product_id}`, o])),
    supplierProductsBySku: new Map(supplierProducts.rows.map((sp) => [`${sp.supplier_id}:${sp.supplier_sku}`, sp])),
    translationsByKey: new Map(translations.rows.map((t) => [`${t.subject_id}:${t.field}:${t.locale}`, t])),
  };
}

function diffField(changes, field, from, to) {
  if (from !== to) changes[field] = { from: from ?? null, to: to ?? null };
}

export async function validateParsed(client, orgId, job, parsed) {
  const storeId = job.store_id;
  if (!storeId) throw importError("missing_store", "this import has no store — pick one before validating");
  const catalog = await loadCatalog(client, orgId, storeId);
  const allowedSheets = new Set(KIND_SHEETS[job.kind] ?? []);
  const blankMeansClear = job.settings?.blankMeansClear === true;
  const manifest = {
    schemaVersion: SCHEMA_VERSION, generatedAt: new Date().toISOString(),
    sheets: {}, totals: { create: 0, update: 0, unchanged: 0, conflict: 0, invalid: 0, duplicate: 0, skipped: 0 },
    warnings: [], unknownColumns: {}, diffSample: [], risky: { priceChangesOver50Pct: 0, archived: 0 },
    created: { brands: [], collections: [], supplierProducts: [] },
  };
  const plans = [];
  const plannedProducts = new Map(); // handle -> { id: string|null (null = new in this file) }
  for (const p of catalog.productsByHandle.values()) plannedProducts.set(p.slug, { id: p.id });
  const seen = { productHandle: new Set(), variantSku: new Set(), collectionSlug: new Set(), offerKey: new Set() };

  const count = (sheet, action) => {
    manifest.sheets[sheet] ??= { create: 0, update: 0, unchanged: 0, conflict: 0, invalid: 0, duplicate: 0, skipped: 0 };
    manifest.sheets[sheet][action]++;
    manifest.totals[action]++;
  };
  const pushPlan = (plan) => { plans.push(plan); count(plan.sheet, plan.action); };

  for (const rawSheet of parsed.sheets) {
    let sheet = rawSheet;
    if (rawSheet.name === "CSV") {
      const forced = job.mapping?.csvSheet;
      if (forced && CATALOG_SHEETS[forced]) {
        sheet = { ...rawSheet, name: forced };
      } else {
        const candidates = Object.entries(CATALOG_SHEETS).filter(([name, def]) =>
          name !== "ReadMe" && !UNSUPPORTED_SHEETS[name] &&
          rawSheet.columns.some((c) => def.columns.includes(c)) &&
          rawSheet.columns.every((c) => def.columns.includes(c) || /^__col_\d+$/.test(c)));
        if (candidates.length === 1) {
          sheet = { ...rawSheet, name: candidates[0][0] };
        } else {
          manifest.warnings.push(`the CSV file does not match a single sheet${candidates.length > 1 ? ` (it matches ${candidates.map(([n]) => n).join(", ")})` : ""} — use an .xlsx file, or pick the sheet in the upload form`);
          for (const row of rawSheet.rows) pushPlan({ sheet: "CSV", rowNumber: row.__row, raw: row, action: "skipped", errors: [rowError(null, null, "this CSV does not match a single canonical sheet")] });
          continue;
        }
      }
    }
    const def = CATALOG_SHEETS[sheet.name];
    if (!def) {
      manifest.warnings.push(`sheet "${sheet.name}" is not a canonical sheet — its ${sheet.rows.length} rows were skipped`);
      for (const row of sheet.rows) pushPlan({ sheet: sheet.name, rowNumber: row.__row, raw: row, action: "skipped", errors: [rowError(null, null, `unknown sheet "${sheet.name}"`, "use a canonical sheet from the template")] });
      continue;
    }
    if (UNSUPPORTED_SHEETS[sheet.name]) {
      for (const row of sheet.rows) pushPlan({ sheet: sheet.name, rowNumber: row.__row, raw: row, action: "skipped", errors: [rowError(null, null, UNSUPPORTED_SHEETS[sheet.name])] });
      if (sheet.rows.length > 0) manifest.warnings.push(`sheet "${sheet.name}": ${sheet.rows.length} rows skipped — ${UNSUPPORTED_SHEETS[sheet.name]}`);
      continue;
    }
    if (!allowedSheets.has(sheet.name)) {
      for (const row of sheet.rows) pushPlan({ sheet: sheet.name, rowNumber: row.__row, raw: row, action: "skipped", errors: [rowError(null, null, `sheet "${sheet.name}" is not in scope for a ${job.kind} import`)] });
      continue;
    }
    const handlers = { Categories: validateCategories, Collections: validateCollections, Products: validateProducts, Variants: validateVariants, Prices: validatePrices, Inventory: validateInventory, SEO: validateSeo, Images: validateImages, SupplierOffers: validateSupplierOffers, Translations: validateTranslations };
    const handler = handlers[sheet.name];
    if (!handler) continue;
    const ctx = { client, orgId, storeId, catalog, plannedProducts, seen, manifest, blankMeansClear, mapping: job.mapping };
    for (const row of sheet.rows) {
      const { mapped, unknown } = mapRow(sheet.name, sheet.columns, row, job.mapping);
      if (unknown.length > 0) {
        manifest.unknownColumns[sheet.name] ??= [];
        for (const u of unknown) if (!manifest.unknownColumns[sheet.name].includes(u)) manifest.unknownColumns[sheet.name].push(u);
      }
      pushPlan(await handler(ctx, sheet.name, row, mapped));
    }
  }

  // Cross-check: a new variant and its price are a pair. A
  // Variants create without a Prices row (or with a price row that
  // has no selling price) fails here, not at commit; a Prices
  // create without its variant row fails the same way.
  const variantCreates = new Map();
  const priceCreates = new Map();
  for (const plan of plans) {
    const key = planKey(plan);
    if (plan.sheet === "Variants" && plan.action === "create") variantCreates.set(key, plan);
    if (plan.sheet === "Prices" && plan.action === "create") priceCreates.set(key, plan);
  }
  for (const [key, plan] of variantCreates) {
    const price = priceCreates.get(key);
    if (!price || price.resolved?.selling === null || price.resolved?.selling === undefined) {
      plan.action = "invalid";
      plan.errors.push(rowError("selling_price", null, "a new variant needs a selling price on the Prices sheet", "add a Prices row for this sku"));
    }
  }
  for (const [key, plan] of priceCreates) {
    if (!variantCreates.has(key)) {
      plan.action = "invalid";
      plan.errors.push(rowError("sku", plan.raw?.sku, "no variant with this sku is created in this file", "add a Variants row for this sku"));
    }
  }
  // The same pairing rule for rows that reference a variant
  // created in this file (inventory, images, supplier offers):
  // without the Variants row that creates it, the row is invalid
  // here, not at commit.
  for (const plan of plans) {
    if (!["Inventory", "Images", "SupplierOffers"].includes(plan.sheet)) continue;
    if (plan.action !== "create" && plan.action !== "update") continue;
    if (!plan.resolved?.plannedHandle) continue;
    if (plan.sheet === "Images" && !plan.raw?.sku && !plan.raw?.variant_id) continue;
    if (!variantCreates.has(planKey(plan))) {
      plan.action = "invalid";
      plan.errors.push(rowError("sku", plan.raw?.sku, "no variant with this sku is created in this file", "add a Variants row for this sku"));
    }
  }
  // Recompute totals after the cross-check changed actions.
  manifest.sheets = {};
  manifest.totals = { create: 0, update: 0, unchanged: 0, conflict: 0, invalid: 0, duplicate: 0, skipped: 0 };
  for (const plan of plans) {
    manifest.sheets[plan.sheet] ??= { create: 0, update: 0, unchanged: 0, conflict: 0, invalid: 0, duplicate: 0, skipped: 0 };
    manifest.sheets[plan.sheet][plan.action]++;
    manifest.totals[plan.action]++;
  }

  // Diff sample: up to 10 update plans with real changes, for the
  // review screen.
  manifest.diffSample = plans.filter((p) => p.action === "update" && Object.keys(p.changes ?? {}).length > 0).slice(0, 10)
    .map((p) => ({ sheet: p.sheet, row: p.rowNumber, changes: p.changes }));
  manifest.totals.rows = plans.length;
  return { plans, manifest };
}

// Lookup only — a dry-run writes nothing. A missing brand is
// created at commit time (recorded in the plan as brandName).
function resolveBrand(ctx, name, manifest) {
  if (!name) return { brandId: null };
  const found = ctx.catalog.brandsByName.get(String(name).toLowerCase());
  if (found) return { brandId: found.id };
  if (!manifest.created.brands.includes(String(name).trim())) manifest.created.brands.push(String(name).trim());
  return { brandId: null, brandName: String(name).trim() };
}

function resolveProduct(ctx, mapped) {
  const productId = parseTextCell(mapped.product_id ?? null, { field: "product_id" });
  if (productId) {
    const found = ctx.catalog.productsById.get(productId);
    if (!found) return { error: rowError("product_id", productId, "no product with this id in this store") };
    return { product: found };
  }
  const handle = parseTextCell(mapped.handle ?? null, { field: "handle" });
  if (handle) {
    const planned = ctx.plannedProducts.get(handle);
    if (planned) return planned.id ? { product: ctx.catalog.productsById.get(planned.id) } : { product: null, plannedHandle: handle };
    const found = ctx.catalog.productsByHandle.get(handle);
    if (found) return { product: found };
    return { error: rowError("handle", handle, "no product with this handle in this store — create it in the Products sheet first") };
  }
  return { error: rowError("product_id", null, "a variant/price row needs product_id or handle", "fill product_id or handle") };
}

function resolveVariant(ctx, mapped) {
  const variantId = parseTextCell(mapped.variant_id ?? null, { field: "variant_id" });
  if (variantId) {
    const found = ctx.catalog.variantsById.get(variantId);
    if (!found) return { error: rowError("variant_id", variantId, "no variant with this id in this store") };
    return { variant: found };
  }
  const sku = parseTextCell(mapped.sku ?? null, { field: "sku" });
  if (!sku) return { error: rowError("sku", null, "this row needs variant_id or sku", "fill variant_id or sku") };
  const product = resolveProduct(ctx, mapped);
  if (product.error) return { error: product.error };
  if (!product.product) return { variant: null, plannedHandle: product.plannedHandle, sku };
  const found = ctx.catalog.variantsBySku.get(`${product.product.id}:${sku}`);
  if (!found) return { variant: null, plannedHandle: product.product.slug, sku };
  return { variant: found };
}

async function validateCategories(ctx, sheet, row, mapped) {
  const errors = [];
  let name = null; let slug = null;
  try { name = parseTextCell(mapped.name, { field: "name", required: true, maxLength: 100 }); } catch (e) { errors.push(rowError("name", mapped.name, e.message)); }
  try { slug = parseTextCell(mapped.slug, { field: "slug", maxLength: 100 }) ?? (name ? slugify(name) : null); } catch (e) { errors.push(rowError("slug", mapped.slug, e.message)); }
  if (slug && !/^[a-z0-9-]+$/.test(slug)) errors.push(rowError("slug", slug, "a slug uses lowercase letters, digits and hyphens only"));
  const plan = { sheet, rowNumber: row.__row, raw: row, action: "invalid", errors, changes: {}, resolved: {} };
  if (errors.length > 0) return plan;
  const key = `category:${slug}`;
  if (ctx.seen.collectionSlug.has(key)) { plan.errors.push(rowError("slug", slug, `slug "${slug}" appears twice in this file`)); return plan; }
  ctx.seen.collectionSlug.add(key);
  const existing = ctx.catalog.collectionsBySlugKind.get(key);
  const parentId = parseTextCell(mapped.parent_id ?? null, { field: "parent_id" });
  if (existing) {
    diffField(plan.changes, "title", existing.title, name);
    plan.action = Object.keys(plan.changes).length > 0 ? "update" : "unchanged";
    plan.resolved.collectionId = existing.id;
  } else {
    plan.action = "create";
    plan.resolved = { slug, name, parentId };
  }
  return plan;
}

async function validateCollections(ctx, sheet, row, mapped) {
  const errors = [];
  let title = null; let slug = null; let kind = "collection";
  try { title = parseTextCell(mapped.title, { field: "title", required: true, maxLength: 100 }); } catch (e) { errors.push(rowError("title", mapped.title, e.message)); }
  try { slug = parseTextCell(mapped.handle, { field: "handle", maxLength: 100 }) ?? (title ? slugify(title) : null); } catch (e) { errors.push(rowError("handle", mapped.handle, e.message)); }
  try {
    const k = parseTextCell(mapped.kind, { field: "kind" });
    if (k && !["collection", "category"].includes(k)) throw importError("invalid_kind", `kind must be collection or category (got "${k}")`);
    if (k) kind = k;
  } catch (e) { errors.push(rowError("kind", mapped.kind, e.message)); }
  if (slug && !/^[a-z0-9-]+$/.test(slug)) errors.push(rowError("handle", slug, "a slug uses lowercase letters, digits and hyphens only"));
  const plan = { sheet, rowNumber: row.__row, raw: row, action: "invalid", errors, changes: {}, resolved: {} };
  if (errors.length > 0) return plan;
  const key = `${kind}:${slug}`;
  if (ctx.seen.collectionSlug.has(key)) { plan.errors.push(rowError("handle", slug, `slug "${slug}" appears twice in this file`)); return plan; }
  ctx.seen.collectionSlug.add(key);
  const collectionId = parseTextCell(mapped.collection_id ?? null, { field: "collection_id" });
  const existing = collectionId ? ctx.catalog.collectionsById.get(collectionId) : ctx.catalog.collectionsBySlugKind.get(key);
  if (collectionId && !existing) { plan.errors.push(rowError("collection_id", collectionId, "no collection with this id in this store")); return plan; }
  if (existing) {
    diffField(plan.changes, "title", existing.title, title);
    const status = parseTextCell(mapped.status, { field: "status" });
    if (status && !["draft", "active", "archived"].includes(status)) plan.errors.push(rowError("status", status, "status must be draft, active or archived"));
    else diffField(plan.changes, "status", existing.status, status ?? existing.status);
    plan.action = plan.errors.length > 0 ? "invalid" : (Object.keys(plan.changes).length > 0 ? "update" : "unchanged");
    plan.resolved.collectionId = existing.id;
  } else {
    plan.action = "create";
    plan.resolved = { slug, title, kind, status: parseTextCell(mapped.status, { field: "status" }) ?? "draft" };
  }
  return plan;
}

async function validateProducts(ctx, sheet, row, mapped) {
  const errors = [];
  let handle = null; let title = null; let status = "draft";
  try { handle = parseTextCell(mapped.handle, { field: "handle", required: true, maxLength: 100 }); } catch (e) { errors.push(rowError("handle", mapped.handle, e.message)); }
  try { title = parseTextCell(mapped.title, { field: "title", required: true, maxLength: 200 }); } catch (e) { errors.push(rowError("title", mapped.title, e.message)); }
  try {
    const s = parseTextCell(mapped.status, { field: "status" });
    if (s && !["draft", "active", "archived"].includes(s)) throw importError("invalid_status", `status must be draft, active or archived (got "${s}")`);
    if (s) status = s;
  } catch (e) { errors.push(rowError("status", mapped.status, e.message)); }
  if (handle && !/^[a-z0-9-]+$/.test(handle)) errors.push(rowError("handle", handle, "a handle uses lowercase letters, digits and hyphens only"));
  const plan = { sheet, rowNumber: row.__row, raw: row, action: "invalid", errors, changes: {}, resolved: {} };
  if (errors.length > 0) return plan;
  if (ctx.seen.productHandle.has(handle)) { plan.action = "duplicate"; plan.errors.push(rowError("handle", handle, `handle "${handle}" appears twice in this file`)); return plan; }
  ctx.seen.productHandle.add(handle);
  let brandId = null; let brandName = null;
  try { const resolved = resolveBrand(ctx, parseTextCell(mapped.brand ?? null, { field: "brand", maxLength: 100 }), ctx.manifest); brandId = resolved.brandId; brandName = resolved.brandName ?? null; } catch (e) { errors.push(rowError("brand", mapped.brand, e.message)); }
  if (errors.length > 0) return plan;
  const productId = parseTextCell(mapped.product_id ?? null, { field: "product_id" });
  const existing = productId ? ctx.catalog.productsById.get(productId) : ctx.catalog.productsByHandle.get(handle);
  if (productId && !existing) { plan.errors.push(rowError("product_id", productId, "no product with this id in this store")); return plan; }
  if (existing && existing.slug !== handle) { plan.errors.push(rowError("handle", handle, `product_id belongs to "${existing.slug}" — the handle does not match`)); return plan; }
  const description = parseTextCell(mapped.description_html_or_richtext ?? null, { field: "description_html_or_richtext", maxLength: 10000 });
  // HS code + country of origin (Wave 0062): persisted on the
  // product from the next import on. A blank cell leaves the stored
  // value alone unless blankMeansClear is set; an invalid country
  // code is a row error, never a stored guess.
  let hsCode = null;
  let countryOfOrigin = null;
  try { hsCode = parseTextCell(mapped.hs_code ?? null, { field: "hs_code", maxLength: 20 }); } catch (e) { errors.push(rowError("hs_code", mapped.hs_code, e.message)); }
  try {
    const rawCountry = parseTextCell(mapped.country_of_origin ?? null, { field: "country_of_origin", maxLength: 2 });
    if (rawCountry !== null) {
      countryOfOrigin = rawCountry.toUpperCase();
      if (!/^[A-Z]{2}$/.test(countryOfOrigin)) throw importError("invalid_country", `country_of_origin must be a 2-letter code (got "${rawCountry}")`);
    }
  } catch (e) { errors.push(rowError("country_of_origin", mapped.country_of_origin, e.message)); }
  if (errors.length > 0) return plan;
  if (existing) {
    diffField(plan.changes, "name", existing.name, title);
    if (description !== null || ctx.blankMeansClear) diffField(plan.changes, "description", existing.description, description);
    diffField(plan.changes, "status", existing.status, status);
    diffField(plan.changes, "brand_id", existing.brand_id, brandId ?? existing.brand_id);
    if (hsCode !== null || ctx.blankMeansClear) diffField(plan.changes, "hs_code", existing.hs_code, hsCode);
    if (countryOfOrigin !== null || ctx.blankMeansClear) diffField(plan.changes, "country_of_origin", existing.country_of_origin, countryOfOrigin);
    if (brandName) plan.changes.brand_name = { from: null, to: brandName };
    plan.action = Object.keys(plan.changes).length > 0 ? "update" : "unchanged";
    if (status === "archived" && existing.status !== "archived") ctx.manifest.risky.archived++;
    plan.resolved.productId = existing.id;
  } else {
    plan.action = "create";
    plan.resolved = { handle, title, description, status, brandId, brandName, hsCode, countryOfOrigin };
    ctx.plannedProducts.set(handle, { id: null });
  }
  return plan;
}

async function validateVariants(ctx, sheet, row, mapped) {
  const errors = [];
  let sku = null;
  try { sku = parseTextCell(mapped.sku, { field: "sku", required: true, maxLength: 100 }); } catch (e) { errors.push(rowError("sku", mapped.sku, e.message)); }
  const plan = { sheet, rowNumber: row.__row, raw: row, action: "invalid", errors, changes: {}, resolved: {} };
  if (errors.length > 0) return plan;
  const product = resolveProduct(ctx, mapped);
  if (product.error) { plan.errors.push(product.error); return plan; }
  const key = `${product.product?.id ?? product.plannedHandle}:${sku}`;
  if (ctx.seen.variantSku.has(key)) { plan.action = "duplicate"; plan.errors.push(rowError("sku", sku, `sku "${sku}" appears twice for this product in this file`)); return plan; }
  ctx.seen.variantSku.add(key);
  let weight = null; let status = "draft";
  try { weight = parseIntCell(mapped.weight_grams, { field: "weight_grams", min: 0 }); } catch (e) { errors.push(rowError("weight_grams", mapped.weight_grams, e.message)); }
  try {
    const s = parseTextCell(mapped.status, { field: "status" });
    if (s && !["draft", "active", "archived"].includes(s)) throw importError("invalid_status", `status must be draft, active or archived (got "${s}")`);
    if (s) status = s;
  } catch (e) { errors.push(rowError("status", mapped.status, e.message)); }
  if (errors.length > 0) return plan;
  const variantId = parseTextCell(mapped.variant_id ?? null, { field: "variant_id" });
  const existing = variantId ? ctx.catalog.variantsById.get(variantId) : (product.product ? ctx.catalog.variantsBySku.get(`${product.product.id}:${sku}`) : null);
  if (variantId && !existing) { plan.errors.push(rowError("variant_id", variantId, "no variant with this id in this store")); return plan; }
  if (existing) {
    diffField(plan.changes, "weight_grams", existing.weight_grams, weight ?? existing.weight_grams);
    diffField(plan.changes, "status", existing.status, status);
    plan.action = Object.keys(plan.changes).length > 0 ? "update" : "unchanged";
    plan.resolved.variantId = existing.id;
  } else {
    // A new variant needs its price on the Prices sheet (or a
    // price_minor is required by the table) — the commit refuses a
    // create without one, and the dry-run says so here.
    plan.action = "create";
    plan.resolved = { productId: product.product?.id ?? null, plannedHandle: product.plannedHandle ?? null, sku, weight, status };
  }
  return plan;
}

async function validatePrices(ctx, sheet, row, mapped) {
  const errors = [];
  const plan = { sheet, rowNumber: row.__row, raw: row, action: "invalid", errors, changes: {}, resolved: {} };
  const variant = resolveVariant(ctx, mapped);
  if (variant.error) { plan.errors.push(variant.error); return plan; }
  const marketId = parseTextCell(mapped.market_id ?? null, { field: "market_id" });
  if (marketId) { plan.errors.push(rowError("market_id", marketId, "markets are not yet modelled — leave market_id blank to price this variant for its store")); return plan; }
  let currency = null; let selling = null; let compareAt = null; let minimum = null;
  try { currency = parseTextCell(mapped.currency, { field: "currency", required: true }); if (currency && !KNOWN_CURRENCIES.has(currency.toUpperCase())) throw importError("invalid_currency", `unknown currency "${currency}"`); if (currency) currency = currency.toUpperCase(); } catch (e) { errors.push(rowError("currency", mapped.currency, e.message)); }
  try { selling = parseMoneyDecimal(mapped.selling_price, currency ?? "USD"); } catch (e) { errors.push(rowError("selling_price", mapped.selling_price, e.message)); }
  try { compareAt = parseMoneyDecimal(mapped.compare_at_price, currency ?? "USD"); } catch (e) { errors.push(rowError("compare_at_price", mapped.compare_at_price, e.message)); }
  try { minimum = parseMoneyDecimal(mapped.minimum_allowed_price, currency ?? "USD"); } catch (e) { errors.push(rowError("minimum_allowed_price", mapped.minimum_allowed_price, e.message)); }
  if (selling !== null && compareAt !== null && compareAt < selling) errors.push(rowError("compare_at_price", mapped.compare_at_price, "compare-at must be >= the selling price — a compare-at below the price would be a deceptive discount"));
  if (selling !== null && minimum !== null && selling < minimum) errors.push(rowError("selling_price", mapped.selling_price, `selling price ${selling} is below the minimum allowed price ${minimum}`));
  if (mapped.cost_amount !== null && mapped.cost_amount !== undefined && mapped.cost_amount !== "") {
    ctx.manifest.warnings.push("Prices.cost_amount is informational only — it never overwrites the supplier cost (use the SupplierOffers sheet)");
  }
  if (errors.length > 0) return plan;
  const existing = variant.variant;
  if (existing) {
    if (currency && currency !== existing.currency) { plan.errors.push(rowError("currency", currency, `this variant is priced in ${existing.currency} — a different currency needs a price list, which is not yet modelled`)); return plan; }
    if (selling !== null) diffField(plan.changes, "price_minor", existing.price_minor, selling);
    if (compareAt !== null || ctx.blankMeansClear) diffField(plan.changes, "compare_at_minor", existing.compare_at_minor, compareAt);
    if (minimum !== null || ctx.blankMeansClear) diffField(plan.changes, "min_price_minor", existing.min_price_minor, minimum);
    if (selling !== null && existing.price_minor > 0 && Math.abs(selling - existing.price_minor) / existing.price_minor > 0.5) ctx.manifest.risky.priceChangesOver50Pct++;
    plan.action = Object.keys(plan.changes).length > 0 ? "update" : "unchanged";
    plan.resolved.variantId = existing.id;
  } else {
    if (selling === null) { plan.errors.push(rowError("selling_price", null, "a new variant needs a selling price — add it here or on the Prices sheet")); return plan; }
    plan.action = "create";
    plan.resolved = { plannedHandle: variant.plannedHandle ?? null, sku: variant.sku, currency, selling, compareAt, minimum };
  }
  return plan;
}

async function validateInventory(ctx, sheet, row, mapped) {
  const errors = [];
  const plan = { sheet, rowNumber: row.__row, raw: row, action: "invalid", errors, changes: {}, resolved: {} };
  const variant = resolveVariant(ctx, mapped);
  if (variant.error) { plan.errors.push(variant.error); return plan; }
  if (!variant.variant && !variant.plannedHandle) { plan.errors.push(rowError("sku", mapped.sku, "this variant does not exist yet — inventory applies to an existing variant")); return plan; }
  let available = null; let reserved = null; let leadTime = null; let policy = "deny_oversell";
  try { available = parseIntCell(mapped.available_quantity, { field: "available_quantity", min: 0, required: true }); } catch (e) { errors.push(rowError("available_quantity", mapped.available_quantity, e.message)); }
  try { reserved = parseIntCell(mapped.reserved_quantity, { field: "reserved_quantity", min: 0 }) ?? 0; } catch (e) { errors.push(rowError("reserved_quantity", mapped.reserved_quantity, e.message)); }
  try { leadTime = parseIntCell(mapped.lead_time_days, { field: "lead_time_days", min: 0 }); } catch (e) { errors.push(rowError("lead_time_days", mapped.lead_time_days, e.message)); }
  try {
    const p = parseTextCell(mapped.inventory_policy, { field: "inventory_policy" });
    if (p && !["deny_oversell", "allow_oversell", "track_only"].includes(p)) throw importError("invalid_policy", `inventory_policy must be deny_oversell, allow_oversell or track_only (got "${p}")`);
    if (p) policy = p;
  } catch (e) { errors.push(rowError("inventory_policy", mapped.inventory_policy, e.message)); }
  if (available !== null && reserved !== null && reserved > available) errors.push(rowError("reserved_quantity", reserved, `reserved (${reserved}) cannot exceed available (${available})`));
  let supplierId = null;
  const supplierName = parseTextCell(mapped.supplier_name ?? null, { field: "supplier_name", maxLength: 100 });
  const supplierIdRaw = parseTextCell(mapped.supplier_id ?? null, { field: "supplier_id" });
  if (supplierIdRaw) {
    const found = ctx.catalog.suppliersById.get(supplierIdRaw);
    if (!found) errors.push(rowError("supplier_id", supplierIdRaw, "no supplier with this id in this org"));
    else supplierId = found.id;
  } else if (supplierName) {
    const found = ctx.catalog.suppliersByName.get(supplierName.toLowerCase());
    if (!found) errors.push(rowError("supplier_name", supplierName, "no supplier with this name in this org — suppliers are never created by an import"));
    else supplierId = found.id;
  }
  if (errors.length > 0) return plan;
  const locationId = parseTextCell(mapped.location_id ?? null, { field: "location_id" }) ?? "default";
  plan.resolved = { variantId: variant.variant?.id ?? null, plannedHandle: variant.plannedHandle ?? null, sku: variant.sku ?? null, locationId, supplierId, available, reserved, leadTime, policy };
  const existing = variant.variant ? ctx.catalog.inventoryByVariantLocation.get(`${variant.variant.id}:${locationId}`) : null;
  if (existing) {
    diffField(plan.changes, "available_quantity", existing.available_quantity, available);
    diffField(plan.changes, "reserved_quantity", existing.reserved_quantity, reserved);
    diffField(plan.changes, "lead_time_days", existing.lead_time_days, leadTime ?? existing.lead_time_days);
    diffField(plan.changes, "inventory_policy", existing.inventory_policy, policy);
    diffField(plan.changes, "supplier_id", existing.supplier_id, supplierId ?? existing.supplier_id);
    plan.action = Object.keys(plan.changes).length > 0 ? "update" : "unchanged";
  } else {
    plan.action = "create";
  }
  return plan;
}

async function validateSeo(ctx, sheet, row, mapped) {
  const errors = [];
  const plan = { sheet, rowNumber: row.__row, raw: row, action: "invalid", errors, changes: {}, resolved: {} };
  const product = resolveProduct(ctx, mapped);
  if (product.error) { plan.errors.push(product.error); return plan; }
  let locale = null; let indexPolicy = "index";
  try { locale = parseTextCell(mapped.locale, { field: "locale", required: true }); if (locale && !isValidLocale(locale)) throw importError("invalid_locale", `unknown locale "${locale}"`); } catch (e) { errors.push(rowError("locale", mapped.locale, e.message)); }
  try {
    const p = parseTextCell(mapped.index_policy, { field: "index_policy" });
    if (p && !["index", "noindex"].includes(p)) throw importError("invalid_index_policy", `index_policy must be index or noindex (got "${p}")`);
    if (p) indexPolicy = p;
  } catch (e) { errors.push(rowError("index_policy", mapped.index_policy, e.message)); }
  let metaTitle = null; let metaDescription = null;
  try { metaTitle = parseTextCell(mapped.meta_title, { field: "meta_title", maxLength: 200 }); } catch (e) { errors.push(rowError("meta_title", mapped.meta_title, e.message)); }
  try { metaDescription = parseTextCell(mapped.meta_description, { field: "meta_description", maxLength: 300 }); } catch (e) { errors.push(rowError("meta_description", mapped.meta_description, e.message)); }
  if (errors.length > 0) return plan;
  const canonicalPath = parseTextCell(mapped.canonical_path ?? null, { field: "canonical_path", maxLength: 500 });
  const slug = parseTextCell(mapped.slug ?? null, { field: "slug", maxLength: 100 });
  plan.resolved = { productId: product.product?.id ?? null, plannedHandle: product.plannedHandle ?? null, locale, metaTitle, metaDescription, canonicalPath, slug, indexPolicy };
  const existing = product.product ? ctx.catalog.seoByProductLocale.get(`${product.product.id}:${locale}`) : null;
  if (existing) {
    if (metaTitle !== null || ctx.blankMeansClear) diffField(plan.changes, "meta_title", existing.meta_title, metaTitle);
    if (metaDescription !== null || ctx.blankMeansClear) diffField(plan.changes, "meta_description", existing.meta_description, metaDescription);
    if (canonicalPath !== null || ctx.blankMeansClear) diffField(plan.changes, "canonical_path", existing.canonical_path, canonicalPath);
    if (slug !== null || ctx.blankMeansClear) diffField(plan.changes, "slug", existing.slug, slug);
    diffField(plan.changes, "index_policy", existing.index_policy, indexPolicy);
    plan.action = Object.keys(plan.changes).length > 0 ? "update" : "unchanged";
  } else {
    plan.action = "create";
  }
  return plan;
}

async function validateImages(ctx, sheet, row, mapped) {
  const errors = [];
  const plan = { sheet, rowNumber: row.__row, raw: row, action: "invalid", errors, changes: {}, resolved: {} };
  const product = resolveProduct(ctx, mapped);
  if (product.error) { plan.errors.push(product.error); return plan; }
  let url = null; let mediaType = "image"; let position = 0; let isPrimary = false;
  try { url = parseTextCell(mapped.source_url, { field: "source_url", required: true, maxLength: 2000 }); if (url) validateImageUrl(url); } catch (e) { errors.push(rowError("source_url", mapped.source_url, e.message)); }
  try {
    const t = parseTextCell(mapped.media_type, { field: "media_type" });
    if (t && !["image", "video", "model"].includes(t)) throw importError("invalid_media_type", `media_type must be image, video or model (got "${t}")`);
    if (t) mediaType = t;
  } catch (e) { errors.push(rowError("media_type", mapped.media_type, e.message)); }
  try { position = parseIntCell(mapped.position, { field: "position", min: 0 }) ?? 0; } catch (e) { errors.push(rowError("position", mapped.position, e.message)); }
  try { isPrimary = parseBoolCell(mapped.is_primary, { field: "is_primary" }) ?? false; } catch (e) { errors.push(rowError("is_primary", mapped.is_primary, e.message)); }
  let variantId = null; let variantPlannedHandle = null; let variantSku = null;
  if (mapped.variant_id || mapped.sku) {
    const variant = resolveVariant(ctx, mapped);
    if (variant.error) errors.push(variant.error);
    else if (variant.variant) variantId = variant.variant.id;
    else { variantPlannedHandle = variant.plannedHandle ?? null; variantSku = variant.sku ?? null; }
  }
  if (errors.length > 0) return plan;
  const assetId = parseTextCell(mapped.asset_id ?? null, { field: "asset_id", maxLength: 100 });
  const altText = parseTextCell(mapped.alt_text ?? null, { field: "alt_text", maxLength: 200 });
  plan.resolved = { productId: product.product?.id ?? null, plannedHandle: product.plannedHandle ?? null, variantId, variantPlannedHandle, variantSku, url, assetId, position, altText, mediaType, isPrimary };
  const existing = product.product ? ctx.catalog.mediaByProductUrl.get(`${product.product.id}:${url}`) : null;
  if (existing) {
    diffField(plan.changes, "variant_id", existing.variant_id, variantId ?? existing.variant_id);
    diffField(plan.changes, "position", existing.position, position);
    if (altText !== null || ctx.blankMeansClear) diffField(plan.changes, "alt_text", existing.alt_text, altText);
    diffField(plan.changes, "media_type", existing.media_type, mediaType);
    diffField(plan.changes, "is_primary", existing.is_primary, isPrimary);
    plan.action = Object.keys(plan.changes).length > 0 ? "update" : "unchanged";
  } else {
    plan.action = "create";
  }
  return plan;
}

async function validateSupplierOffers(ctx, sheet, row, mapped) {
  const errors = [];
  const plan = { sheet, rowNumber: row.__row, raw: row, action: "invalid", errors, changes: {}, resolved: {} };
  const variant = resolveVariant(ctx, mapped);
  if (variant.error) { plan.errors.push(variant.error); return plan; }
  if (!variant.variant && !variant.plannedHandle) { plan.errors.push(rowError("sku", mapped.sku, "supplier offers apply to an existing variant — create it first")); return plan; }
  let supplierId = null;
  const supplierIdRaw = parseTextCell(mapped.supplier_id ?? null, { field: "supplier_id" });
  const supplierName = parseTextCell(mapped.supplier_name ?? null, { field: "supplier_name", maxLength: 100 });
  if (supplierIdRaw) {
    const found = ctx.catalog.suppliersById.get(supplierIdRaw);
    if (!found) errors.push(rowError("supplier_id", supplierIdRaw, "no supplier with this id in this org"));
    else supplierId = found.id;
  } else if (supplierName) {
    const found = ctx.catalog.suppliersByName.get(supplierName.toLowerCase());
    if (!found) errors.push(rowError("supplier_name", supplierName, "no supplier with this name in this org — suppliers are never created by an import"));
    else supplierId = found.id;
  } else errors.push(rowError("supplier_id", null, "a supplier offer needs supplier_id or supplier_name"));
  let costMinor = null; let currency = null; let moq = 1; let isPrimary = false; let leadTime = null;
  try { costMinor = parseIntCell(mapped.cost_minor, { field: "cost_minor", min: 0, required: true }); } catch (e) { errors.push(rowError("cost_minor", mapped.cost_minor, e.message)); }
  try { currency = parseTextCell(mapped.currency, { field: "currency", required: true }); if (currency && !KNOWN_CURRENCIES.has(currency.toUpperCase())) throw importError("invalid_currency", `unknown currency "${currency}"`); if (currency) currency = currency.toUpperCase(); } catch (e) { errors.push(rowError("currency", mapped.currency, e.message)); }
  try { moq = parseIntCell(mapped.moq, { field: "moq", min: 1 }) ?? 1; } catch (e) { errors.push(rowError("moq", mapped.moq, e.message)); }
  try { isPrimary = parseBoolCell(mapped.is_primary, { field: "is_primary" }) ?? false; } catch (e) { errors.push(rowError("is_primary", mapped.is_primary, e.message)); }
  try { leadTime = parseIntCell(mapped.lead_time_days, { field: "lead_time_days", min: 0 }); } catch (e) { errors.push(rowError("lead_time_days", mapped.lead_time_days, e.message)); }
  if (errors.length > 0) return plan;
  const supplierSku = parseTextCell(mapped.supplier_sku ?? null, { field: "supplier_sku", maxLength: 100 });
  let supplierProductId = parseTextCell(mapped.supplier_product_id ?? null, { field: "supplier_product_id" });
  if (supplierProductId) {
    const { rows: [sp] } = await ctx.client.query("SELECT id FROM supplier_products WHERE id = $1 AND supplier_id = $2", [supplierProductId, supplierId]);
    if (!sp) { plan.errors.push(rowError("supplier_product_id", supplierProductId, "no supplier product with this id for this supplier")); return plan; }
  } else if (supplierSku) {
    const found = ctx.catalog.supplierProductsBySku.get(`${supplierId}:${supplierSku}`);
    if (found) supplierProductId = found.id;
    // Otherwise the commit creates the supplier product (title =
    // the variant's product name) and records it in the manifest.
  } else {
    plan.errors.push(rowError("supplier_sku", null, "a supplier offer needs supplier_sku or supplier_product_id"));
    return plan;
  }
  const key = `${variant.variant?.id ?? variant.plannedHandle + ":" + variant.sku}:${supplierProductId ?? supplierSku}`;
  if (ctx.seen.offerKey.has(key)) { plan.action = "duplicate"; plan.errors.push(rowError("supplier_id", supplierId, "this supplier offer appears twice in this file")); return plan; }
  ctx.seen.offerKey.add(key);
  plan.resolved = { variantId: variant.variant?.id ?? null, plannedHandle: variant.plannedHandle ?? null, sku: variant.sku ?? null, supplierId, supplierSku, supplierProductId, costMinor, currency, isPrimary, moq, leadTime };
  const existing = (variant.variant && supplierProductId) ? ctx.catalog.offersByVariantSupplierProduct.get(`${variant.variant.id}:${supplierProductId}`) : null;
  if (existing) {
    diffField(plan.changes, "cost_minor", existing.cost_minor, costMinor);
    diffField(plan.changes, "currency", existing.currency, currency);
    diffField(plan.changes, "moq", existing.moq, moq);
    diffField(plan.changes, "lead_time_days", existing.lead_time_days, leadTime ?? existing.lead_time_days);
    diffField(plan.changes, "is_primary", existing.is_primary, isPrimary);
    plan.action = Object.keys(plan.changes).length > 0 ? "update" : "unchanged";
  } else {
    plan.action = "create";
    if (!supplierProductId) ctx.manifest.created.supplierProducts.push(supplierSku);
  }
  return plan;
}

async function validateTranslations(ctx, sheet, row, mapped) {
  const errors = [];
  const plan = { sheet, rowNumber: row.__row, raw: row, action: "invalid", errors, changes: {}, resolved: {} };
  const product = resolveProduct(ctx, mapped);
  if (product.error) { plan.errors.push(product.error); return plan; }
  let locale = null; let field = null; let value = null; let status = "draft";
  try { locale = parseTextCell(mapped.locale, { field: "locale", required: true }); if (locale && !isValidLocale(locale)) throw importError("invalid_locale", `unknown locale "${locale}"`); } catch (e) { errors.push(rowError("locale", mapped.locale, e.message)); }
  try {
    field = parseTextCell(mapped.field, { field: "field", required: true });
    if (field && !["name", "description"].includes(field)) throw importError("invalid_field", `field must be name or description (got "${field}")`);
  } catch (e) { errors.push(rowError("field", mapped.field, e.message)); }
  try { value = parseTextCell(mapped.value, { field: "value", required: true, maxLength: 10000 }); } catch (e) { errors.push(rowError("value", mapped.value, e.message)); }
  try {
    const s = parseTextCell(mapped.status, { field: "status" });
    if (s && !["draft", "published"].includes(s)) throw importError("invalid_status", `status must be draft or published (got "${s}")`);
    if (s) status = s;
  } catch (e) { errors.push(rowError("status", mapped.status, e.message)); }
  if (errors.length > 0) return plan;
  plan.resolved = { productId: product.product?.id ?? null, plannedHandle: product.plannedHandle ?? null, locale, field, value, status };
  const existing = product.product ? ctx.catalog.translationsByKey.get(`${product.product.id}:${field}:${locale}`) : null;
  if (existing) {
    diffField(plan.changes, "translated_text", existing.translated_text, value);
    diffField(plan.changes, "status", existing.status, status);
    plan.action = Object.keys(plan.changes).length > 0 ? "update" : "unchanged";
  } else {
    plan.action = "create";
  }
  return plan;
}

// ---- dry-run job ----

export async function validateImportJob(client, orgId, jobId) {
  const job = await getImportJob(client, orgId, jobId);
  if (!["uploaded", "failed", "done"].includes(job.status)) {
    throw importError("invalid_job_state", `only an uploaded, failed or done job can be validated (this one is ${job.status})`);
  }
  await walkMachine(client, "import_jobs", "import_jobs", jobId, "validating");
  const { rows: [{ file_bytes }] } = await client.query("SELECT file_bytes FROM import_jobs WHERE id = $1", [jobId]);
  let parsed;
  try {
    parsed = parseSpreadsheet(file_bytes, { filename: job.filename });
  } catch (err) {
    const manifest = { error: { code: err.code ?? "parse_error", message: err.message }, generatedAt: new Date().toISOString() };
    await client.query("UPDATE import_jobs SET manifest = $2::jsonb WHERE id = $1", [jobId, JSON.stringify(manifest)]);
    await walkMachine(client, "import_jobs", "import_jobs", jobId, "failed");
    return { job: await getImportJob(client, orgId, jobId), plans: [], manifest };
  }
  const { plans, manifest } = await validateParsed(client, orgId, job, parsed);
  await client.query("DELETE FROM import_job_rows WHERE job_id = $1", [jobId]);
  for (const plan of plans) {
    if (plan.action === "unchanged") continue;
    await client.query(
      "INSERT INTO import_job_rows (job_id, sheet, row_number, raw, action, status, error) VALUES ($1, $2, $3, $4::jsonb, $5, 'pending', $6::jsonb)",
      [jobId, plan.sheet, plan.rowNumber, JSON.stringify(plan.raw), plan.action, plan.errors.length > 0 ? JSON.stringify(plan.errors) : null],
    );
  }
  await client.query("UPDATE import_jobs SET manifest = $2::jsonb WHERE id = $1", [jobId, JSON.stringify(manifest)]);
  await walkMachine(client, "import_jobs", "import_jobs", jobId, "awaiting_approval");
  return { job: await getImportJob(client, orgId, jobId), plans, manifest };
}

// ---- commit ----

async function resolveBrandForCommit(client, orgId, name) {
  const { rows: [existing] } = await client.query("SELECT id FROM brands WHERE org_id = $1 AND lower(name) = lower($2)", [orgId, name]);
  if (existing) return existing.id;
  // brands.slug is NOT NULL and unique per org — derive it from
  // the name, and fall back to a select if the slug collided.
  const slug = slugify(name) || "brand";
  const { rows: [created] } = await client.query(
    "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (org_id, slug) DO NOTHING RETURNING id",
    [orgId, slug, name],
  );
  if (created) return created.id;
  const { rows: [found] } = await client.query("SELECT id FROM brands WHERE org_id = $1 AND slug = $2", [orgId, slug]);
  return found?.id ?? null;
}

async function applyChanges(client, table, id, changes, snapshot) {
  const entries = Object.entries(changes);
  if (entries.length === 0) return;
  const { rows: [before] } = await client.query(`SELECT ${entries.map(([k]) => k).join(", ")} FROM ${table} WHERE id = $1`, [id]);
  const sets = entries.map(([k], i) => `${k} = $${i + 2}`).join(", ");
  await client.query(`UPDATE ${table} SET ${sets}, updated_at = now() WHERE id = $1`, [id, ...entries.map(([, v]) => v.to)]);
  snapshot.updated.push({ table, id, before: Object.fromEntries(entries.map(([k]) => [k, before?.[k] ?? null])), after: Object.fromEntries(entries.map(([k, v]) => [k, v.to])) });
}

// At commit time a "planned" product/variant (created by an
// earlier sheet in this same import) exists in the database — the
// Products/Variants batches run first (SHEET_ORDER).
async function resolveProductIdAtCommit(client, job, plannedHandle) {
  if (!plannedHandle) return null;
  const { rows: [p] } = await client.query("SELECT id FROM products WHERE store_id = $1 AND slug = $2", [job.store_id, plannedHandle]);
  return p?.id ?? null;
}

async function resolveVariantIdAtCommit(client, job, plannedHandle, sku) {
  if (!plannedHandle || !sku) return null;
  const { rows: [v] } = await client.query(
    "SELECT v.id FROM product_variants v JOIN products p ON p.id = v.product_id WHERE p.store_id = $1 AND p.slug = $2 AND v.sku = $3",
    [job.store_id, plannedHandle, sku],
  );
  return v?.id ?? null;
}

async function applyPlan(client, orgId, job, plan, ctx) {
  const { snapshot, appliedProducts, appliedVariants, priceByKey } = ctx;
  switch (plan.sheet) {
    case "Categories":
    case "Collections": {
      if (plan.action === "create") {
        const r = plan.resolved;
        const { rows: [row] } = await client.query(
          "INSERT INTO collections (org_id, store_id, kind, slug, title, description, status) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
          [orgId, job.store_id, plan.sheet === "Categories" ? "category" : r.kind, r.slug, r.title, null, r.status ?? "draft"],
        );
        snapshot.created.push({ table: "collections", id: row.id });
      } else if (plan.action === "update") {
        await applyChanges(client, "collections", plan.resolved.collectionId, plan.changes, snapshot);
      }
      return;
    }
    case "Products": {
      if (plan.action === "create") {
        let brandId = plan.resolved.brandId;
        if (plan.resolved.brandName && !brandId) brandId = await resolveBrandForCommit(client, orgId, plan.resolved.brandName);
        const { rows: [row] } = await client.query(
          "INSERT INTO products (store_id, brand_id, slug, name, description, status, hs_code, country_of_origin) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id",
          [job.store_id, brandId, plan.resolved.handle, plan.resolved.title, plan.resolved.description, plan.resolved.status, plan.resolved.hsCode ?? null, plan.resolved.countryOfOrigin ?? null],
        );
        appliedProducts.set(plan.resolved.handle, row.id);
        snapshot.created.push({ table: "products", id: row.id });
      } else if (plan.action === "update") {
        const changes = { ...plan.changes };
        if (changes.brand_name) {
          changes.brand_id = { from: changes.brand_id?.from ?? null, to: await resolveBrandForCommit(client, orgId, changes.brand_name.to) };
          delete changes.brand_name;
        }
        await applyChanges(client, "products", plan.resolved.productId, changes, snapshot);
      }
      return;
    }
    case "Variants": {
      if (plan.action === "create") {
        let productId = plan.resolved.productId;
        if (!productId && plan.resolved.plannedHandle) productId = appliedProducts.get(plan.resolved.plannedHandle);
        if (!productId) {
          const { rows: [p] } = await client.query("SELECT id FROM products WHERE store_id = $1 AND slug = $2", [job.store_id, plan.resolved.plannedHandle]);
          productId = p?.id;
        }
        if (!productId) throw importError("missing_product", `product "${plan.resolved.plannedHandle}" was not created — the Products rows run first, so this is an import bug`);
        const price = priceByKey.get(planKey(plan));
        if (!price || price.resolved?.selling === null || price.resolved?.selling === undefined) {
          throw importError("missing_price", `variant "${plan.resolved.sku}" has no selling price on the Prices sheet`);
        }
        const { rows: [row] } = await client.query(
          "INSERT INTO product_variants (product_id, sku, price_minor, currency, compare_at_minor, min_price_minor, weight_grams, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id",
          [productId, plan.resolved.sku, price.resolved.selling, price.resolved.currency, price.resolved.compareAt ?? null, price.resolved.minimum ?? null, plan.resolved.weight ?? null, plan.resolved.status],
        );
        appliedVariants.set(planKey(plan), row.id);
        snapshot.created.push({ table: "product_variants", id: row.id });
      } else if (plan.action === "update") {
        await applyChanges(client, "product_variants", plan.resolved.variantId, plan.changes, snapshot);
      }
      return;
    }
    case "Prices": {
      if (plan.action === "update") {
        await applyChanges(client, "product_variants", plan.resolved.variantId, plan.changes, snapshot);
      } else if (plan.action === "create") {
        // The price was applied when the variant was created. If the
        // variant never landed, this row has nothing to price.
        if (!appliedVariants.get(planKey(plan))) throw importError("missing_variant", `variant "${plan.resolved.sku}" was not created — its price has nowhere to go`);
      }
      return;
    }
    case "Inventory": {
      const r = plan.resolved;
      const variantId = r.variantId ?? await resolveVariantIdAtCommit(client, job, r.plannedHandle, r.sku);
      if (!variantId) throw importError("missing_variant", `variant "${r.sku}" was not created — its inventory has nowhere to go`);
      const { rows: [existing] } = await client.query("SELECT id, available_quantity, reserved_quantity, lead_time_days, inventory_policy, supplier_id FROM inventory_records WHERE variant_id = $1 AND location_id = $2", [variantId, r.locationId]);
      if (existing) {
        await applyChanges(client, "inventory_records", existing.id, {
          available_quantity: { from: existing.available_quantity, to: r.available },
          reserved_quantity: { from: existing.reserved_quantity, to: r.reserved },
          lead_time_days: { from: existing.lead_time_days, to: r.leadTime },
          inventory_policy: { from: existing.inventory_policy, to: r.policy },
          supplier_id: { from: existing.supplier_id, to: r.supplierId },
        }, snapshot);
      } else {
        const { rows: [row] } = await client.query(
          "INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity, lead_time_days, inventory_policy, last_synced_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now()) RETURNING id",
          [orgId, variantId, r.locationId, r.supplierId, r.available, r.reserved, r.leadTime, r.policy],
        );
        snapshot.created.push({ table: "inventory_records", id: row.id });
      }
      return;
    }
    case "SEO": {
      const r = plan.resolved;
      const productId = r.productId ?? await resolveProductIdAtCommit(client, job, r.plannedHandle);
      if (!productId) throw importError("missing_product", `product "${r.plannedHandle}" was not created — its SEO has nowhere to go`);
      const { rows: [existing] } = await client.query("SELECT id, meta_title, meta_description, canonical_path, slug, index_policy FROM seo_overrides WHERE product_id = $1 AND locale = $2", [productId, r.locale]);
      if (existing) {
        await applyChanges(client, "seo_overrides", existing.id, {
          meta_title: { from: existing.meta_title, to: r.metaTitle },
          meta_description: { from: existing.meta_description, to: r.metaDescription },
          canonical_path: { from: existing.canonical_path, to: r.canonicalPath },
          slug: { from: existing.slug, to: r.slug },
          index_policy: { from: existing.index_policy, to: r.indexPolicy },
        }, snapshot);
      } else {
        const { rows: [row] } = await client.query(
          "INSERT INTO seo_overrides (org_id, product_id, locale, meta_title, meta_description, canonical_path, slug, index_policy) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id",
          [orgId, productId, r.locale, r.metaTitle, r.metaDescription, r.canonicalPath, r.slug, r.indexPolicy],
        );
        snapshot.created.push({ table: "seo_overrides", id: row.id });
      }
      return;
    }
    case "Images": {
      const r = plan.resolved;
      const productId = r.productId ?? await resolveProductIdAtCommit(client, job, r.plannedHandle);
      if (!productId) throw importError("missing_product", `product "${r.plannedHandle}" was not created — its image has nowhere to go`);
      const variantId = r.variantId ?? (r.variantPlannedHandle ? await resolveVariantIdAtCommit(client, job, r.variantPlannedHandle, r.variantSku) : null);
      if (r.variantPlannedHandle && !variantId) throw importError("missing_variant", `variant "${r.variantSku}" was not created — its image has nowhere to go`);
      if (r.isPrimary) {
        const { rows: primaries } = await client.query("SELECT id FROM product_media WHERE product_id = $1 AND is_primary = true", [productId]);
        for (const p of primaries) {
          await client.query("UPDATE product_media SET is_primary = false, updated_at = now() WHERE id = $1", [p.id]);
          snapshot.updated.push({ table: "product_media", id: p.id, before: { is_primary: true }, after: { is_primary: false } });
        }
      }
      const { rows: [existing] } = await client.query("SELECT id, variant_id, position, alt_text, media_type, is_primary FROM product_media WHERE product_id = $1 AND source_url = $2", [productId, r.url]);
      if (existing) {
        await applyChanges(client, "product_media", existing.id, {
          variant_id: { from: existing.variant_id, to: variantId },
          position: { from: existing.position, to: r.position },
          alt_text: { from: existing.alt_text, to: r.altText },
          media_type: { from: existing.media_type, to: r.mediaType },
          is_primary: { from: existing.is_primary, to: r.isPrimary },
        }, snapshot);
      } else {
        const { rows: [row] } = await client.query(
          "INSERT INTO product_media (org_id, product_id, variant_id, source_url, asset_id, position, alt_text, media_type, is_primary) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id",
          [orgId, productId, variantId, r.url, r.assetId, r.position, r.altText, r.mediaType, r.isPrimary],
        );
        snapshot.created.push({ table: "product_media", id: row.id });
      }
      return;
    }
    case "SupplierOffers": {
      const r = plan.resolved;
      const variantId = r.variantId ?? await resolveVariantIdAtCommit(client, job, r.plannedHandle, r.sku);
      if (!variantId) throw importError("missing_variant", `variant "${r.sku}" was not created — its supplier offer has nowhere to go`);
      let supplierProductId = r.supplierProductId;
      if (!supplierProductId) {
        if (!r.supplierSku) throw importError("missing_supplier_sku", "a supplier offer needs supplier_sku or supplier_product_id");
        const { rows: [sp] } = await client.query("SELECT id FROM supplier_products WHERE supplier_id = $1 AND supplier_sku = $2", [r.supplierId, r.supplierSku]);
        if (sp) supplierProductId = sp.id;
        else {
          const { rows: [v] } = await client.query("SELECT p.name FROM product_variants pv JOIN products p ON p.id = pv.product_id WHERE pv.id = $1", [variantId]);
          const { rows: [created] } = await client.query(
            "INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id",
            [r.supplierId, r.supplierSku, v?.name ?? r.supplierSku],
          );
          supplierProductId = created.id;
        }
      } else {
        const { rows: [sp] } = await client.query("SELECT id FROM supplier_products WHERE id = $1 AND supplier_id = $2", [supplierProductId, r.supplierId]);
        if (!sp) throw importError("unknown_supplier_product", `supplier_product_id ${supplierProductId} does not belong to this supplier`);
      }
      if (r.isPrimary) {
        const { rows: primaries } = await client.query("SELECT id FROM supplier_offers WHERE variant_id = $1 AND is_primary = true", [variantId]);
        for (const p of primaries) {
          await client.query("UPDATE supplier_offers SET is_primary = false, updated_at = now() WHERE id = $1", [p.id]);
          snapshot.updated.push({ table: "supplier_offers", id: p.id, before: { is_primary: true }, after: { is_primary: false } });
        }
      }
      const { rows: [existing] } = await client.query("SELECT id, cost_minor, currency, moq, lead_time_days, is_primary FROM supplier_offers WHERE variant_id = $1 AND supplier_product_id = $2", [variantId, supplierProductId]);
      if (existing) {
        await applyChanges(client, "supplier_offers", existing.id, {
          cost_minor: { from: existing.cost_minor, to: r.costMinor },
          currency: { from: existing.currency, to: r.currency },
          moq: { from: existing.moq, to: r.moq },
          lead_time_days: { from: existing.lead_time_days, to: r.leadTime },
          is_primary: { from: existing.is_primary, to: r.isPrimary },
        }, snapshot);
      } else {
        const { rows: [row] } = await client.query(
          "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, moq, is_primary) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
          [variantId, supplierProductId, r.costMinor, r.currency, r.leadTime, r.moq, r.isPrimary],
        );
        snapshot.created.push({ table: "supplier_offers", id: row.id });
      }
      return;
    }
    case "Translations": {
      const r = plan.resolved;
      const productId = r.productId ?? await resolveProductIdAtCommit(client, job, r.plannedHandle);
      if (!productId) throw importError("missing_product", `product "${r.plannedHandle}" was not created — its translation has nowhere to go`);
      const { rows: [existing] } = await client.query("SELECT id, translated_text, status FROM translations WHERE subject_type = 'product' AND subject_id = $1 AND field = $2 AND locale = $3", [productId, r.field, r.locale]);
      if (existing) {
        await applyChanges(client, "translations", existing.id, {
          translated_text: { from: existing.translated_text, to: r.value },
          status: { from: existing.status, to: r.status },
        }, snapshot);
      } else {
        const { rows: [p] } = await client.query("SELECT name, description FROM products WHERE id = $1", [productId]);
        const source = r.field === "name" ? p?.name : p?.description;
        const { rows: [row] } = await client.query(
          "INSERT INTO translations (org_id, store_id, subject_type, subject_id, field, locale, source_text, translated_text, status) VALUES ($1, $2, 'product', $3, $4, $5, $6, $7, $8) RETURNING id",
          [orgId, job.store_id, productId, r.field, r.locale, source ?? "", r.value, r.status],
        );
        snapshot.created.push({ table: "translations", id: row.id });
      }
      return;
    }
    default:
      throw importError("unsupported_sheet", `sheet "${plan.sheet}" has no commit path`);
  }
}

const SHEET_ORDER = ["Categories", "Collections", "Products", "Variants", "Prices", "Inventory", "SEO", "Images", "SupplierOffers", "Translations"];

export async function commitImportJob(client, orgId, jobId, { confirmedRisky = false } = {}) {
  const job = await getImportJob(client, orgId, jobId);
  if (job.status !== "awaiting_approval") throw importError("invalid_job_state", `only an awaiting-approval job can be committed (this one is ${job.status})`);
  const manifest = job.manifest ?? {};
  if ((manifest.risky?.priceChangesOver50Pct > 0 || manifest.risky?.archived > 0) && !confirmedRisky) {
    throw importError("risky_import_unconfirmed", `this import has ${manifest.risky.priceChangesOver50Pct} price changes over 50% and ${manifest.risky.archived} archived products — review them and confirm before committing`);
  }
  await walkMachine(client, "import_jobs", "import_jobs", jobId, "approved");
  await walkMachine(client, "import_jobs", "import_jobs", jobId, "committing");
  const { rows: [{ file_bytes }] } = await client.query("SELECT file_bytes FROM import_jobs WHERE id = $1", [jobId]);
  let parsed;
  try {
    parsed = parseSpreadsheet(file_bytes, { filename: job.filename });
  } catch (err) {
    await client.query("UPDATE import_jobs SET manifest = $2::jsonb WHERE id = $1", [jobId, JSON.stringify({ ...manifest, commitError: err.message })]);
    await walkMachine(client, "import_jobs", "import_jobs", jobId, "failed");
    throw importError("parse_error", `the file no longer parses: ${err.message}`);
  }
  const { plans, manifest: fresh } = await validateParsed(client, orgId, job, parsed);
  // Guard: if the data changed since the dry-run (more bad rows now
  // than the owner reviewed), refuse — re-validate instead.
  const badCount = (m, sheet) => (m.sheets?.[sheet]?.invalid ?? 0) + (m.sheets?.[sheet]?.duplicate ?? 0) + (m.sheets?.[sheet]?.conflict ?? 0);
  for (const sheet of Object.keys(fresh.sheets ?? {})) {
    if (badCount(fresh, sheet) > badCount(manifest, sheet)) {
      await client.query("UPDATE import_jobs SET manifest = $2::jsonb WHERE id = $1", [jobId, JSON.stringify(fresh)]);
      await walkMachine(client, "import_jobs", "import_jobs", jobId, "failed");
      throw importError("import_changed", `sheet "${sheet}" has more errors now than the dry-run the owner reviewed — re-validate before committing`);
    }
  }
  const actionable = plans
    .filter((p) => p.action === "create" || p.action === "update")
    .sort((a, b) => SHEET_ORDER.indexOf(a.sheet) - SHEET_ORDER.indexOf(b.sheet) || a.rowNumber - b.rowNumber);
  // Wave 0064 quota gate: only a commit that actually ADDS
  // products is checked, against the whole batch at once (one
  // Products "create" plan = one new product; updates add none).
  // A non-tenant org passes untouched. On refusal the job is
  // failed the same way a changed-file refusal is, and the
  // tenant_limit_exceeded error propagates — before any row is
  // applied, so a refused commit writes nothing.
  const newProducts = actionable.filter((p) => p.sheet === "Products" && p.action === "create").length;
  if (newProducts > 0) {
    try {
      await enforceTenantLimit(client, orgId, "products", { additional: newProducts });
    } catch (err) {
      await client.query("UPDATE import_jobs SET manifest = $2::jsonb WHERE id = $1", [jobId, JSON.stringify({ ...fresh, commitError: err.message })]);
      await walkMachine(client, "import_jobs", "import_jobs", jobId, "failed");
      throw err;
    }
  }
  const priceByKey = new Map();
  for (const p of plans) if (p.sheet === "Prices") priceByKey.set(planKey(p), p);
  const snapshot = job.snapshot ?? { created: [], updated: [] };
  const ctx = { snapshot, appliedProducts: new Map(), appliedVariants: new Map(), priceByKey };
  // The caller owns the transaction (withOrgTx / asOrg) — this
  // function never BEGINs or COMMITs. An inner COMMIT would drop
  // the transaction-local app.org_id setting and hide every RLS
  // row. Each plan runs behind its own SAVEPOINT, so one bad row
  // cannot abort the batch (the P3-07 25P02 lesson).
  let applied = 0;
  const failures = [];
  for (let i = 0; i < actionable.length; i += COMMIT_BATCH_SIZE) {
    const batch = actionable.slice(i, i + COMMIT_BATCH_SIZE);
    for (const [j, plan] of batch.entries()) {
      const savepoint = `sp_${i}_${j}`;
      await client.query(`SAVEPOINT ${savepoint}`);
      try {
        await applyPlan(client, orgId, job, plan, ctx);
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        await client.query("UPDATE import_job_rows SET status = 'done' WHERE job_id = $1 AND sheet = $2 AND row_number = $3", [jobId, plan.sheet, plan.rowNumber]);
        applied++;
      } catch (err) {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        failures.push({ sheet: plan.sheet, row: plan.rowNumber, message: err.message });
        await client.query("UPDATE import_job_rows SET status = 'failed', error = $4::jsonb WHERE job_id = $1 AND sheet = $2 AND row_number = $3", [jobId, plan.sheet, plan.rowNumber, JSON.stringify([{ column: null, value: null, message: err.message }])]);
      }
    }
    await client.query("UPDATE import_jobs SET snapshot = $2::jsonb WHERE id = $1", [jobId, JSON.stringify(snapshot)]);
  }
  const resultManifest = {
    ...fresh,
    applied: { rows: applied, failures: failures.length },
    failures: failures.slice(0, 50),
    snapshotCounts: { created: snapshot.created.length, updated: snapshot.updated.length },
    committedAt: new Date().toISOString(),
  };
  await client.query("UPDATE import_jobs SET manifest = $2::jsonb WHERE id = $1", [jobId, JSON.stringify(resultManifest)]);
  await walkMachine(client, "import_jobs", "import_jobs", jobId, applied === 0 && failures.length > 0 ? "failed" : "done");
  return { job: await getImportJob(client, orgId, jobId), manifest: resultManifest };
}

// ---- rollback ----

export async function rollbackImportJob(client, orgId, jobId) {
  const job = await getImportJob(client, orgId, jobId);
  if (job.status !== "done") throw importError("invalid_job_state", `only a done job can be rolled back (this one is ${job.status})`);
  const snapshot = job.snapshot ?? { created: [], updated: [] };
  const deleteOrder = ["supplier_offers", "inventory_records", "product_media", "seo_overrides", "translations", "product_variants", "products", "collections"];
  const conflicts = [];
  let deleted = 0; let restored = 0;
  for (const table of deleteOrder) {
    for (const row of snapshot.created.filter((c) => c.table === table).reverse()) {
      const { rowCount } = await client.query(`DELETE FROM ${table} WHERE id = $1`, [row.id]);
      deleted += rowCount;
    }
  }
  for (const row of snapshot.updated) {
    const { rows: [current] } = await client.query(`SELECT ${Object.keys(row.after).join(", ")} FROM ${row.table} WHERE id = $1`, [row.id]);
    if (!current) { conflicts.push({ table: row.table, id: row.id, reason: "the record is gone — nothing to restore" }); continue; }
    const changedAfter = Object.entries(row.after).some(([k, v]) => current[k] !== v);
    if (changedAfter) {
      conflicts.push({ table: row.table, id: row.id, reason: "this record changed after the import — its pre-import values were NOT restored" });
      continue;
    }
    const sets = Object.keys(row.before).map((k, i) => `${k} = $${i + 2}`).join(", ");
    await client.query(`UPDATE ${row.table} SET ${sets}, updated_at = now() WHERE id = $1`, [row.id, ...Object.values(row.before)]);
    restored++;
  }
  const manifest = { ...(job.manifest ?? {}), rollback: { deleted, restored, conflicts, at: new Date().toISOString() } };
  await client.query("UPDATE import_jobs SET manifest = $2::jsonb WHERE id = $1", [jobId, JSON.stringify(manifest)]);
  await walkMachine(client, "import_jobs", "import_jobs", jobId, "rolled_back");
  return { job: await getImportJob(client, orgId, jobId), manifest };
}

// ---- retry (re-validate the whole file; already-applied rows are
// unchanged, only the failed rows are applied again) ----

export async function retryFailedRows(client, orgId, jobId) {
  const job = await getImportJob(client, orgId, jobId);
  if (job.status !== "done" && job.status !== "failed") {
    throw importError("invalid_job_state", `only a done or failed job can be retried (this one is ${job.status})`);
  }
  await validateImportJob(client, orgId, jobId);
  return commitImportJob(client, orgId, jobId, { confirmedRisky: true });
}

// ---- failed-rows export ----

export async function exportFailedRows(client, orgId, jobId) {
  const job = await getImportJob(client, orgId, jobId);
  const rows = await getImportJobRows(client, orgId, jobId, { status: "failed", limit: 1000 });
  const bySheet = new Map();
  for (const row of rows) {
    if (!bySheet.has(row.sheet)) bySheet.set(row.sheet, []);
    bySheet.get(row.sheet).push(row);
  }
  const sheets = [];
  for (const [sheet, sheetRows] of bySheet) {
    const columns = [...new Set(sheetRows.flatMap((r) => Object.keys(r.raw ?? {}).filter((k) => k !== "__row"))), "error_message", "error_fix"];
    sheets.push({
      name: sheet.slice(0, 31),
      columns,
      rows: sheetRows.map((r) => {
        const out = { ...r.raw };
        delete out.__row;
        const errors = Array.isArray(r.error) ? r.error : [];
        out.error_message = errors.map((e) => e.message).join(" | ");
        out.error_fix = errors.map((e) => e.fix).filter(Boolean).join(" | ");
        return out;
      }),
    });
  }
  if (sheets.length === 0) throw importError("no_failed_rows", "this import has no failed rows to export");
  return {
    filename: `import-${jobId.slice(0, 8)}-failed-rows.xlsx`,
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    bytes: renderXlsxWorkbook(sheets),
  };
}
