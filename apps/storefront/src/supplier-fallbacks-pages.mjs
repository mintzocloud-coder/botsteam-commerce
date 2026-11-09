// @botsteam-commerce/storefront — Wave 0073 (Builder B):
// No-API Supplier Fallback Kit admin hub + per-supplier detail page.
//
// A supplier with no public API still needs five working paths
// into the panel, all human-gated, none automatic:
//   1. CSV — paste a CSV, dry-run validation, then commit; order export download.
//   2. Feed & webhook — configure a feed URL / webhook endpoint (vault:// secret refs only).
//   3. Browser-assisted tasks — a human does the step in a browser; the panel only
//      prepares / approves / marks executed / confirms / fails. There is NO
//      auto-execute option anywhere on this page, by design.
//   4. Internal API endpoints — OBSERVATION ONLY, labelled EXPERIMENTAL everywhere
//      it renders. Recording an observed endpoint never executes it; the engine's
//      execute path always throws internal_api_execution_refused and this page
//      never calls it.
//   5. API requests — draft (with real supplier facts) / send / resolve; a
//      "granted" resolution requires a vault:// credential ref, never a secret.
//
// Engine (Builder A, packages/commerce-core/src/supplier-fallbacks.mjs):
//   FALLBACK_KINDS, FALLBACK_STATUSES, FEED_KINDS
//   registerFallback(client, orgId, supplierId, kind, config)
//   setFallbackStatus(client, orgId, fallbackId, status, actorRef)
//   getFallbacksForSupplier(client, orgId, supplierId)
//   validateCsvImport(client, orgId, supplierId, rows) -> {valid, validCount, errors:[{row, reason}], planned}
//   commitCsvImport(client, orgId, supplierId, rows, importId = null) -> {created, updated, skipped, importId, status, errors}
//     (importId must be null or an existing DRAFT import row — a random UUID is refused with csv_import_not_found)
//   exportSupplierOrders(client, orgId, supplierId) -> {csv, hash, count, exportId}
//   registerSupplierFeed(client, orgId, supplierId, feedUrl, kind) — kind in rss/atom/json/sitemap
//   listSupplierFeeds(client, orgId, supplierId)
//   refreshSupplierFeed(client, orgId, feedId, fetchFn); runSupplierFeedRefresh(client, orgId)
//   registerWebhookConfig(client, orgId, supplierId, {slug, secretRef, signatureScheme}) — signatureScheme in hmac-sha256/none
//   receiveSupplierWebhook(client, orgId, configId, headers, rawBody)
//   prepareBrowserTask(client, orgId, supplierId, purchaseId, payload) — reads the REAL supplier_purchases row
//   approveBrowserTask(client, orgId, taskId, actorRef, approvalId = null)
//     — first call creates/links the ai-manager approval and
//       RETURNS {task, approvalId, needsApproval:true}; a later
//       call with the approval linked and still pending THROWS
//       browser_task_needs_approval (with .approvalId); once the
//       approval is approved it walks prepared -> approved.
//   markBrowserTaskExecuted(client, orgId, taskId, actorRef) — -> executed_manually
//   confirmBrowserTask(client, orgId, taskId, actorRef, note) — human actorRef only, status must be executed_manually
//   failBrowserTask(client, orgId, taskId, actorRef, reason) — reason in BROWSER_TASK_FAILURE_REASONS
//   recordInternalEndpoint(client, orgId, supplierId, method, urlPattern, notes)
//   executeInternalEndpoint() — always throws internal_api_execution_refused
//   createApiRequest(client, orgId, supplierId, contact) — contact is a STRING, -> {request, draftEmail}
//   sendApiRequest(client, orgId, requestId, actorRef)
//   resolveApiRequest(client, orgId, requestId, outcome, vaultRef, notes) — granted REQUIRES a vault:// ref
//
// The engine exposes NO list functions for browser tasks, internal
// endpoints, API requests, CSV imports, feeds' runs or webhook
// events, so the record-keeping reads on this page are direct SQL
// against the migration-0073 tables (the Wave 0072 WhatsApp
// precedent: "direct SQL against the design-note schema"). Feeds
// use the engine's listSupplierFeeds. Configuring a feed, a
// webhook, a browser task, an internal endpoint or an API request
// ALSO upserts the supplier_fallbacks registry row for that kind,
// so the hub's per-path statuses stay truthful (the engine's
// specialist functions do not touch the registry themselves).
//
// The engine is loaded lazily (dynamic import), exactly like the
// Wave 0072 WhatsApp page: while Builder A's module has not landed,
// the pages render an honest "engine not installed yet" state and
// every write fails closed with the named code
// supplier_fallbacks_engine_unavailable instead of breaking the
// admin. Engine reads that hit a missing table (migration 0073 not
// applied yet) render as "tables not installed yet", never as zero.
//
// INTEGRATOR WIRING (admin.mjs — this file changes neither the
// shell nor the router; the wiring is small additions there):
//   import { fallbacksHubPage, fallbackDetailPage, fallbackOrdersExportRoute,
//     fallbackCsvRoute, fallbackFeedRoute, fallbackWebhookRoute,
//     fallbackBrowserTaskCreateRoute, fallbackBrowserTaskActionRoute,
//     fallbackInternalEndpointRoute, fallbackApiRequestDraftRoute,
//     fallbackApiRequestSendRoute, fallbackApiRequestResolveRoute } from "./supplier-fallbacks-pages.mjs";
//   // ADMIN_NAV (Operations group):
//   //   { href: "/admin/suppliers/fallbacks", label: "Supplier Fallbacks" }
//   // handleAdmin GET:
//   //   /admin/suppliers/fallbacks            -> fallbacksHubPage
//   //   /admin/suppliers/:id/fallbacks        -> fallbackDetailPage
//   //   /admin/suppliers/:id/fallbacks/orders.csv -> fallbackOrdersExportRoute
//   // handleAdmin POST (CSRF is checked in handleAdmin before dispatch):
//   //   /admin/suppliers/:id/fallbacks/csv                  -> fallbackCsvRoute
//   //   /admin/suppliers/:id/fallbacks/feed                 -> fallbackFeedRoute
//   //   /admin/suppliers/:id/fallbacks/webhook              -> fallbackWebhookRoute
//   //   /admin/suppliers/:id/fallbacks/browser-tasks        -> fallbackBrowserTaskCreateRoute
//   //   /admin/suppliers/:id/fallbacks/browser-tasks/:taskId/(approve|executed|confirm|fail)
//   //                                                        -> fallbackBrowserTaskActionRoute
//   //   /admin/suppliers/:id/fallbacks/internal-endpoints   -> fallbackInternalEndpointRoute
//   //   /admin/suppliers/:id/fallbacks/api-requests/draft   -> fallbackApiRequestDraftRoute
//   //   /admin/suppliers/:id/fallbacks/api-requests/:requestId/send    -> fallbackApiRequestSendRoute
//   //   /admin/suppliers/:id/fallbacks/api-requests/:requestId/resolve -> fallbackApiRequestResolveRoute
//
// Permission: suppliers.fallbacks.manage (RBAC_PERMISSIONS, rbac.mjs).
// Owners always pass; a non-owner member without the permission gets a
// 403 on every GET and POST. Every write is audited via writeAdminAudit.
// No secret value is ever rendered or stored: webhook secrets and
// granted-API-request credentials are vault:// refs only; a plaintext
// value in those fields is refused with a named error.
//
// CSV upload is pasted text in a textarea, not a multipart file: the
// storefront only wires multipart for /admin/imports/upload, and this
// wave does not invent a second multipart parser.

import { escapeHtml } from "./render.mjs";
import {
  renderAdminPage,
  getOrgName,
  table,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
import { listSuppliers, parseCsv } from "@botsteam-commerce/commerce-core";

export const FALLBACKS_PERMISSION = "suppliers.fallbacks.manage";

// The five paths the hub and the detail page render, in display order.
// FALLBACK_KINDS has six kinds: feed and webhook share one section.
export const FALLBACK_PATHS = [
  { key: "csv", label: "CSV import / export", kinds: ["csv"] },
  { key: "feed", label: "Feed & webhook", kinds: ["feed", "webhook"] },
  { key: "browser_assisted", label: "Browser-assisted tasks", kinds: ["browser_assisted"] },
  { key: "internal_api", label: "Internal API endpoints (EXPERIMENTAL)", kinds: ["internal_api"] },
  { key: "api_request", label: "API access requests", kinds: ["api_request"] },
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fallbackError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Load Builder A's engine if it has landed; fail closed otherwise. */
let fallbacksEngine = null;
async function loadFallbacksEngine() {
  if (fallbacksEngine) return fallbacksEngine;
  try {
    fallbacksEngine = await import("../../../packages/commerce-core/src/supplier-fallbacks.mjs");
  } catch {
    throw fallbackError(
      "supplier_fallbacks_engine_unavailable",
      "The supplier fallback engine is not installed yet (Wave 0073 Builder A has not landed supplier-fallbacks.mjs) — nothing was configured.",
    );
  }
  return fallbacksEngine;
}

/** A fallback table that does not exist yet (migration 0073 not applied) reads as unavailable, never 500. */
function isMissingTable(err) {
  return err?.code === "42P01";
}

function tablesUnavailableError() {
  return fallbackError(
    "supplier_fallbacks_tables_unavailable",
    "The supplier fallback tables are not installed yet (migration 0073 has not landed) — nothing was configured.",
  );
}

function isVaultRef(value) {
  return typeof value === "string" && value.startsWith("vault://") && value.length > "vault://".length;
}

function fmtDate(value) {
  if (!value) return "unknown";
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? "unknown" : d.toISOString().slice(0, 10);
}

/**
 * Normalize whatever getFallbacksForSupplier returns into
 * { fallbacks: [...], browserTasks, internalEndpoints, apiRequests, lastImport }.
 * The contract names the function but not its row shape, so every field
 * is read defensively; an absent collection reads as unknown (null),
 * never as an empty list passed off as "none".
 */
function normalizeFallbackData(raw) {
  const out = { fallbacks: [], browserTasks: null, internalEndpoints: null, apiRequests: null, lastImport: null, feeds: null, webhookConfigs: null, webhookEvents: null, lastExport: null };
  if (Array.isArray(raw)) {
    out.fallbacks = raw;
    return out;
  }
  if (raw && typeof raw === "object") {
    const list = raw.fallbacks ?? raw.rows ?? raw.records ?? [];
    out.fallbacks = Array.isArray(list) ? list : [];
  }
  return out;
}

function fallbackByKind(fallbacks, kind) {
  return (fallbacks ?? []).find((f) => (f.kind ?? f.fallback_kind) === kind) ?? null;
}

function fallbackStatus(row) {
  if (!row) return "not_available";
  return row.status ?? "unknown";
}

function fallbackConfig(row) {
  if (!row) return {};
  const config = row.config ?? row.configuration ?? {};
  return config && typeof config === "object" ? config : {};
}

/**
 * Load one supplier's fallback data. Never throws for a missing
 * engine or missing tables: it reports the state so the page can
 * render it honestly. Throws only for a supplier that does not
 * exist in this org (the caller turns that into a 404).
 */
async function loadSupplierFallbacks(client, orgId, supplierId) {
  const suppliers = await listSuppliers(client, orgId);
  const supplier = suppliers.find((s) => String(s.id) === String(supplierId));
  if (!supplier) return { supplier: null };
  let engine = null;
  let engineError = null;
  try {
    engine = await loadFallbacksEngine();
  } catch (err) {
    engineError = err;
  }
  if (!engine) return { supplier, engine: null, engineError, data: normalizeFallbackData(null), tablesMissing: false };
  let data = normalizeFallbackData(null);
  let tablesMissing = false;
  try {
    data = normalizeFallbackData(await engine.getFallbacksForSupplier(client, orgId, supplierId));
  } catch (err) {
    if (isMissingTable(err)) {
      tablesMissing = true;
    } else if (err?.code === "supplier_not_found") {
      return { supplier: null };
    } else {
      throw err;
    }
  }
  // Record-keeping reads: the engine exposes no list functions for
  // tasks, endpoints, requests, imports or webhook events, so these
  // are direct SQL against the migration-0073 tables (verified
  // column names; the Wave 0072 WhatsApp precedent). Feeds use the
  // engine's listSupplierFeeds. A missing table (42P01) marks the
  // whole detail load tables-missing; anything still absent stays
  // unknown — never rendered as empty.
  if (!tablesMissing) {
    try {
      data.feeds = await engine.listSupplierFeeds(client, orgId, supplierId);
      const { rows: tasks } = await client.query(
        `SELECT id, purchase_id, status, approval_id, actor_ref, reason, note, created_at, updated_at
           FROM supplier_browser_tasks WHERE org_id = $1 AND supplier_id = $2 ORDER BY created_at DESC LIMIT 50`,
        [orgId, supplierId],
      );
      data.browserTasks = tasks;
      const { rows: endpoints } = await client.query(
        `SELECT id, method, url_pattern, verification_status, notes, observed_at, created_at
           FROM supplier_internal_endpoints WHERE org_id = $1 AND supplier_id = $2 ORDER BY observed_at DESC LIMIT 50`,
        [orgId, supplierId],
      );
      data.internalEndpoints = endpoints;
      const { rows: requests } = await client.query(
        `SELECT id, contact, status, draft_email, sent_at, vault_ref, reply_notes, created_at, updated_at
           FROM partner_api_requests WHERE org_id = $1 AND supplier_id = $2 ORDER BY created_at DESC LIMIT 50`,
        [orgId, supplierId],
      );
      data.apiRequests = requests;
      const { rows: imports } = await client.query(
        `SELECT id, status, total_rows, valid_rows, error_rows, error_report, created_at
           FROM supplier_csv_imports WHERE org_id = $1 AND supplier_id = $2 ORDER BY created_at DESC LIMIT 1`,
        [orgId, supplierId],
      );
      data.lastImport = imports[0] ?? null;
      const { rows: configs } = await client.query(
        `SELECT id, slug, secret_ref, signature_scheme, status, created_at
           FROM supplier_webhook_configs WHERE org_id = $1 AND supplier_id = $2 ORDER BY created_at`,
        [orgId, supplierId],
      );
      data.webhookConfigs = configs;
      const { rows: events } = await client.query(
        `SELECT e.event_type, e.status, e.reason, e.created_at
           FROM supplier_webhook_events e JOIN supplier_webhook_configs c ON c.id = e.config_id
          WHERE e.org_id = $1 AND c.supplier_id = $2 ORDER BY e.created_at DESC LIMIT 20`,
        [orgId, supplierId],
      );
      data.webhookEvents = events;
      const { rows: exports } = await client.query(
        `SELECT row_count, content_hash, created_at
           FROM supplier_order_exports WHERE org_id = $1 AND supplier_id = $2 ORDER BY created_at DESC LIMIT 1`,
        [orgId, supplierId],
      );
      data.lastExport = exports[0] ?? null;
    } catch (err) {
      if (isMissingTable(err)) {
        tablesMissing = true;
        data = normalizeFallbackData(data.fallbacks);
      } else {
        throw err;
      }
    }
  }
  return { supplier, engine, engineError, data, tablesMissing };
}

function statusCell(row, missingLabel = "not configured") {
  if (!row) return missingLabel;
  const status = fallbackStatus(row);
  const updated = row.updated_at ?? row.updatedAt ?? null;
  return `${escapeHtml(status)}${updated ? ` (updated ${escapeHtml(fmtDate(updated))})` : ""}`;
}

function nextActionFor(data) {
  const kinds = ["csv", "feed", "webhook", "browser_assisted", "internal_api", "api_request"];
  const labels = {
    csv: "paste a CSV to validate an import",
    feed: "configure a feed URL",
    webhook: "configure a webhook endpoint",
    browser_assisted: "prepare a browser task from a purchase",
    internal_api: "log an observed internal endpoint (EXPERIMENTAL)",
    api_request: "draft an API access request",
  };
  for (const kind of kinds) {
    const row = fallbackByKind(data.fallbacks, kind);
    if (!row || fallbackStatus(row) === "not_available") return labels[kind];
  }
  return "all five paths have a configured fallback — review statuses below";
}

/** GET /admin/suppliers/fallbacks — one row per supplier, five paths per row. */
export async function fallbacksHubPage(client, orgId, url, { memberId = null } = {}, error = null, note = null) {
  const denied = await denyWithoutPermission(client, orgId, memberId, FALLBACKS_PERMISSION);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const suppliers = await listSuppliers(client, orgId);
  let engine = null;
  let engineError = null;
  try {
    engine = await loadFallbacksEngine();
  } catch (err) {
    engineError = err;
  }
  const rows = [];
  for (const supplier of suppliers) {
    let data = normalizeFallbackData(null);
    let state = "unknown";
    if (engine) {
      try {
        data = normalizeFallbackData(await engine.getFallbacksForSupplier(client, orgId, supplier.id));
        state = "ready";
      } catch (err) {
        state = isMissingTable(err) ? "tables_missing" : "unknown";
      }
    }
    const cells = FALLBACK_PATHS.map((path) => {
      const present = path.kinds.map((k) => fallbackByKind(data.fallbacks, k)).filter(Boolean);
      if (state === "tables_missing") return "unknown — tables not installed";
      if (!engine) return "unknown — engine not installed";
      if (present.length === 0) return "not configured";
      return present.map((row) => `${row.kind ?? ""} ${fallbackStatus(row)}`.trim()).join("; ");
    });
    const next = !engine
      ? "engine not installed yet"
      : state === "tables_missing"
        ? "migration 0073 has not landed yet"
        : nextActionFor(data);
    rows.push([
      escapeHtml(supplier.name),
      escapeHtml(supplier.adapter),
      ...cells.map((c) => escapeHtml(c)),
      escapeHtml(next),
      `<a href="/admin/suppliers/${supplier.id}/fallbacks">Fallbacks</a>`,
    ]);
  }
  const banner = engineError
    ? `<p><strong>Supplier fallback engine not installed yet</strong> — ${escapeHtml(engineError.message)} Statuses below are unknown, not zero.</p>`
    : "";
  const body = `
${error ? `<p><strong>Error:</strong> ${escapeHtml(error)}</p>` : ""}
${note ? `<p>${escapeHtml(note)}</p>` : ""}
${banner}
<p><a href="/admin/suppliers">← Suppliers</a></p>
<p class="muted">A supplier with no public API still needs five working paths into the panel. Browser tasks are human-executed — the panel never auto-executes them. Internal API endpoints are observation-only and labelled EXPERIMENTAL. No secret is ever stored here: webhook secrets and granted API credentials are vault:// refs only.</p>
${suppliers.length === 0 ? "<p>No suppliers yet — register one first.</p>" : table(
  ["Supplier", "Adapter", "CSV", "Feed & webhook", "Browser tasks", "Internal API (EXPERIMENTAL)", "API requests", "Next action", ""],
  rows,
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Supplier Fallbacks", body }) };
}

function renderCsvSection({ supplier, data, csvReport = null, csvText = "" }) {
  const csv = fallbackByKind(data.fallbacks, "csv");
  const last = data.lastImport;
  const lastLine = last
    ? `Last import: ${escapeHtml(String(last.status ?? "unknown"))} — ${escapeHtml(String(last.total_rows ?? "?"))} rows, ${escapeHtml(String(last.valid_rows ?? "?"))} valid, ${escapeHtml(String(last.error_rows ?? "?"))} errors (${escapeHtml(fmtDate(last.created_at))}).`
    : "Last import: unknown — no import recorded yet.";
  const lastExport = data.lastExport;
  const exportLine = lastExport
    ? `Last order export: ${escapeHtml(String(lastExport.row_count ?? "?"))} rows, sha256 ${escapeHtml(String(lastExport.content_hash ?? "unknown").slice(0, 16))}… (${escapeHtml(fmtDate(lastExport.created_at))}).`
    : "Last order export: unknown — no export recorded yet.";
  const report = csvReport
    ? `<h4>Validation report</h4>
<p>${csvReport.valid ? "Valid — all rows passed validation." : `${csvReport.errors.length} row(s) failed validation.`}</p>
${csvReport.errors.length > 0 ? table(
    ["Row", "Reason"],
    csvReport.errors.map((e) => [escapeHtml(String(e.row ?? "?")), escapeHtml(String(e.reason ?? "unknown"))]),
  ) : ""}
${csvReport.valid ? `<form method="post" action="/admin/suppliers/${supplier.id}/fallbacks/csv"><input type="hidden" name="confirm" value="1"><input type="hidden" name="csv_text" value="${escapeHtml(csvText)}"><button type="submit">Commit this import</button></form>` : ""}`
    : "";
  return `<h3>CSV import / export</h3>
<p>Status: ${statusCell(csv)}</p>
<p>${lastLine}</p>
<p>${exportLine}</p>
<p><a href="/admin/suppliers/${supplier.id}/fallbacks/orders.csv">Download supplier orders as CSV</a> (pending purchases only — draft/placed — generated from real rows; a hash is recorded for verification).</p>
<form method="post" action="/admin/suppliers/${supplier.id}/fallbacks/csv">
  <label>Paste CSV (header row + data rows) <textarea name="csv_text" rows="8" cols="80" required>${escapeHtml(csvText)}</textarea></label>
  <p class="muted">Columns: supplier_sku, title (required) — plus cost_minor, currency, variant_sku, is_primary, moq, lead_time_days, stock_status. An offer row needs variant_sku + cost_minor + currency together.</p>
  <button type="submit">Validate (dry run)</button>
</form>
<p class="muted">Validation runs first and never writes. Committing only happens from the validation report, with the same text.</p>
${report}`;
}

function renderFeedSection({ supplier, data }) {
  const feed = fallbackByKind(data.fallbacks, "feed");
  const webhook = fallbackByKind(data.fallbacks, "webhook");
  const feeds = data.feeds;
  const feedsHtml = feeds === null
    ? "<p>Feeds: unknown — the engine does not expose a feed list yet.</p>"
    : feeds.length === 0
      ? "<p>No feeds configured yet.</p>"
      : table(
        ["Feed URL", "Kind", "Status", "Last refresh", "Last error"],
        feeds.map((f) => [
          escapeHtml(String(f.feed_url ?? f.feedUrl ?? "unknown")),
          escapeHtml(String(f.kind ?? "unknown")),
          escapeHtml(String(f.status ?? "unknown")),
          f.last_fetched_at ? `${escapeHtml(String(f.last_status ?? "unknown"))} ${escapeHtml(fmtDate(f.last_fetched_at))}` : "unknown — never refreshed",
          escapeHtml(String(f.last_error ?? "—")),
        ]),
      );
  const configs = data.webhookConfigs;
  const configsHtml = configs === null
    ? "<p>Webhook configs: unknown — no configs recorded yet.</p>"
    : configs.length === 0
      ? "<p>No webhook configs yet.</p>"
      : table(
        ["Slug", "Signature scheme", "Secret ref", "Status"],
        configs.map((c) => [
          escapeHtml(String(c.slug ?? "unknown")),
          escapeHtml(String(c.signature_scheme ?? "unknown")),
          escapeHtml(String(c.secret_ref ?? "not set")),
          escapeHtml(String(c.status ?? "unknown")),
        ]),
      );
  const events = data.webhookEvents;
  const eventsHtml = events === null
    ? "<p>Webhook events: unknown — no events recorded yet.</p>"
    : events.length === 0
      ? "<p>No webhook events received yet.</p>"
      : table(
        ["Event type", "Status", "Reason", "Received"],
        events.map((e) => [
          escapeHtml(String(e.event_type ?? "unknown")),
          escapeHtml(String(e.status ?? "unknown")),
          escapeHtml(String(e.reason ?? "—")),
          escapeHtml(fmtDate(e.created_at)),
        ]),
      );
  return `<h3>Feed &amp; webhook</h3>
<p>Feed status: ${statusCell(feed)}</p>
${feedsHtml}
<form method="post" action="/admin/suppliers/${supplier.id}/fallbacks/feed">
  <label>Feed URL <input name="url" size="50" value="" placeholder="https://supplier.example.test/feed.xml" required></label>
  <label>Feed kind <select name="kind"><option value="rss">rss</option><option value="atom">atom</option><option value="json">json</option><option value="sitemap">sitemap</option></select></label>
  <button type="submit">Configure feed</button>
</form>
<p class="muted">Scheduled refreshes run from the scheduler job (supplier_feed_refresh); this page configures the feed, it does not fetch it live. A failed refresh never deletes anything — stale rows are counted, not removed.</p>
<p>Webhook status: ${statusCell(webhook)}</p>
${configsHtml}
${eventsHtml}
<form method="post" action="/admin/suppliers/${supplier.id}/fallbacks/webhook">
  <label>Slug <input name="slug" value="" placeholder="supplier-orders" required></label>
  <label>Signature scheme <select name="signature_scheme"><option value="hmac-sha256">hmac-sha256</option><option value="none">none</option></select></label>
  <label>Secret ref (vault:// only — plaintext is refused) <input name="secret_ref" size="40" value="" placeholder="vault://suppliers/webhook-secret"></label>
  <button type="submit">Configure webhook</button>
</form>
<p class="muted">Events store a payload hash, never the raw payload. A secret-bearing config verifies the HMAC signature when the secret can be resolved.</p>`;
}

function taskStatus(task) {
  return task.status ?? "unknown";
}

function renderBrowserSection({ supplier, data }) {
  const browser = fallbackByKind(data.fallbacks, "browser_assisted");
  const tasks = data.browserTasks;
  const failReasons = ["captcha_blocked", "otp_required", "tos_blocked", "supplier_unavailable", "human_cancelled", "other"];
  const queue = tasks === null
    ? "<p>Task queue: unknown — no browser tasks recorded yet.</p>"
    : tasks.length === 0
      ? "<p>No browser tasks yet.</p>"
      : table(
        ["Task", "Purchase", "Status", "Reason", "Updated", "Actions"],
        tasks.map((t) => {
          const id = String(t.id ?? "");
          const status = taskStatus(t);
          const actions = [
            status === "prepared" ? `<form method="post" action="/admin/suppliers/${supplier.id}/fallbacks/browser-tasks/${id}/approve" style="display:inline"><button type="submit">Approve</button></form>` : "",
            status === "approved" ? `<form method="post" action="/admin/suppliers/${supplier.id}/fallbacks/browser-tasks/${id}/executed" style="display:inline"><button type="submit">Mark executed</button></form>` : "",
            status === "executed_manually" ? `<form method="post" action="/admin/suppliers/${supplier.id}/fallbacks/browser-tasks/${id}/confirm" style="display:inline"><label>Note <input name="note" size="20"></label><button type="submit">Confirm</button></form>` : "",
            ["prepared", "approved", "executed_manually"].includes(status) ? `<form method="post" action="/admin/suppliers/${supplier.id}/fallbacks/browser-tasks/${id}/fail" style="display:inline"><label>Reason <select name="reason">${failReasons.map((r) => `<option value="${r}">${r}</option>`).join("")}</select></label><button type="submit">Fail</button></form>` : "",
          ].filter(Boolean).join(" ");
          return [
            escapeHtml(id.slice(0, 8) || "unknown"),
            escapeHtml(String(t.purchase_id ?? "none")),
            escapeHtml(status),
            escapeHtml(String(t.reason ?? "—")),
            escapeHtml(fmtDate(t.updated_at)),
            actions || "—",
          ];
        }),
      );
  return `<h3>Browser-assisted tasks</h3>
<p>Status: ${statusCell(browser)}</p>
<p class="muted">A human does the step in a browser; the panel only prepares, approves, marks executed, confirms or fails. Approving creates an AI-manager approval first — the task walks to approved only once that approval is approved. There is no auto-execute option — a task is never run by the system.</p>
${queue}
<form method="post" action="/admin/suppliers/${supplier.id}/fallbacks/browser-tasks">
  <label>Purchase ID (supplier purchase order) <input name="purchase_id" size="40" placeholder="UUID of a supplier purchase" required></label>
  <label>URL to open <input name="url" size="50" placeholder="https://supplier.example.test/orders" required></label>
  <label>Instructions <textarea name="instructions" rows="3" cols="60" placeholder="What the human should do in the browser"></textarea></label>
  <button type="submit">Prepare browser task</button>
</form>`;
}

function renderInternalSection({ supplier, data }) {
  const internal = fallbackByKind(data.fallbacks, "internal_api");
  const endpoints = data.internalEndpoints;
  const log = endpoints === null
    ? "<p>Observation log: unknown — no endpoints observed yet.</p>"
    : endpoints.length === 0
      ? "<p>No endpoints observed yet.</p>"
      : table(
        ["Method", "URL pattern", "Verification", "Notes", "Observed"],
        endpoints.map((e) => [
          escapeHtml(String(e.method ?? "unknown")),
          escapeHtml(String(e.url_pattern ?? "unknown")),
          escapeHtml(String(e.verification_status ?? "unknown")),
          escapeHtml(String(e.notes ?? "—")),
          escapeHtml(fmtDate(e.observed_at ?? e.created_at)),
        ]),
      );
  return `<h3>Internal API endpoints (EXPERIMENTAL)</h3>
<p><strong>EXPERIMENTAL — observation only.</strong> Logging an endpoint records what was seen; it never executes it. Execution of an internal endpoint is always refused (internal_api_execution_refused) and this page offers no execute action.</p>
<p>Status: ${statusCell(internal)}</p>
${log}
<form method="post" action="/admin/suppliers/${supplier.id}/fallbacks/internal-endpoints">
  <label>Method <select name="method"><option value="GET">GET</option><option value="POST">POST</option><option value="PUT">PUT</option><option value="DELETE">DELETE</option></select></label>
  <label>URL pattern <input name="url_pattern" size="50" placeholder="/internal/orders?*" required></label>
  <label>Notes <input name="notes" size="50" placeholder="What was observed, and where"></label>
  <button type="submit">Log observed endpoint (EXPERIMENTAL)</button>
</form>`;
}

function renderApiRequestSection({ supplier, data, draftEmail = null }) {
  const api = fallbackByKind(data.fallbacks, "api_request");
  const requests = data.apiRequests;
  const list = requests === null
    ? "<p>API requests: unknown — no requests recorded yet.</p>"
    : requests.length === 0
      ? "<p>No API requests yet.</p>"
      : table(
        ["Request", "Contact", "Status", "Vault ref", "Updated", "Actions"],
        requests.map((r) => {
          const id = String(r.id ?? "");
          const status = r.status ?? "unknown";
          const actions = [
            status === "draft" ? `<form method="post" action="/admin/suppliers/${supplier.id}/fallbacks/api-requests/${id}/send" style="display:inline"><button type="submit">Send</button></form>` : "",
            ["sent", "waiting"].includes(status) ? `<form method="post" action="/admin/suppliers/${supplier.id}/fallbacks/api-requests/${id}/resolve" style="display:inline"><label>Outcome <select name="outcome"><option value="denied">denied</option><option value="granted">granted</option></select></label><label>Vault ref <input name="vault_ref" size="28" placeholder="vault://suppliers/api (granted only)"></label><label>Notes <input name="notes" size="20"></label><button type="submit">Resolve</button></form>` : "",
          ].filter(Boolean).join(" ");
          return [
            escapeHtml(id.slice(0, 8) || "unknown"),
            escapeHtml(String(r.contact ?? "unknown")),
            escapeHtml(status),
            escapeHtml(String(r.vault_ref ?? "—")),
            escapeHtml(fmtDate(r.updated_at)),
            actions || "—",
          ];
        }),
      );
  return `<h3>API access requests</h3>
<p>Status: ${statusCell(api)}</p>
${draftEmail ? `<h4>Draft email</h4><pre>${escapeHtml(draftEmail)}</pre>` : ""}
${list}
<form method="post" action="/admin/suppliers/${supplier.id}/fallbacks/api-requests/draft">
  <label>Contact name <input name="contact_name" required></label>
  <label>Contact email <input name="contact_email" type="email" required></label>
  <label>Contact role <input name="contact_role" placeholder="e.g. partnerships"></label>
  <label>Message <textarea name="message" rows="3" cols="60" placeholder="What access is being requested, and why"></textarea></label>
  <button type="submit">Draft API request</button>
</form>
<p class="muted">Drafting writes a request row and shows the draft email (built from this supplier's real facts). Sending and resolving happen from the request row; a "granted" resolution requires a vault:// credential ref.</p>`;
}

/** GET /admin/suppliers/:id/fallbacks — all five paths in full. */
export async function fallbackDetailPage(client, orgId, supplierId, url, { memberId = null } = {}, error = null, note = null, extra = {}) {
  const denied = await denyWithoutPermission(client, orgId, memberId, FALLBACKS_PERMISSION);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const loaded = await loadSupplierFallbacks(client, orgId, supplierId);
  if (!loaded.supplier) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Supplier not found", body: "<p>No such supplier in this org.</p>" }) };
  }
  const { supplier, data, engineError, tablesMissing } = loaded;
  const queryNote = url?.searchParams?.get("note") ?? null;
  const queryError = url?.searchParams?.get("error") ?? null;
  const banner = engineError
    ? `<p><strong>Supplier fallback engine not installed yet</strong> — ${escapeHtml(engineError.message)} Sections below show unknown, not zero.</p>`
    : tablesMissing
      ? "<p><strong>Supplier fallback tables are not installed yet</strong> (migration 0073 has not landed) — sections below show unknown, not zero.</p>"
      : "";
  const body = `
${error ?? queryError ? `<p><strong>Error:</strong> ${escapeHtml(error ?? queryError)}</p>` : ""}
${note ?? queryNote ? `<p>${escapeHtml(note ?? queryNote)}</p>` : ""}
${banner}
<p><a href="/admin/suppliers/fallbacks">← Supplier Fallbacks</a> · <a href="/admin/suppliers/${supplier.id}">Capabilities</a></p>
<h2>${escapeHtml(supplier.name)} — ${escapeHtml(supplier.adapter)}</h2>
${renderCsvSection({ supplier, data, csvReport: extra.csvReport ?? null, csvText: extra.csvText ?? "" })}
${renderFeedSection({ supplier, data })}
${renderBrowserSection({ supplier, data })}
${renderInternalSection({ supplier, data })}
${renderApiRequestSection({ supplier, data, draftEmail: extra.draftEmail ?? null })}`;
  return { status: 200, html: renderAdminPage({ orgName, title: `Supplier Fallbacks — ${supplier.name}`, body }) };
}

function detailRedirect(supplierId, note) {
  return { status: 303, redirect: `/admin/suppliers/${supplierId}/fallbacks?note=${encodeURIComponent(note)}` };
}

async function requireFallbackSupplier(client, orgId, supplierId) {
  const suppliers = await listSuppliers(client, orgId);
  return suppliers.find((s) => String(s.id) === String(supplierId)) ?? null;
}

function formValue(form, name) {
  const v = form?.get ? form.get(name) : form?.[name];
  return typeof v === "string" ? v : "";
}

/** Parse pasted CSV text into engine rows (header-keyed objects, repo convention). */
function parsePastedCsv(csvText) {
  if (!csvText || csvText.trim().length === 0) {
    throw fallbackError("csv_empty", "paste a CSV first — empty input validates nothing");
  }
  const parsed = parseCsv(csvText);
  const sheet = parsed.sheets?.[0];
  if (!sheet || sheet.columns.length === 0) {
    throw fallbackError("csv_empty", "the pasted text has no header row");
  }
  return sheet.rows;
}

/** POST /admin/suppliers/:id/fallbacks/csv — dry-run validate, then commit from the report. */
export async function fallbackCsvRoute(client, orgId, supplierId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, FALLBACKS_PERMISSION);
  if (denied) return denied;
  const supplier = await requireFallbackSupplier(client, orgId, supplierId);
  if (!supplier) return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, "No such supplier in this org.");
  const csvText = formValue(form, "csv_text");
  const confirm = formValue(form, "confirm") === "1";
  try {
    const engine = await loadFallbacksEngine();
    const rows = parsePastedCsv(csvText);
    if (rows.length === 0) throw fallbackError("csv_empty", "the pasted CSV has a header row but no data rows");
    const report = await engine.validateCsvImport(client, orgId, supplierId, rows);
    const errors = report?.errors ?? [];
    const valid = report?.valid === true ? true : errors.length === 0;
    if (!confirm) {
      // Dry run: no write. Re-render the detail page with the
      // report (200) — the counts and per-row reasons cannot
      // survive a redirect, and nothing was committed.
      return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, null, null, {
        csvReport: { valid, errors },
        csvText,
      });
    }
    if (!valid) {
      return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, `${errors.length} row(s) failed validation — fix them and validate again before committing.`, null, {
        csvReport: { valid, errors },
        csvText,
      });
    }
    const result = await engine.commitCsvImport(client, orgId, supplierId, rows);
    await writeAdminAudit(client, {
      orgId, memberId, entityType: "supplier_fallbacks", entityId: supplierId,
      action: "supplier_fallback_csv_committed",
      details: { created: result?.created ?? 0, updated: result?.updated ?? 0, skipped: result?.skipped ?? 0, import_id: result?.importId ?? null },
      traceId,
    });
    // Keep the registry truthful: a committed CSV import means the csv path is live.
    await engine.registerFallback(client, orgId, supplierId, "csv", { last_import_id: result?.importId ?? null });
    return detailRedirect(supplierId, `CSV import committed — ${result?.created ?? 0} created, ${result?.updated ?? 0} updated, ${result?.skipped ?? 0} skipped.`);
  } catch (err) {
    if (isMissingTable(err)) {
      return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, tablesUnavailableError().message);
    }
    return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, err.message, null, { csvText });
  }
}

/** POST /admin/suppliers/:id/fallbacks/feed — configure a feed URL + kind. */
export async function fallbackFeedRoute(client, orgId, supplierId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, FALLBACKS_PERMISSION);
  if (denied) return denied;
  const supplier = await requireFallbackSupplier(client, orgId, supplierId);
  if (!supplier) return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, "No such supplier in this org.");
  const url = formValue(form, "url").trim();
  const kind = formValue(form, "kind").trim() || "rss";
  try {
    if (!/^https?:\/\//.test(url)) throw fallbackError("feed_url_invalid", "feed URL must start with http:// or https://");
    if (!["rss", "atom", "json", "sitemap"].includes(kind)) throw fallbackError("feed_kind_invalid", "feed kind must be rss, atom, json or sitemap");
    const engine = await loadFallbacksEngine();
    const feed = await engine.registerSupplierFeed(client, orgId, supplierId, url, kind);
    // The specialist function does not touch the registry — sync it so the hub stays truthful.
    const row = await engine.registerFallback(client, orgId, supplierId, "feed", { url, kind });
    await writeAdminAudit(client, {
      orgId, memberId, entityType: "supplier_fallbacks", entityId: row?.id ?? supplierId,
      action: "supplier_fallback_feed_configured", details: { url, kind, feed_id: feed?.id ?? null }, traceId,
    });
    return detailRedirect(supplierId, `Feed configured — ${url} (${kind}).`);
  } catch (err) {
    if (isMissingTable(err)) {
      return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, tablesUnavailableError().message);
    }
    return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/suppliers/:id/fallbacks/webhook — configure a webhook (vault:// secret ref only). */
export async function fallbackWebhookRoute(client, orgId, supplierId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, FALLBACKS_PERMISSION);
  if (denied) return denied;
  const supplier = await requireFallbackSupplier(client, orgId, supplierId);
  if (!supplier) return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, "No such supplier in this org.");
  const slug = formValue(form, "slug").trim();
  const signatureScheme = formValue(form, "signature_scheme").trim() || "hmac-sha256";
  const secretRef = formValue(form, "secret_ref").trim();
  try {
    if (!slug) throw fallbackError("webhook_slug_invalid", "a webhook slug is required");
    if (!["hmac-sha256", "none"].includes(signatureScheme)) throw fallbackError("webhook_signature_invalid", "signature scheme must be hmac-sha256 or none");
    if (secretRef && !isVaultRef(secretRef)) {
      throw fallbackError("webhook_secret_ref_invalid", "webhook secret must be a vault:// ref — plaintext secrets are never stored");
    }
    const engine = await loadFallbacksEngine();
    const config = await engine.registerWebhookConfig(client, orgId, supplierId, { slug, secretRef: secretRef || null, signatureScheme });
    // The specialist function does not touch the registry — sync it so the hub stays truthful.
    // The secret VALUE is never in the registry config: only whether a ref is set.
    const row = await engine.registerFallback(client, orgId, supplierId, "webhook", { slug, signature_scheme: signatureScheme, secret_ref: secretRef || null });
    await writeAdminAudit(client, {
      orgId, memberId, entityType: "supplier_fallbacks", entityId: row?.id ?? supplierId,
      action: "supplier_fallback_webhook_configured", details: { slug, signature_scheme: signatureScheme, secret_ref_set: Boolean(secretRef), config_id: config?.id ?? null }, traceId,
    });
    return detailRedirect(supplierId, `Webhook configured — slug ${slug} (${signatureScheme}).`);
  } catch (err) {
    if (isMissingTable(err)) {
      return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, tablesUnavailableError().message);
    }
    return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/suppliers/:id/fallbacks/browser-tasks — prepare a task from a supplier purchase. */
export async function fallbackBrowserTaskCreateRoute(client, orgId, supplierId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, FALLBACKS_PERMISSION);
  if (denied) return denied;
  const supplier = await requireFallbackSupplier(client, orgId, supplierId);
  if (!supplier) return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, "No such supplier in this org.");
  const purchaseId = formValue(form, "purchase_id").trim();
  const url = formValue(form, "url").trim();
  const instructions = formValue(form, "instructions").trim();
  try {
    if (!UUID_RE.test(purchaseId)) throw fallbackError("browser_task_purchase_invalid", "purchase_id must be a UUID of a supplier purchase order");
    if (!/^https?:\/\//.test(url)) throw fallbackError("browser_task_url_invalid", "URL must start with http:// or https://");
    const engine = await loadFallbacksEngine();
    const task = await engine.prepareBrowserTask(client, orgId, supplierId, purchaseId, { url, instructions: instructions || null });
    // The specialist function does not touch the registry — sync it so the hub stays truthful.
    await engine.registerFallback(client, orgId, supplierId, "browser_assisted", { purchase_id: purchaseId, url });
    await writeAdminAudit(client, {
      orgId, memberId, entityType: "supplier_browser_tasks", entityId: task?.id ?? supplierId,
      action: "supplier_browser_task_prepared", details: { purchase_id: purchaseId, url }, traceId,
    });
    return detailRedirect(supplierId, `Browser task prepared — a human still has to do it in the browser; nothing runs automatically.`);
  } catch (err) {
    if (isMissingTable(err)) {
      return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, tablesUnavailableError().message);
    }
    return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/suppliers/:id/fallbacks/browser-tasks/:taskId/(approve|executed|confirm|fail). */
export async function fallbackBrowserTaskActionRoute(client, orgId, supplierId, taskId, action, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, FALLBACKS_PERMISSION);
  if (denied) return denied;
  const supplier = await requireFallbackSupplier(client, orgId, supplierId);
  if (!supplier) return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, "No such supplier in this org.");
  try {
    const engine = await loadFallbacksEngine();
    let note = `Browser task ${action}d.`;
    if (action === "approve") {
      // The engine's FIRST call creates the ai-manager approval
      // and RETURNS {task, approvalId, needsApproval:true} — it
      // must not throw, or the approval it just created would
      // roll back with the transaction. A later call, with the
      // approval linked and still pending, THROWS
      // browser_task_needs_approval. Both shapes re-render the
      // detail page naming the approval id (200, not a redirect)
      // so the owner can decide it under AI approvals and
      // approve again; the re-render commits, so the approval
      // survives either way.
      let out;
      try {
        out = await engine.approveBrowserTask(client, orgId, taskId, "owner");
      } catch (err) {
        // Approving creates the ai-manager approval first and
        // refuses until it is approved: surface the approval id
        // so the owner can decide it (AI approvals) and approve again.
        if (err?.code === "browser_task_needs_approval" && err.approvalId) {
          return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, `Browser task needs approval ${err.approvalId} — approve it under AI approvals, then approve the task again.`);
        }
        throw err;
      }
      if (out?.needsApproval) {
        return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, `Browser task needs approval ${out.approvalId} — approve it under AI approvals, then approve the task again.`);
      }
      note = "Browser task approved — the human may now do it in the browser.";
    } else if (action === "executed") {
      await engine.markBrowserTaskExecuted(client, orgId, taskId, "owner");
      note = "Browser task marked executed — confirm it once the result is checked.";
    } else if (action === "confirm") {
      const confirmNote = formValue(form, "note").trim() || null;
      await engine.confirmBrowserTask(client, orgId, taskId, "owner", confirmNote);
      note = "Browser task confirmed.";
    } else if (action === "fail") {
      const reason = formValue(form, "reason").trim() || "other";
      if (!["captcha_blocked", "otp_required", "tos_blocked", "supplier_unavailable", "human_cancelled", "other"].includes(reason)) {
        throw fallbackError("browser_task_reason_invalid", "fail reason must be captcha_blocked, otp_required, tos_blocked, supplier_unavailable, human_cancelled or other");
      }
      await engine.failBrowserTask(client, orgId, taskId, "owner", reason);
      note = `Browser task marked failed — ${reason}.`;
    } else {
      throw fallbackError("browser_task_action_invalid", `unknown browser task action: ${action}`);
    }
    await writeAdminAudit(client, {
      orgId, memberId, entityType: "supplier_browser_tasks", entityId: taskId,
      action: `supplier_browser_task_${action}`, details: { supplier_id: supplierId }, traceId,
    });
    return detailRedirect(supplierId, note);
  } catch (err) {
    if (isMissingTable(err)) {
      return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, tablesUnavailableError().message);
    }
    return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/suppliers/:id/fallbacks/internal-endpoints — log an observed endpoint (EXPERIMENTAL). */
export async function fallbackInternalEndpointRoute(client, orgId, supplierId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, FALLBACKS_PERMISSION);
  if (denied) return denied;
  const supplier = await requireFallbackSupplier(client, orgId, supplierId);
  if (!supplier) return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, "No such supplier in this org.");
  const method = formValue(form, "method").trim().toUpperCase() || "GET";
  const urlPattern = formValue(form, "url_pattern").trim();
  const notes = formValue(form, "notes").trim() || null;
  try {
    if (!["GET", "POST", "PUT", "DELETE"].includes(method)) throw fallbackError("internal_endpoint_method_invalid", "method must be GET, POST, PUT or DELETE");
    if (!urlPattern) throw fallbackError("internal_endpoint_pattern_invalid", "a URL pattern is required");
    const engine = await loadFallbacksEngine();
    const row = await engine.recordInternalEndpoint(client, orgId, supplierId, method, urlPattern, notes);
    // The registry row for internal_api starts at 'experimental' and can never move above it.
    await engine.registerFallback(client, orgId, supplierId, "internal_api", { method, url_pattern: urlPattern });
    await writeAdminAudit(client, {
      orgId, memberId, entityType: "supplier_internal_endpoints", entityId: row?.id ?? supplierId,
      action: "supplier_internal_endpoint_logged", details: { method, url_pattern: urlPattern }, traceId,
    });
    return detailRedirect(supplierId, `Observed endpoint logged (EXPERIMENTAL) — ${method} ${urlPattern}. Nothing was executed.`);
  } catch (err) {
    if (isMissingTable(err)) {
      return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, tablesUnavailableError().message);
    }
    return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/suppliers/:id/fallbacks/api-requests/draft — draft a request, show the draft email. */
export async function fallbackApiRequestDraftRoute(client, orgId, supplierId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, FALLBACKS_PERMISSION);
  if (denied) return denied;
  const supplier = await requireFallbackSupplier(client, orgId, supplierId);
  if (!supplier) return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, "No such supplier in this org.");
  const contactName = formValue(form, "contact_name").trim();
  const contactEmail = formValue(form, "contact_email").trim();
  const contactRole = formValue(form, "contact_role").trim() || null;
  const contactMessage = formValue(form, "message").trim() || null;
  try {
    if (!contactName) throw fallbackError("api_request_contact_invalid", "a contact name is required");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) throw fallbackError("api_request_contact_invalid", "a valid contact email is required");
    // The engine takes contact as ONE string — it goes into the
    // draft email verbatim, so it carries the real name + email.
    const contact = `${contactName} <${contactEmail}>${contactRole ? ` (${contactRole})` : ""}${contactMessage ? ` — ${contactMessage}` : ""}`;
    const engine = await loadFallbacksEngine();
    const { request, draftEmail } = await engine.createApiRequest(client, orgId, supplierId, contact);
    // The specialist function does not touch the registry — sync it so the hub stays truthful.
    await engine.registerFallback(client, orgId, supplierId, "api_request", { contact });
    await writeAdminAudit(client, {
      orgId, memberId, entityType: "supplier_api_requests", entityId: request?.id ?? supplierId,
      action: "supplier_api_request_drafted", details: { contact_email: contactEmail }, traceId,
    });
    // Draft shown on the re-rendered detail page (200): the email
    // text cannot survive a redirect, and nothing was sent yet.
    return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, null, `API request drafted for ${contactEmail} — review the draft email below, then send it.`, { draftEmail: draftEmail ?? "" });
  } catch (err) {
    if (isMissingTable(err)) {
      return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, tablesUnavailableError().message);
    }
    return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/suppliers/:id/fallbacks/api-requests/:requestId/send. */
export async function fallbackApiRequestSendRoute(client, orgId, supplierId, requestId, { memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, FALLBACKS_PERMISSION);
  if (denied) return denied;
  const supplier = await requireFallbackSupplier(client, orgId, supplierId);
  if (!supplier) return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, "No such supplier in this org.");
  try {
    const engine = await loadFallbacksEngine();
    await engine.sendApiRequest(client, orgId, requestId, "owner");
    await writeAdminAudit(client, {
      orgId, memberId, entityType: "supplier_api_requests", entityId: requestId,
      action: "supplier_api_request_sent", details: { supplier_id: supplierId }, traceId,
    });
    return detailRedirect(supplierId, "API request sent.");
  } catch (err) {
    if (isMissingTable(err)) {
      return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, tablesUnavailableError().message);
    }
    return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/suppliers/:id/fallbacks/api-requests/:requestId/resolve — granted needs a vault:// ref. */
export async function fallbackApiRequestResolveRoute(client, orgId, supplierId, requestId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, FALLBACKS_PERMISSION);
  if (denied) return denied;
  const supplier = await requireFallbackSupplier(client, orgId, supplierId);
  if (!supplier) return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, "No such supplier in this org.");
  const outcome = formValue(form, "outcome").trim();
  const vaultRef = formValue(form, "vault_ref").trim() || null;
  const notes = formValue(form, "notes").trim() || null;
  try {
    if (!["granted", "denied"].includes(outcome)) throw fallbackError("api_request_outcome_invalid", "outcome must be granted or denied");
    if (outcome === "granted" && !isVaultRef(vaultRef)) {
      throw fallbackError("api_request_granted_needs_vault_ref", "a granted API request needs a vault:// credential ref — plaintext credentials are never stored");
    }
    const engine = await loadFallbacksEngine();
    await engine.resolveApiRequest(client, orgId, requestId, outcome, vaultRef, notes);
    await writeAdminAudit(client, {
      orgId, memberId, entityType: "supplier_api_requests", entityId: requestId,
      action: `supplier_api_request_${outcome}`, details: { supplier_id: supplierId, vault_ref_set: Boolean(vaultRef) }, traceId,
    });
    return detailRedirect(supplierId, `API request resolved — ${outcome}.`);
  } catch (err) {
    if (isMissingTable(err)) {
      return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, tablesUnavailableError().message);
    }
    return fallbackDetailPage(client, orgId, supplierId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** GET /admin/suppliers/:id/fallbacks/orders.csv — order export download (real orders + hash). */
export async function fallbackOrdersExportRoute(client, orgId, supplierId, { memberId = null } = {}) {
  const denied = await denyWithoutPermission(client, orgId, memberId, FALLBACKS_PERMISSION);
  if (denied) return denied;
  const supplier = await requireFallbackSupplier(client, orgId, supplierId);
  const orgName = await getOrgName(client, orgId);
  if (!supplier) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Supplier not found", body: "<p>No such supplier in this org.</p>" }) };
  }
  try {
    const engine = await loadFallbacksEngine();
    const out = await engine.exportSupplierOrders(client, orgId, supplierId);
    const csv = out?.csv ?? "";
    return {
      status: 200,
      bytes: Buffer.from(csv, "utf8"),
      contentType: "text/csv",
      filename: `supplier-${supplierId}-orders.csv`,
    };
  } catch (err) {
    if (isMissingTable(err)) {
      return { status: 503, html: renderAdminPage({ orgName, title: "Export unavailable", body: `<p>${escapeHtml(tablesUnavailableError().message)}</p><p><a href="/admin/suppliers/${supplierId}/fallbacks">Back to fallbacks</a></p>` }) };
    }
    return { status: 400, html: renderAdminPage({ orgName, title: "Export failed", body: `<p>${escapeHtml(err.message)}</p><p><a href="/admin/suppliers/${supplierId}/fallbacks">Back to fallbacks</a></p>` }) };
  }
}
