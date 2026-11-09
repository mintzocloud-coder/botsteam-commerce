// @botsteam-commerce/commerce-core — No-API Supplier Fallback Kit
// (Wave 0073, Blueprint §42-69 consolidated spec).
//
// All five no-API paths, built ready into the admin panel for
// suppliers with no public API (first case: usdrop.ai — no official
// REST API found, Shopify-app only). Nothing here places a live
// order, moves money, or bypasses a CAPTCHA / OTP / ToS gate, and
// no function claims a provider supports automated ordering.
//
// 1. Registry (supplier_fallbacks): one row per (org, supplier,
//    kind). An 'internal_api' fallback can NEVER move above
//    'experimental' (setFallbackStatus throws
//    internal_api_never_ready). Config is JSONB; secrets only as
//    vault:// refs — a plaintext secret is refused with
//    fallback_plaintext_secret_refused and never stored
//    (notifications.mjs pattern).
// 2. CSV (supplier_csv_imports): validateCsvImport is a dry-run
//    only and never writes; commitCsvImport upserts
//    supplier_products + supplier_offers (is_primary per the
//    existing one-primary-per-variant rule) and records the import
//    committed/failed with an error_report naming every bad row.
//    exportSupplierOrders builds a CSV from REAL pending
//    supplier_purchases rows (draft/placed only) and writes a
//    supplier_order_exports audit row (hash recorded; content is
//    regenerated on demand, never stored).
// 3. Feeds / webhooks (supplier_feeds, supplier_feed_runs,
//    supplier_webhook_configs, supplier_webhook_events):
//    refreshSupplierFeed diff-upserts from an injectable fetchFn
//    (tests pass a stub; production passes a real fetch with a
//    10s timeout); a FAILED fetch records the run as failed and
//    NEVER deletes anything (stale rows are counted, not removed).
//    receiveSupplierWebhook fails closed (webhook_not_configured
//    with no config) and HMAC-verifies when the config carries a
//    vault:// secret ref — the secret itself is resolved through
//    an injectable resolveSecret (no vault-resolution helper exists
//    anywhere in this repo, so none is invented here; without one
//    a secret-bearing config rejects with
//    webhook_secret_unresolvable). Events store payload_hash
//    (sha256 of the raw body), never the raw payload.
// 4. Browser-assisted (supplier_browser_tasks): human-executed
//    only. prepared -> approved -> executed_manually -> confirmed
//    (or failed: captcha_blocked, otp_required, tos_blocked, ...).
//    Approval goes through the EXISTING ai-manager flow
//    (requestApproval / decideApproval) — approveBrowserTask
//    creates/links the approval and walks the task only once that
//    approval row is approved, else it throws
//    browser_task_needs_approval (with .approvalId attached).
//    There is NO auto-execution function anywhere in this module:
//    the task never executes by machine, and confirmation requires
//    a human actor ref ('system' cannot confirm).
// 5. Internal API (supplier_internal_endpoints): observation log
//    ONLY. executeInternalEndpoint ALWAYS throws
//    internal_api_execution_refused — the refusal is the tested
//    behaviour. Nothing in this path touches money or live orders.
// 6. Partner API requests (partner_api_requests): createApiRequest
//    drafts an email from a template with REAL supplier facts
//    (name, adapter, what is requested, contact). sendApiRequest
//    records the request sent (sent_at stamped) — it does NOT
//    itself deliver email; the draft is handed to the owner to
//    send. resolveApiRequest with outcome 'granted' REQUIRES a
//    vault:// ref; the VALUE is never stored, only the ref.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT (the caller owns the transaction); per-item work
// runs under a SAVEPOINT so one bad row does not fail a batch.
// Errors are Error objects with a `.code` property. Money is
// always integer minor units; unknowns are null with a named
// reason, never zero or guessed.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { walkMachine, requestApproval } from "./ai-manager.mjs";
import { renderCsv } from "./exports.mjs";

function fallbackError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const FALLBACK_KINDS = ["csv", "feed", "webhook", "browser_assisted", "internal_api", "api_request"];
export const FALLBACK_STATUSES = ["ready", "configured", "experimental", "not_available", "blocked"];
export const FEED_KINDS = ["rss", "atom", "json", "sitemap"];
export const BROWSER_TASK_FAILURE_REASONS = [
  "captcha_blocked", "otp_required", "tos_blocked",
  "supplier_unavailable", "human_cancelled", "other",
];
export const API_REQUEST_OUTCOMES = ["granted", "denied"];

// Pending supplier purchases for order export: ordered but not
// yet confirmed by the supplier. Confirmed/shipped/delivered
// rows are already with the supplier and are never re-exported.
const PENDING_PURCHASE_STATUSES = ["draft", "placed"];

async function assertSupplierBelongsToOrg(client, orgId, supplierId) {
  const { rows: [row] } = await client.query(
    "SELECT id, name, adapter FROM suppliers WHERE id = $1 AND org_id = $2",
    [supplierId, orgId],
  );
  if (!row) throw fallbackError("supplier_not_found", "no such supplier for this org");
  return row;
}

// ---- plaintext-secret refusal (notifications.mjs pattern) ----

const SENSITIVE_KEY_RE = /(secret|password|passwd|token|api[_-]?key|auth|private[_-]?key|credential)/i;

function assertNoPlaintextSecret(value, code, path = "") {
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      assertNoPlaintextSecret(child, code, path ? `${path}.${key}` : key);
    }
    return;
  }
  if (typeof value !== "string") return;
  const leafKey = path.split(".").pop() ?? "";
  if (SENSITIVE_KEY_RE.test(leafKey) && !value.startsWith("vault://")) {
    throw fallbackError(code, `${path} must be a vault:// ref — a plaintext credential is never stored`);
  }
  if (/^sk-[A-Za-z0-9]{8,}/.test(value) || /^Bearer\s+\S+/.test(value)) {
    throw fallbackError(code, `${path || "value"} looks like a plaintext credential — store a vault:// ref instead`);
  }
}

function requireVaultRef(value, code, message) {
  if (typeof value !== "string" || !value.startsWith("vault://")) {
    throw fallbackError(code, message);
  }
  return value;
}

// ---- 1. Registry ----

/**
 * Register (or re-configure) a fallback path for a supplier. One
 * row per (org, supplier, kind); re-registering updates the config
 * and keeps the current status. An 'internal_api' fallback starts
 * at 'experimental' and can never move above it; every other kind
 * starts at 'configured'.
 */
export async function registerFallback(client, orgId, supplierId, kind, config = {}) {
  const parsedKind = z.enum(FALLBACK_KINDS).parse(kind);
  const parsedConfig = z.record(z.string(), z.unknown()).default({}).parse(config ?? {});
  assertNoPlaintextSecret(parsedConfig, "fallback_plaintext_secret_refused");
  await assertSupplierBelongsToOrg(client, orgId, supplierId);
  const initialStatus = parsedKind === "internal_api" ? "experimental" : "configured";
  const { rows: [row] } = await client.query(
    `INSERT INTO supplier_fallbacks (org_id, supplier_id, kind, status, config)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (org_id, supplier_id, kind)
     DO UPDATE SET config = EXCLUDED.config, updated_at = now()
     RETURNING *`,
    [orgId, supplierId, parsedKind, initialStatus, JSON.stringify(parsedConfig)],
  );
  return row;
}

/**
 * Walk one fallback through the status machine. HARD RULE: an
 * 'internal_api' fallback can NEVER move above 'experimental' —
 * 'ready' and 'configured' are refused with
 * internal_api_never_ready. Moving to 'ready' stamps verified_at
 * + verified_by; moving away clears them.
 */
export async function setFallbackStatus(client, orgId, fallbackId, status, actorRef = null) {
  const parsedId = z.string().uuid().parse(fallbackId);
  const parsedStatus = z.enum(FALLBACK_STATUSES).parse(status);
  const { rows: [row] } = await client.query(
    "SELECT * FROM supplier_fallbacks WHERE id = $1 AND org_id = $2",
    [parsedId, orgId],
  );
  if (!row) throw fallbackError("fallback_not_found", "no such fallback for this org");
  if (row.kind === "internal_api" && (parsedStatus === "ready" || parsedStatus === "configured")) {
    throw fallbackError(
      "internal_api_never_ready",
      "an internal_api fallback can never move above experimental — there is no execution path for it",
    );
  }
  if (row.status === parsedStatus) return row;
  await walkMachine(client, "supplier_fallbacks", "supplier_fallbacks", parsedId, parsedStatus);
  const verified = parsedStatus === "ready";
  const { rows: [updated] } = await client.query(
    `UPDATE supplier_fallbacks
        SET verified_at = CASE WHEN $1 THEN now() ELSE NULL END,
            verified_by = CASE WHEN $1 THEN $2 ELSE NULL END,
            updated_at = now()
      WHERE id = $3 RETURNING *`,
    [verified, actorRef, parsedId],
  );
  return updated;
}

export async function getFallbacksForSupplier(client, orgId, supplierId) {
  await assertSupplierBelongsToOrg(client, orgId, supplierId);
  const { rows } = await client.query(
    "SELECT * FROM supplier_fallbacks WHERE org_id = $1 AND supplier_id = $2 ORDER BY kind",
    [orgId, supplierId],
  );
  return rows;
}

// ---- 2a. CSV import: validation (dry-run) ----

const CSV_STOCK_STATUSES = ["in_stock", "out_of_stock", "unknown"];

function csvRowError(rowNumber, reason) {
  return { row: rowNumber, reason };
}

function parseCsvBool(value, rowNumber, field, errors) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "boolean") return value;
  const text = String(value).trim().toLowerCase();
  if (["true", "1", "yes", "y"].includes(text)) return true;
  if (["false", "0", "no", "n"].includes(text)) return false;
  errors.push(`${field} must be true/false (got "${value}")`);
  return null;
}

function parseCsvInt(value, rowNumber, field, errors, { min = null } = {}) {
  if (value === null || value === undefined || value === "") return null;
  const num = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isInteger(num)) {
    errors.push(`${field} must be a whole number (got "${value}")`);
    return null;
  }
  if (min !== null && num < min) {
    errors.push(`${field} must be >= ${min} (got ${num})`);
    return null;
  }
  return num;
}

function normalizeCsvRow(raw, rowNumber) {
  const errors = [];
  const text = (field, { required = false, maxLength = null } = {}) => {
    const value = raw?.[field];
    if (value === null || value === undefined || value === "") {
      if (required) errors.push(`${field} is required`);
      return null;
    }
    const str = String(value).trim();
    if (str === "" && required) { errors.push(`${field} is required`); return null; }
    if (maxLength !== null && str.length > maxLength) errors.push(`${field} is ${str.length} characters; the limit is ${maxLength}`);
    return str === "" ? null : str;
  };
  const supplierSku = text("supplier_sku", { required: true, maxLength: 200 });
  const title = text("title", { required: true, maxLength: 500 });
  const costMinor = parseCsvInt(raw?.cost_minor, rowNumber, "cost_minor", errors, { min: 0 });
  const currency = text("currency", { maxLength: 3 });
  if (currency !== null && !/^[A-Z]{3}$/.test(currency)) errors.push(`currency must be a 3-letter ISO code (got "${currency}")`);
  const variantSku = text("variant_sku", { maxLength: 100 });
  const isPrimary = parseCsvBool(raw?.is_primary, rowNumber, "is_primary", errors);
  const moq = parseCsvInt(raw?.moq, rowNumber, "moq", errors, { min: 1 });
  const leadTimeDays = parseCsvInt(raw?.lead_time_days, rowNumber, "lead_time_days", errors, { min: 0 });
  const stockStatus = text("stock_status", { maxLength: 20 });
  if (stockStatus !== null && !CSV_STOCK_STATUSES.includes(stockStatus)) {
    errors.push(`stock_status must be one of ${CSV_STOCK_STATUSES.join(", ")} (got "${stockStatus}")`);
  }
  if (costMinor !== null && variantSku === null) {
    errors.push("cost_minor needs variant_sku — an offer is priced against a store variant");
  }
  if (costMinor !== null && currency === null) {
    errors.push("cost_minor needs currency — money is never stored without its currency");
  }
  if (variantSku !== null && costMinor === null) {
    errors.push("variant_sku needs cost_minor and currency to create an offer");
  }
  return {
    errors,
    row: { supplier_sku: supplierSku, title, cost_minor: costMinor, currency, variant_sku: variantSku, is_primary: isPrimary, moq, lead_time_days: leadTimeDays, stock_status: stockStatus },
  };
}

async function resolveVariantSku(client, orgId, variantSku) {
  const { rows } = await client.query(
    `SELECT v.id FROM product_variants v
      JOIN products p ON p.id = v.product_id
      JOIN stores s ON s.id = p.store_id
     WHERE s.org_id = $1 AND v.sku = $2`,
    [orgId, variantSku],
  );
  return rows;
}

/**
 * Dry-run validation of CSV rows. Writes NOTHING. Returns
 * { valid, validCount, errors, planned }: `valid` is true only
 * when every row validates; `errors` is [{ row, reason }] with
 * 1-based row numbers naming every bad row; `planned` lists the
 * valid rows with their action ('create' for a new supplier_sku,
 * 'update' for one that already exists for this supplier).
 * Duplicate supplier_sku within the file is an error; a sku that
 * already exists for this supplier is an update, not an error.
 */
export async function validateCsvImport(client, orgId, supplierId, rows) {
  const parsedRows = z.array(z.record(z.string(), z.unknown())).parse(rows ?? []);
  await assertSupplierBelongsToOrg(client, orgId, supplierId);
  const { rows: existing } = await client.query(
    "SELECT supplier_sku FROM supplier_products WHERE supplier_id = $1",
    [supplierId],
  );
  const existingSkus = new Set(existing.map((r) => r.supplier_sku));
  const seenInFile = new Set();
  const errors = [];
  const planned = [];
  const variantCache = new Map();
  for (let i = 0; i < parsedRows.length; i++) {
    const rowNumber = i + 1;
    const { errors: rowErrors, row } = normalizeCsvRow(parsedRows[i], rowNumber);
    if (row.supplier_sku !== null) {
      if (seenInFile.has(row.supplier_sku)) {
        rowErrors.push(`supplier_sku "${row.supplier_sku}" appears twice in this file`);
      } else {
        seenInFile.add(row.supplier_sku);
      }
    }
    if (row.variant_sku !== null) {
      if (!variantCache.has(row.variant_sku)) {
        variantCache.set(row.variant_sku, await resolveVariantSku(client, orgId, row.variant_sku));
      }
      const matches = variantCache.get(row.variant_sku);
      if (matches.length === 0) rowErrors.push(`variant_sku "${row.variant_sku}" matches no variant in this org`);
      else if (matches.length > 1) rowErrors.push(`variant_sku "${row.variant_sku}" matches more than one variant — disambiguate by variant id`);
    }
    if (rowErrors.length > 0) {
      errors.push(csvRowError(rowNumber, rowErrors.join("; ")));
      continue;
    }
    planned.push({
      row: rowNumber,
      supplier_sku: row.supplier_sku,
      action: existingSkus.has(row.supplier_sku) ? "update" : "create",
      ...row,
      variant_id: row.variant_sku ? variantCache.get(row.variant_sku)[0].id : null,
    });
  }
  return { valid: errors.length === 0, validCount: planned.length, errors, planned };
}

// ---- 2b. CSV import: commit ----

async function upsertSupplierProduct(client, supplierId, planned) {
  const { rows: [product] } = await client.query(
    `INSERT INTO supplier_products (supplier_id, supplier_sku, title, status)
     VALUES ($1, $2, $3, 'active')
     ON CONFLICT (supplier_id, supplier_sku)
     DO UPDATE SET title = EXCLUDED.title, updated_at = now()
     RETURNING id, (xmax = 0) AS created`,
    [supplierId, planned.supplier_sku, planned.title],
  );
  return product;
}

async function upsertSupplierOffer(client, planned, supplierProductId) {
  if (planned.is_primary === true) {
    // One primary offer per variant: setting one unsets the
    // previous primary (imports.mjs SupplierOffers rule).
    await client.query(
      "UPDATE supplier_offers SET is_primary = false, updated_at = now() WHERE variant_id = $1 AND is_primary = true AND supplier_product_id <> $2",
      [planned.variant_id, supplierProductId],
    );
  }
  const { rows: [offer] } = await client.query(
    `INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, moq, stock_status, is_primary)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (variant_id, supplier_product_id)
     DO UPDATE SET cost_minor = EXCLUDED.cost_minor, currency = EXCLUDED.currency,
       lead_time_days = EXCLUDED.lead_time_days, moq = EXCLUDED.moq,
       stock_status = EXCLUDED.stock_status, is_primary = EXCLUDED.is_primary,
       updated_at = now()
     RETURNING id`,
    [
      planned.variant_id, supplierProductId, planned.cost_minor, planned.currency,
      planned.lead_time_days, planned.moq ?? 1, planned.stock_status ?? "unknown",
      planned.is_primary === true,
    ],
  );
  return offer;
}

/**
 * Commit CSV rows for a supplier. Validates first (dry-run); on
 * validation failure NOTHING is upserted and the import row is
 * recorded 'failed' with an error_report naming every bad row —
 * never silently skipping. On success the import row is
 * 'committed' with created/updated counts.
 *
 * `importId` (optional) names an existing 'draft'
 * supplier_csv_imports row for this org+supplier to update; when
 * omitted a new import row is created. An unknown importId throws
 * csv_import_not_found.
 */
export async function commitCsvImport(client, orgId, supplierId, rows, importId = null) {
  const parsedRows = z.array(z.record(z.string(), z.unknown())).parse(rows ?? []);
  await assertSupplierBelongsToOrg(client, orgId, supplierId);
  let importRowId = null;
  if (importId !== null && importId !== undefined) {
    const parsedImportId = z.string().uuid().parse(importId);
    const { rows: [existing] } = await client.query(
      "SELECT id, status FROM supplier_csv_imports WHERE id = $1 AND org_id = $2 AND supplier_id = $3",
      [parsedImportId, orgId, supplierId],
    );
    if (!existing) throw fallbackError("csv_import_not_found", "no such CSV import for this org and supplier");
    if (existing.status !== "draft") throw fallbackError("csv_import_not_draft", `only a draft import can be committed (status is ${existing.status})`);
    importRowId = existing.id;
  } else {
    const { rows: [created] } = await client.query(
      "INSERT INTO supplier_csv_imports (org_id, supplier_id, status) VALUES ($1, $2, 'draft') RETURNING id",
      [orgId, supplierId],
    );
    importRowId = created.id;
  }
  const validation = await validateCsvImport(client, orgId, supplierId, parsedRows);
  if (!validation.valid) {
    await client.query(
      `UPDATE supplier_csv_imports
          SET status = 'failed', total_rows = $1, valid_rows = $2, error_rows = $3,
              error_report = $4::jsonb, updated_at = now()
        WHERE id = $5`,
      [parsedRows.length, validation.validCount, validation.errors.length, JSON.stringify({ errors: validation.errors }), importRowId],
    );
    return { created: 0, updated: 0, skipped: validation.errors.length, importId: importRowId, status: "failed", errors: validation.errors };
  }
  let created = 0;
  let updated = 0;
  for (const planned of validation.planned) {
    await client.query("SAVEPOINT supplier_csv_import_row");
    try {
      const product = await upsertSupplierProduct(client, supplierId, planned);
      if (product.created) created += 1; else updated += 1;
      if (planned.variant_id) await upsertSupplierOffer(client, planned, product.id);
      await client.query("RELEASE SAVEPOINT supplier_csv_import_row");
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT supplier_csv_import_row");
      await client.query("RELEASE SAVEPOINT supplier_csv_import_row");
      throw err;
    }
  }
  await walkMachine(client, "supplier_csv_imports", "supplier_csv_imports", importRowId, "committed");
  await client.query(
    `UPDATE supplier_csv_imports
        SET total_rows = $1, valid_rows = $2, error_rows = 0,
            error_report = '{"errors":[]}'::jsonb, updated_at = now()
      WHERE id = $3`,
    [parsedRows.length, validation.validCount, importRowId],
  );
  return { created, updated, skipped: 0, importId: importRowId, status: "committed", errors: [] };
}

// ---- 2c. Order export ----

const ORDER_EXPORT_COLUMNS = [
  "purchase_id", "order_id", "order_number", "supplier_order_ref",
  "status", "cost_minor", "currency", "created_at",
];

/**
 * Export pending supplier purchases as CSV. Built from REAL
 * supplier_purchases rows (draft/placed only) — confirmed,
 * shipped or delivered rows are already with the supplier and are
 * never re-exported. Writes a supplier_order_exports audit row
 * (format, row_count, content_hash); the content itself is NOT
 * stored — it is regenerated on demand by calling this again.
 */
export async function exportSupplierOrders(client, orgId, supplierId) {
  await assertSupplierBelongsToOrg(client, orgId, supplierId);
  const { rows } = await client.query(
    `SELECT sp.id AS purchase_id, sp.order_id, mo.order_number, sp.supplier_order_ref,
            sp.status, sp.cost_minor, sp.currency, sp.created_at
       FROM supplier_purchases sp
       JOIN merchant_orders mo ON mo.id = sp.order_id
      WHERE sp.supplier_id = $1 AND sp.status = ANY($2::text[])
      ORDER BY sp.created_at`,
    [supplierId, PENDING_PURCHASE_STATUSES],
  );
  const csvRows = rows.map((r) => ({
    purchase_id: r.purchase_id,
    order_id: r.order_id,
    order_number: r.order_number,
    supplier_order_ref: r.supplier_order_ref,
    status: r.status,
    cost_minor: r.cost_minor,
    currency: r.currency,
    created_at: r.created_at ? new Date(r.created_at).toISOString() : null,
  }));
  const csv = renderCsv(ORDER_EXPORT_COLUMNS, csvRows);
  const hash = createHash("sha256").update(csv, "utf8").digest("hex");
  const { rows: [audit] } = await client.query(
    `INSERT INTO supplier_order_exports (org_id, supplier_id, format, row_count, content_hash)
     VALUES ($1, $2, 'csv', $3, $4) RETURNING *`,
    [orgId, supplierId, csvRows.length, hash],
  );
  return { csv, hash, count: csvRows.length, exportId: audit.id };
}

// ---- 3a. Feeds ----

/**
 * Register a supplier feed (RSS, Atom, JSON feed, or sitemap).
 * Re-registering the same URL updates its kind and keeps its
 * status. The URL must be a public http(s) URL.
 */
export async function registerSupplierFeed(client, orgId, supplierId, feedUrl, kind) {
  const parsedKind = z.enum(FEED_KINDS).parse(kind);
  const parsedUrl = z.string().trim().min(1).max(2000).parse(feedUrl);
  let url;
  try {
    url = new URL(parsedUrl);
  } catch {
    throw fallbackError("invalid_feed_url", `"${parsedUrl}" is not a valid URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw fallbackError("invalid_feed_url", `feed URLs must be http(s) (got ${url.protocol})`);
  }
  await assertSupplierBelongsToOrg(client, orgId, supplierId);
  const { rows: [row] } = await client.query(
    `INSERT INTO supplier_feeds (org_id, supplier_id, feed_url, kind, status)
     VALUES ($1, $2, $3, $4, 'active')
     ON CONFLICT (org_id, supplier_id, feed_url)
     DO UPDATE SET kind = EXCLUDED.kind, updated_at = now()
     RETURNING *`,
    [orgId, supplierId, parsedUrl, parsedKind],
  );
  return row;
}

export async function listSupplierFeeds(client, orgId, supplierId) {
  await assertSupplierBelongsToOrg(client, orgId, supplierId);
  const { rows } = await client.query(
    "SELECT * FROM supplier_feeds WHERE org_id = $1 AND supplier_id = $2 ORDER BY created_at",
    [orgId, supplierId],
  );
  return rows;
}

/** Production fetch: real HTTP with a 10s timeout, never hanging a scheduler run. */
export async function fetchFeedUrl(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { accept: "application/rss+xml, application/atom+xml, application/json, application/xml, text/xml, */*" } });
    const body = await res.text();
    return { ok: res.ok, status: res.status, body, contentType: res.headers.get("content-type") };
  } finally {
    clearTimeout(timer);
  }
}

function stripTags(text) {
  return String(text ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .trim();
}

function skuFromUrl(url) {
  if (!url) return null;
  try {
    const path = new URL(url, "http://feed.invalid").pathname.replace(/\/+$/, "");
    const last = path.split("/").filter(Boolean).pop() ?? "";
    const sku = decodeURIComponent(last).trim();
    return sku === "" ? null : sku;
  } catch {
    return null;
  }
}

function parseXmlItems(body, itemTag) {
  const items = [];
  const blockRe = new RegExp(`<${itemTag}[\\s>]([\\s\\S]*?)</${itemTag}>`, "gi");
  let block;
  while ((block = blockRe.exec(body)) !== null) {
    const inner = block[1];
    const tag = (name) => {
      const m = inner.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
      return m ? stripTags(m[1]) : null;
    };
    const linkAttr = inner.match(/<link[^>]*href=["']([^"']+)["']/i);
    const link = linkAttr ? linkAttr[1] : tag("link");
    const guid = tag("guid") ?? tag("id");
    const title = tag("title");
    const sku = guid ?? skuFromUrl(link);
    if (!sku && !title && !link) continue;
    items.push({ sku: sku ?? title ?? link, title: title ?? sku ?? link, url: link });
  }
  return items;
}

function parseSitemapItems(body) {
  const items = [];
  const locRe = /<loc>([\s\S]*?)<\/loc>/gi;
  let m;
  while ((m = locRe.exec(body)) !== null) {
    const url = stripTags(m[1]);
    const sku = skuFromUrl(url);
    if (!sku) continue;
    items.push({ sku, title: sku, url });
  }
  return items;
}

/**
 * Minimal feed parser. RSS/Atom: <item>/<entry> title + link +
 * guid (sku falls back to the link's last path segment). JSON:
 * an array, or an object with an .items array, of
 * { sku | id, title, url | link }. Sitemap: <loc> URLs (sku is
 * the last path segment, title is the sku — a sitemap carries no
 * titles and none is invented).
 */
export function parseSupplierFeed(kind, body) {
  const parsedKind = z.enum(FEED_KINDS).parse(kind);
  const text = typeof body === "string" ? body : String(body ?? "");
  if (parsedKind === "json") {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw fallbackError("feed_parse_failed", "the JSON feed is not valid JSON");
    }
    const rawItems = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : null);
    if (!rawItems) throw fallbackError("feed_parse_failed", "the JSON feed has no items array");
    return rawItems
      .map((item) => {
        const url = item?.url ?? item?.link ?? null;
        const sku = item?.sku ?? item?.id ?? skuFromUrl(url);
        const title = item?.title ?? sku ?? url;
        if (!sku) return null;
        return { sku: String(sku), title: String(title ?? sku), url: url ? String(url) : null };
      })
      .filter(Boolean);
  }
  if (parsedKind === "sitemap") return parseSitemapItems(text);
  return parseXmlItems(text, parsedKind === "atom" ? "entry" : "item");
}

async function recordFeedRun(client, orgId, feedId, result) {
  const { rows: [run] } = await client.query(
    `INSERT INTO supplier_feed_runs (org_id, feed_id, status, fetched, upserted, stale, failed, error)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [orgId, feedId, result.status, result.fetched, result.upserted, result.stale, result.failed, result.error ?? null],
  );
  return run;
}

async function markFeedFailed(client, feed, error) {
  await client.query(
    "UPDATE supplier_feeds SET last_status = 'failed', last_error = $1, updated_at = now() WHERE id = $2",
    [error, feed.id],
  );
  if (feed.status === "active") {
    await walkMachine(client, "supplier_feeds", "supplier_feeds", feed.id, "failed");
  }
}

async function markFeedSucceeded(client, feed) {
  await client.query(
    "UPDATE supplier_feeds SET last_fetched_at = now(), last_status = 'succeeded', last_error = NULL, updated_at = now() WHERE id = $1",
    [feed.id],
  );
  if (feed.status === "failed") {
    await walkMachine(client, "supplier_feeds", "supplier_feeds", feed.id, "active");
  }
}

/**
 * Refresh one feed. `fetchFn` is injectable: tests pass a stub
 * returning { ok, status, body }; production passes fetchFeedUrl
 * (real fetch, 10s timeout). Diff-based upserts into
 * supplier_products (title from the item; status active). A
 * FAILED fetch — or an unparseable body — records the run as
 * failed and NEVER deletes anything: `stale` counts existing
 * products the feed no longer lists, it does not remove them.
 */
export async function refreshSupplierFeed(client, orgId, feedId, fetchFn = fetchFeedUrl) {
  const parsedFeedId = z.string().uuid().parse(feedId);
  const { rows: [feed] } = await client.query(
    "SELECT * FROM supplier_feeds WHERE id = $1 AND org_id = $2",
    [parsedFeedId, orgId],
  );
  if (!feed) throw fallbackError("supplier_feed_not_found", "no such feed for this org");
  let fetchedBody;
  try {
    const res = await fetchFn(feed.feed_url);
    if (!res || res.ok !== true) {
      const error = `feed_fetch_failed: HTTP ${res?.status ?? "unknown"} for ${feed.feed_url}`;
      const run = await recordFeedRun(client, orgId, feed.id, { status: "failed", fetched: 0, upserted: 0, stale: 0, failed: 1, error });
      await markFeedFailed(client, feed, error);
      return { fetched: 0, upserted: 0, stale: 0, failed: 1, error, runId: run.id, status: "failed" };
    }
    fetchedBody = res.body;
  } catch (err) {
    const error = `feed_fetch_failed: ${err.message ?? err.code ?? "fetch failed"} for ${feed.feed_url}`;
    const run = await recordFeedRun(client, orgId, feed.id, { status: "failed", fetched: 0, upserted: 0, stale: 0, failed: 1, error });
    await markFeedFailed(client, feed, error);
    return { fetched: 0, upserted: 0, stale: 0, failed: 1, error, runId: run.id, status: "failed" };
  }
  let items;
  try {
    items = parseSupplierFeed(feed.kind, fetchedBody);
  } catch (err) {
    const error = err.code === "feed_parse_failed" ? err.message : `feed_parse_failed: ${err.message}`;
    const run = await recordFeedRun(client, orgId, feed.id, { status: "failed", fetched: 0, upserted: 0, stale: 0, failed: 1, error });
    await markFeedFailed(client, feed, error);
    return { fetched: 0, upserted: 0, stale: 0, failed: 1, error, runId: run.id, status: "failed" };
  }
  const { rows: existing } = await client.query(
    "SELECT supplier_sku FROM supplier_products WHERE supplier_id = $1",
    [feed.supplier_id],
  );
  const existingSkus = new Set(existing.map((r) => r.supplier_sku));
  const seenSkus = new Set();
  let upserted = 0;
  let failed = 0;
  for (const item of items) {
    await client.query("SAVEPOINT supplier_feed_item");
    try {
      if (!item.sku || !item.title) throw fallbackError("feed_item_invalid", "a feed item needs a sku and a title");
      seenSkus.add(item.sku);
      await client.query(
        `INSERT INTO supplier_products (supplier_id, supplier_sku, title, status)
         VALUES ($1, $2, $3, 'active')
         ON CONFLICT (supplier_id, supplier_sku)
         DO UPDATE SET title = EXCLUDED.title, status = 'active', updated_at = now()`,
        [feed.supplier_id, item.sku, item.title.slice(0, 500)],
      );
      upserted += 1;
      await client.query("RELEASE SAVEPOINT supplier_feed_item");
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT supplier_feed_item");
      await client.query("RELEASE SAVEPOINT supplier_feed_item");
      failed += 1;
    }
  }
  const stale = [...existingSkus].filter((sku) => !seenSkus.has(sku)).length;
  const run = await recordFeedRun(client, orgId, feed.id, { status: "succeeded", fetched: items.length, upserted, stale, failed, error: null });
  await markFeedSucceeded(client, feed);
  return { fetched: items.length, upserted, stale, failed, runId: run.id, status: "succeeded" };
}

/**
 * Scheduler job handler: refreshes all active feeds for the org.
 * One bad feed never fails the sweep (per-feed SAVEPOINT).
 * `opts.fetchFn` is injectable for tests; the scheduler passes
 * none, so production uses the real fetch with a timeout.
 */
export async function runSupplierFeedRefresh(client, orgId, { fetchFn = null } = {}) {
  const { rows: feeds } = await client.query(
    "SELECT * FROM supplier_feeds WHERE org_id = $1 AND status = 'active' ORDER BY created_at",
    [orgId],
  );
  const refreshed = [];
  const failed = [];
  for (const feed of feeds) {
    await client.query("SAVEPOINT supplier_feed_refresh");
    try {
      const result = await refreshSupplierFeed(client, orgId, feed.id, fetchFn ?? fetchFeedUrl);
      await client.query("RELEASE SAVEPOINT supplier_feed_refresh");
      refreshed.push({ feedId: feed.id, supplierId: feed.supplier_id, ...result });
      if (result.status === "failed") failed.push({ feedId: feed.id, reason: result.error });
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT supplier_feed_refresh");
      await client.query("RELEASE SAVEPOINT supplier_feed_refresh");
      failed.push({ feedId: feed.id, reason: err.code ?? "supplier_feed_refresh_error", message: err.message });
    }
  }
  return { feeds: feeds.length, refreshed, failed };
}

// ---- 3b. Webhooks ----

/**
 * Register an inbound webhook config for a supplier. `secretRef`
 * must be NULL or a vault:// ref — a plaintext secret is refused
 * and never stored. `signatureScheme` 'hmac-sha256' verifies the
 * X-Supplier-Signature (or X-Hub-Signature-256) header;
 * 'none' accepts without verification.
 */
export async function registerWebhookConfig(client, orgId, supplierId, input = {}) {
  const { slug, secretRef, signatureScheme } = z.object({
    slug: z.string().trim().min(1).max(200),
    secretRef: z.string().trim().min(1).max(500).nullable().optional(),
    signatureScheme: z.enum(["hmac-sha256", "none"]).default("hmac-sha256"),
  }).parse(input ?? {});
  if (secretRef !== null && secretRef !== undefined) {
    requireVaultRef(secretRef, "webhook_plaintext_secret_refused", "secret_ref must be a vault:// ref — a plaintext credential is never stored");
  }
  await assertSupplierBelongsToOrg(client, orgId, supplierId);
  const { rows: [row] } = await client.query(
    `INSERT INTO supplier_webhook_configs (org_id, supplier_id, slug, secret_ref, signature_scheme, status)
     VALUES ($1, $2, $3, $4, $5, 'active')
     ON CONFLICT (org_id, slug)
     DO UPDATE SET supplier_id = EXCLUDED.supplier_id, secret_ref = EXCLUDED.secret_ref,
       signature_scheme = EXCLUDED.signature_scheme, status = 'active', updated_at = now()
     RETURNING *`,
    [orgId, supplierId, slug, secretRef ?? null, signatureScheme],
  );
  return row;
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return null;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return null;
}

function hmacMatches(secret, rawBody, presented) {
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const given = String(presented).replace(/^sha256=/i, "").trim().toLowerCase();
  if (given.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(given, "utf8"), Buffer.from(expected, "utf8"));
  } catch {
    return false;
  }
}

/**
 * Receive one inbound supplier webhook event. Fail-closed:
 * with no config row the event is rejected with
 * webhook_not_configured (and cannot be logged — there is no
 * config to attach it to). Every event WITH a config is logged in
 * supplier_webhook_events with payload_hash (sha256 of the raw
 * body) — never the raw payload itself, which could hold PII.
 *
 * HMAC: when the config has a secret ref, the secret is resolved
 * through `opts.resolveSecret(secretRef)` — an injectable
 * function (tests pass a stub returning a known test secret; the
 * value is never stored). Without a resolver a secret-bearing
 * config rejects with webhook_secret_unresolvable. A missing
 * signature rejects with webhook_signature_missing, a mismatch
 * with webhook_signature_invalid.
 */
export async function receiveSupplierWebhook(client, orgId, configId, headers, rawBody, { resolveSecret = null } = {}) {
  const raw = typeof rawBody === "string" ? rawBody : Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody ?? "");
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(configId ?? ""));
  const { rows: [config] } = await client.query(
    isUuid
      ? "SELECT * FROM supplier_webhook_configs WHERE id = $1 AND org_id = $2"
      : "SELECT * FROM supplier_webhook_configs WHERE slug = $1 AND org_id = $2",
    [configId, orgId],
  );
  if (!config) {
    return { accepted: false, status: "rejected", reason: "webhook_not_configured", eventId: null };
  }
  const payloadHash = createHash("sha256").update(raw, "utf8").digest("hex");
  const eventType = headerValue(headers, "x-event-type") ?? headerValue(headers, "x-supplier-event") ?? "unknown";
  const logEvent = async (status, reason) => {
    const { rows: [event] } = await client.query(
      `INSERT INTO supplier_webhook_events (org_id, config_id, event_type, payload_hash, status, reason)
       VALUES ($1, $2, $3, $4, 'received', $5) RETURNING *`,
      [orgId, config.id, String(eventType).slice(0, 200), payloadHash, reason],
    );
    if (status === "rejected") {
      await walkMachine(client, "supplier_webhook_events", "supplier_webhook_events", event.id, "rejected", "status", false);
    }
    return event;
  };
  if (config.status !== "active") {
    const event = await logEvent("rejected", "webhook_config_disabled");
    return { accepted: false, status: "rejected", reason: "webhook_config_disabled", eventId: event.id };
  }
  if (config.signature_scheme === "hmac-sha256" && config.secret_ref) {
    const secret = resolveSecret ? await resolveSecret(config.secret_ref) : null;
    if (!secret) {
      const event = await logEvent("rejected", "webhook_secret_unresolvable");
      return { accepted: false, status: "rejected", reason: "webhook_secret_unresolvable", eventId: event.id };
    }
    const presented = headerValue(headers, "x-supplier-signature") ?? headerValue(headers, "x-hub-signature-256") ?? headerValue(headers, "x-signature");
    if (!presented) {
      const event = await logEvent("rejected", "webhook_signature_missing");
      return { accepted: false, status: "rejected", reason: "webhook_signature_missing", eventId: event.id };
    }
    if (!hmacMatches(secret, raw, presented)) {
      const event = await logEvent("rejected", "webhook_signature_invalid");
      return { accepted: false, status: "rejected", reason: "webhook_signature_invalid", eventId: event.id };
    }
    const event = await logEvent("received", "signature_verified");
    return { accepted: true, status: "received", reason: "signature_verified", eventId: event.id };
  }
  const event = await logEvent("received", "no_signature_configured");
  return { accepted: true, status: "received", reason: "no_signature_configured", eventId: event.id };
}

// ---- 4. Browser-assisted tasks (human-executed only) ----

/**
 * Prepare a browser task from the REAL supplier purchase row.
 * The payload is built from that row (purchase, order, supplier
 * ref, status, cost); caller-supplied `payload` adds context but
 * never overrides the real row's fields. Status 'prepared'.
 * Nothing here executes anything — a human does the browser work.
 */
export async function prepareBrowserTask(client, orgId, supplierId, purchaseId, payload = {}) {
  const parsedPurchaseId = purchaseId === null || purchaseId === undefined ? null : z.string().uuid().parse(purchaseId);
  const extras = z.record(z.string(), z.unknown()).default({}).parse(payload ?? {});
  const supplier = await assertSupplierBelongsToOrg(client, orgId, supplierId);
  let purchase = null;
  if (parsedPurchaseId) {
    const { rows: [row] } = await client.query(
      "SELECT id, order_id, supplier_id, supplier_order_ref, status, cost_minor, currency FROM supplier_purchases WHERE id = $1 AND supplier_id = $2",
      [parsedPurchaseId, supplierId],
    );
    if (!row) throw fallbackError("supplier_purchase_not_found", "no such purchase for this supplier");
    purchase = row;
  }
  const core = purchase
    ? {
        purchase_id: purchase.id,
        order_id: purchase.order_id,
        supplier_id: supplier.id,
        supplier_name: supplier.name,
        supplier_order_ref: purchase.supplier_order_ref,
        purchase_status: purchase.status,
        cost_minor: purchase.cost_minor,
        currency: purchase.currency,
      }
    : { supplier_id: supplier.id, supplier_name: supplier.name, purchase_id: null };
  const { rows: [task] } = await client.query(
    `INSERT INTO supplier_browser_tasks (org_id, supplier_id, purchase_id, payload, status)
     VALUES ($1, $2, $3, $4::jsonb, 'prepared') RETURNING *`,
    [orgId, supplierId, parsedPurchaseId, JSON.stringify({ ...extras, ...core })],
  );
  return task;
}

/**
 * Approve a prepared browser task. Creates the ai-manager approval
 * (via requestApproval) when the task has none yet and links it;
 * then requires that approval row to be approved.
 *
 * The first call (no approval yet) creates + links the approval
 * and RETURNS { task, approvalId, needsApproval: true } — it does
 * NOT throw, because throwing would roll back the approval it
 * just created under a transactional caller. Once an approval
 * exists (linked, or passed in as `approvalId`) and it is not
 * approved yet, the call THROWS browser_task_needs_approval
 * (with .approvalId attached) — the approval row itself was
 * created in an earlier, already-committed step, so it survives.
 * The task walks prepared -> approved only once its linked
 * approval is approved. There is no second approval path.
 */
export async function approveBrowserTask(client, orgId, taskId, actorRef, approvalId = null) {
  const parsedTaskId = z.string().uuid().parse(taskId);
  const parsedApprovalId = approvalId === null || approvalId === undefined ? null : z.string().uuid().parse(approvalId);
  const { rows: [task] } = await client.query(
    "SELECT * FROM supplier_browser_tasks WHERE id = $1 AND org_id = $2",
    [parsedTaskId, orgId],
  );
  if (!task) throw fallbackError("browser_task_not_found", "no such browser task for this org");
  if (task.status === "approved") return { task, approvalId: task.approval_id, needsApproval: false };
  if (task.status !== "prepared") {
    throw fallbackError("browser_task_not_prepared", `only a prepared browser task can be approved (status is ${task.status})`);
  }
  let approvalRowId = task.approval_id ?? parsedApprovalId;
  if (parsedApprovalId) {
    await client.query("UPDATE supplier_browser_tasks SET approval_id = $1 WHERE id = $2", [parsedApprovalId, parsedTaskId]);
  } else if (!approvalRowId) {
    const approval = await requestApproval(client, orgId, {
      action: "supplier_browser_task_execute",
      risk: "high",
      summary: `Human browser execution for supplier task ${task.id} (supplier ${task.supplier_id}, purchase ${task.purchase_id ?? "none"}) — the owner executes the steps in their own browser; nothing runs by machine.`,
    });
    approvalRowId = approval.id;
    await client.query("UPDATE supplier_browser_tasks SET approval_id = $1 WHERE id = $2", [approvalRowId, parsedTaskId]);
    const { rows: [linked] } = await client.query("SELECT * FROM supplier_browser_tasks WHERE id = $1", [parsedTaskId]);
    return { task: linked, approvalId: approvalRowId, needsApproval: true };
  }
  const { rows: [approval] } = await client.query(
    "SELECT id, status FROM ai_approvals WHERE id = $1 AND org_id = $2",
    [approvalRowId, orgId],
  );
  if (!approval) throw fallbackError("browser_task_approval_required", "no such approval row for this org");
  if (approval.status !== "approved") {
    const error = fallbackError(
      "browser_task_needs_approval",
      `the linked approval is not approved yet (status is ${approval.status}) — approve it, then call approveBrowserTask again`,
    );
    error.approvalId = approval.id;
    throw error;
  }
  await walkMachine(client, "supplier_browser_tasks", "supplier_browser_tasks", parsedTaskId, "approved");
  const { rows: [updated] } = await client.query(
    "UPDATE supplier_browser_tasks SET actor_ref = $1, updated_at = now() WHERE id = $2 RETURNING *",
    [actorRef ?? null, parsedTaskId],
  );
  return { task: updated, approvalId: approval.id, needsApproval: false };
}

/**
 * Record that the human executed the task in their own browser.
 * This records a human act — it does not execute anything.
 */
export async function markBrowserTaskExecuted(client, orgId, taskId, actorRef) {
  const parsedTaskId = z.string().uuid().parse(taskId);
  const { rows: [task] } = await client.query(
    "SELECT * FROM supplier_browser_tasks WHERE id = $1 AND org_id = $2",
    [parsedTaskId, orgId],
  );
  if (!task) throw fallbackError("browser_task_not_found", "no such browser task for this org");
  if (task.status !== "approved") {
    throw fallbackError("browser_task_not_approved", `only an approved browser task can be marked executed (status is ${task.status})`);
  }
  await walkMachine(client, "supplier_browser_tasks", "supplier_browser_tasks", parsedTaskId, "executed_manually");
  const { rows: [updated] } = await client.query(
    "UPDATE supplier_browser_tasks SET actor_ref = $1, updated_at = now() WHERE id = $2 RETURNING *",
    [actorRef ?? null, parsedTaskId],
  );
  return updated;
}

/**
 * Confirm a browser task. HUMAN confirmation only: actorRef must
 * be a non-empty human ref — 'system' (or a missing ref) is
 * refused with browser_task_confirm_needs_human.
 */
export async function confirmBrowserTask(client, orgId, taskId, actorRef, note = null) {
  const parsedTaskId = z.string().uuid().parse(taskId);
  if (typeof actorRef !== "string" || actorRef.trim() === "" || actorRef.trim() === "system") {
    throw fallbackError(
      "browser_task_confirm_needs_human",
      "confirming a browser task requires a human actor ref — 'system' cannot confirm",
    );
  }
  const { rows: [task] } = await client.query(
    "SELECT * FROM supplier_browser_tasks WHERE id = $1 AND org_id = $2",
    [parsedTaskId, orgId],
  );
  if (!task) throw fallbackError("browser_task_not_found", "no such browser task for this org");
  if (task.status !== "executed_manually") {
    throw fallbackError("browser_task_not_executed", `only an executed browser task can be confirmed (status is ${task.status})`);
  }
  await walkMachine(client, "supplier_browser_tasks", "supplier_browser_tasks", parsedTaskId, "confirmed");
  const { rows: [updated] } = await client.query(
    "UPDATE supplier_browser_tasks SET actor_ref = $1, note = $2, updated_at = now() WHERE id = $3 RETURNING *",
    [actorRef, note, parsedTaskId],
  );
  return updated;
}

/** Fail a browser task with a named reason (incl. captcha_blocked, otp_required, tos_blocked). */
export async function failBrowserTask(client, orgId, taskId, actorRef, reason) {
  const parsedTaskId = z.string().uuid().parse(taskId);
  const parsedReason = z.enum(BROWSER_TASK_FAILURE_REASONS).parse(reason);
  const { rows: [task] } = await client.query(
    "SELECT * FROM supplier_browser_tasks WHERE id = $1 AND org_id = $2",
    [parsedTaskId, orgId],
  );
  if (!task) throw fallbackError("browser_task_not_found", "no such browser task for this org");
  if (!["prepared", "approved", "executed_manually"].includes(task.status)) {
    throw fallbackError("browser_task_not_failable", `a ${task.status} browser task cannot fail (it is already ${task.status})`);
  }
  await client.query(
    "UPDATE supplier_browser_tasks SET reason = $1, actor_ref = $2 WHERE id = $3",
    [parsedReason, actorRef ?? null, parsedTaskId],
  );
  await walkMachine(client, "supplier_browser_tasks", "supplier_browser_tasks", parsedTaskId, "failed");
  const { rows: [updated] } = await client.query("SELECT * FROM supplier_browser_tasks WHERE id = $1", [parsedTaskId]);
  return updated;
}

// ---- 5. Internal API: observation only ----

/**
 * Log an observed internal (undocumented) supplier endpoint.
 * Observation only — nothing here calls the endpoint, and nothing
 * in this path touches money or live orders.
 */
export async function recordInternalEndpoint(client, orgId, supplierId, method, urlPattern, notes = null) {
  const parsedMethod = z.enum(["GET", "POST", "PUT", "DELETE"]).parse(method);
  const parsedPattern = z.string().trim().min(1).max(2000).parse(urlPattern);
  await assertSupplierBelongsToOrg(client, orgId, supplierId);
  const { rows: [row] } = await client.query(
    `INSERT INTO supplier_internal_endpoints (org_id, supplier_id, method, url_pattern, verification_status, notes)
     VALUES ($1, $2, $3, $4, 'unverified', $5) RETURNING *`,
    [orgId, supplierId, parsedMethod, parsedPattern, notes],
  );
  return row;
}

/**
 * Execution of an internal endpoint is ALWAYS refused. The
 * refusal itself is the tested behaviour: internal endpoints are
 * observed, never called.
 */
export function executeInternalEndpoint() {
  throw fallbackError(
    "internal_api_execution_refused",
    "internal API endpoints are observed only — execution is refused by design (no automated ordering, no live calls)",
  );
}

// ---- 6. Partner API requests ----

function buildPartnerApiDraftEmail({ supplierName, adapter, contact }) {
  return [
    `Subject: API access request — ${supplierName} integration`,
    "",
    `Hello ${supplierName} team,`,
    "",
    `We operate an online store and would like to integrate with ${supplierName} (${adapter}) through an official API, so our product catalogue and orders can be managed programmatically.`,
    "",
    "Could you please share:",
    `- whether a partner or seller API is available for ${supplierName},`,
    "- the API documentation and any sandbox access, and",
    "- the steps to obtain production API credentials?",
    "",
    `Our contact for this request is ${contact}.`,
    "",
    "This request was drafted by our supplier-integration panel; no credentials have been shared with you.",
    "",
    "Thank you,",
  ].join("\n");
}

/**
 * Create a partner API-access request. The draft email is
 * generated from a template with REAL supplier facts filled in
 * (supplier name, adapter, what integration is requested,
 * contact). Status 'draft'.
 */
export async function createApiRequest(client, orgId, supplierId, contact) {
  const parsedContact = z.string().trim().min(1).max(320).parse(contact);
  const supplier = await assertSupplierBelongsToOrg(client, orgId, supplierId);
  const draftEmail = buildPartnerApiDraftEmail({
    supplierName: supplier.name,
    adapter: supplier.adapter,
    contact: parsedContact,
  });
  const { rows: [request] } = await client.query(
    `INSERT INTO partner_api_requests (org_id, supplier_id, contact, status, draft_email)
     VALUES ($1, $2, $3, 'draft', $4) RETURNING *`,
    [orgId, supplierId, parsedContact, draftEmail],
  );
  return { request, draftEmail };
}

/**
 * Mark a drafted API request sent (sent_at stamped). This records
 * the send — it does NOT itself deliver email; the draft is handed
 * to the owner to send, so no delivery is ever fabricated.
 */
export async function sendApiRequest(client, orgId, requestId, actorRef) {
  const parsedRequestId = z.string().uuid().parse(requestId);
  const { rows: [request] } = await client.query(
    "SELECT * FROM partner_api_requests WHERE id = $1 AND org_id = $2",
    [parsedRequestId, orgId],
  );
  if (!request) throw fallbackError("api_request_not_found", "no such API request for this org");
  if (request.status !== "draft") {
    throw fallbackError("api_request_not_draft", `only a draft API request can be sent (status is ${request.status})`);
  }
  await walkMachine(client, "partner_api_requests", "partner_api_requests", parsedRequestId, "sent");
  const { rows: [updated] } = await client.query(
    "UPDATE partner_api_requests SET sent_at = now(), updated_at = now() WHERE id = $1 RETURNING *",
    [parsedRequestId],
  );
  return updated;
}

/**
 * Resolve a sent/waiting API request. Outcome 'granted' REQUIRES
 * a vault:// ref — otherwise it throws
 * api_request_granted_needs_vault_ref. The VALUE is never stored,
 * only the ref.
 */
export async function resolveApiRequest(client, orgId, requestId, outcome, vaultRef = null, notes = null) {
  const parsedRequestId = z.string().uuid().parse(requestId);
  const parsedOutcome = z.enum(API_REQUEST_OUTCOMES).parse(outcome);
  if (parsedOutcome === "granted") {
    requireVaultRef(
      vaultRef,
      "api_request_granted_needs_vault_ref",
      "a granted API request needs a vault:// ref for the credentials — the value itself is never stored",
    );
  } else if (vaultRef !== null && vaultRef !== undefined) {
    requireVaultRef(vaultRef, "api_request_granted_needs_vault_ref", "vault_ref must be a vault:// ref — a plaintext credential is never stored");
  }
  const { rows: [request] } = await client.query(
    "SELECT * FROM partner_api_requests WHERE id = $1 AND org_id = $2",
    [parsedRequestId, orgId],
  );
  if (!request) throw fallbackError("api_request_not_found", "no such API request for this org");
  if (!["sent", "waiting"].includes(request.status)) {
    throw fallbackError("api_request_not_resolvable", `only a sent or waiting API request can be resolved (status is ${request.status})`);
  }
  await walkMachine(client, "partner_api_requests", "partner_api_requests", parsedRequestId, parsedOutcome);
  const { rows: [updated] } = await client.query(
    "UPDATE partner_api_requests SET vault_ref = $1, reply_notes = $2, updated_at = now() WHERE id = $3 RETURNING *",
    [parsedOutcome === "granted" ? vaultRef : null, notes, parsedRequestId],
  );
  return updated;
}
