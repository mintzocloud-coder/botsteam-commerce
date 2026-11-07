// @botsteam-commerce/commerce-core — P5-10 custom semantic reports,
// pivots and safe exports.
//
// A custom report is a saved definition (a base kind + a column
// selection), never saved data: every export re-runs the base
// report live, so a saved report can never go stale or leak
// another org's rows. Exports are owner-only (the admin session
// is the role filter) and contain no buyer PII — none of the base
// reports carries a customer email or address, and the export
// refuses any column that is not in the base report's own column
// list. Four formats: CSV (RFC 4180), JSON, XLSX (a real workbook
// — a zip of the OOXML parts, written with STORED entries so no
// compression library is needed), and PDF (a minimal text PDF with
// a real xref table). Every export carries a manifest: what was
// exported, for which org and window, how many rows, and a SHA-256
// of the bytes, so a downloaded file can be checked, not trusted.

import { createHash } from "node:crypto";
import { sanitizeSpreadsheetCell } from "./spreadsheet.mjs";
import { getFunnel } from "./funnel.mjs";
import { getProductReport, getFinanceReport, getCohorts, getCampaignReport, getDataQuality } from "./reports.mjs";
import { getAiDashboard } from "./ai-dashboard.mjs";

export const EXPORT_KINDS = ["funnel", "products", "finance", "cohorts", "quality", "ai"];
export const EXPORT_FORMATS = ["csv", "json", "xlsx", "pdf"];

function exportError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// ---- custom report definitions ----

export async function createCustomReport(client, orgId, { name, kind, config = {} }) {
  if (typeof name !== "string" || name.trim().length < 1 || name.trim().length > 100) {
    throw exportError("invalid_custom_report_name", "a custom report needs a name of 1-100 characters");
  }
  if (!EXPORT_KINDS.includes(kind)) throw exportError("unknown_report_kind", `unknown report kind: ${kind}`);
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw exportError("invalid_custom_report_config", "config must be a JSON object");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO custom_reports (org_id, name, kind, config) VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (org_id, name) DO UPDATE SET kind = EXCLUDED.kind, config = EXCLUDED.config, updated_at = now()
     RETURNING id, name, kind, config, created_at`,
    [orgId, name.trim(), kind, JSON.stringify(config)],
  );
  return row;
}

export async function listCustomReports(client, orgId) {
  const { rows } = await client.query(
    "SELECT id, name, kind, config, created_at FROM custom_reports ORDER BY name",
  );
  return rows;
}

export async function getCustomReport(client, orgId, reportId) {
  const { rows: [row] } = await client.query(
    "SELECT id, name, kind, config, created_at FROM custom_reports WHERE id = $1",
    [reportId],
  );
  if (!row) throw exportError("custom_report_not_found", "no such custom report");
  return row;
}

export async function deleteCustomReport(client, orgId, reportId) {
  const { rowCount } = await client.query("DELETE FROM custom_reports WHERE id = $1", [reportId]);
  if (rowCount === 0) throw exportError("custom_report_not_found", "no such custom report");
  return { deleted: true };
}

// ---- pivots ----
// Regroups flat rows: one row per distinct rowKey, one column per
// distinct colKey, cells sum valueKey (numbers) — or count rows
// when valueKey is null. A pivot never invents a cell: a missing
// combination is null, not zero.
export function pivotRows(rows, { rowKey, colKey, valueKey = null }) {
  const rowHeaders = [...new Set(rows.map((r) => String(r[rowKey] ?? "")))].sort();
  const colHeaders = [...new Set(rows.map((r) => String(r[colKey] ?? "")))].sort();
  const cells = new Map();
  for (const r of rows) {
    const key = String(r[rowKey] ?? "") + "\u0000" + String(r[colKey] ?? "");
    const value = valueKey === null ? 1 : Number(r[valueKey] ?? 0);
    cells.set(key, (cells.get(key) ?? null) === null ? value : cells.get(key) + value);
  }
  return {
    rowKey, colKey, valueKey,
    rowHeaders, colHeaders,
    matrix: rowHeaders.map((row) => colHeaders.map((col) => cells.get(row + "\u0000" + col) ?? null)),
  };
}

// ---- flattening: each base report becomes { columns, rows } ----

function flatten(kind, report) {
  switch (kind) {
    case "funnel":
      return {
        columns: ["step", "count", "conversion_from_previous", "status", "note"],
        rows: report.steps.map((s) => ({
          step: s.label, count: s.count, conversion_from_previous: s.conversionFromPrevious,
          status: s.status, note: s.note ?? "",
        })),
      };
    case "products":
      return {
        columns: ["product", "variant", "supplier", "units", "orders", "revenue_minor", "contribution_minor", "contribution_unknown_reason"],
        rows: report.variants.map((v) => ({
          product: v.productName, variant: v.sku, supplier: v.supplierName ?? "",
          units: v.units, orders: v.orders, revenue_minor: v.revenueMinor,
          contribution_minor: v.contributionMinor, contribution_unknown_reason: v.contributionUnknownReason ?? "",
        })),
      };
    case "finance":
      return {
        columns: ["provider", "captured_minor", "captured_count"],
        rows: report.providers.map((p) => ({ provider: p.provider, captured_minor: p.capturedMinor, captured_count: p.capturedCount })),
      };
    case "cohorts":
      return {
        columns: ["cohort", "customers", "repeat_customers", "repeat_rate", "orders", "revenue_minor"],
        rows: report.map((c) => ({
          cohort: c.cohort, customers: c.customers, repeat_customers: c.repeatCustomers,
          repeat_rate: c.repeatRate, orders: c.orders, revenue_minor: c.revenueMinor,
        })),
      };
    case "quality":
      return {
        columns: ["check", "status", "count", "detail"],
        rows: report.checks.map((c) => ({ check: c.check, status: c.status, count: c.count, detail: c.detail })),
      };
    case "ai":
      return {
        columns: ["section", "key", "value"],
        rows: [
          ...report.cost.byKind.map((c) => ({ section: "cost_by_kind", key: c.kind, value: c.totalCostMinor })),
          ...report.cost.byProvider.map((c) => ({ section: "cost_by_provider", key: c.provider, value: c.totalCostMinor })),
          ...report.executions.byStep.map((e) => ({ section: "executions_by_step", key: `${e.stepKind}/${e.state}`, value: e.count })),
          ...report.plans.byStatus.map((p) => ({ section: "plans_by_status", key: p.status, value: p.count })),
          ...report.opportunities.byStatus.map((o) => ({ section: "opportunities_by_status", key: o.status, value: o.count })),
        ],
      };
    default:
      throw exportError("unknown_report_kind", `unknown report kind: ${kind}`);
  }
}

async function runBaseReport(client, orgId, kind, { from, to, currency }) {
  switch (kind) {
    case "funnel": return getFunnel(client, orgId, { from, to });
    case "products": return getProductReport(client, orgId, { from, to, currency });
    case "finance": return getFinanceReport(client, orgId, { from, to, currency });
    case "cohorts": return getCohorts(client, orgId, { currency });
    case "quality": return getDataQuality(client, orgId);
    case "ai": return getAiDashboard(client, orgId, { from, to });
    default: throw exportError("unknown_report_kind", `unknown report kind: ${kind}`);
  }
}

// ---- format writers (all deterministic, all verified by tests) ----

function cellText(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : String(Math.round(value * 10000) / 10000);
  return String(value);
}

export function renderCsv(columns, rows) {
  const quote = (text) => {
    const t = sanitizeSpreadsheetCell(cellText(text));
    return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const lines = [columns.map(quote).join(",")];
  for (const row of rows) lines.push(columns.map((c) => quote(row[c])).join(","));
  return lines.join("\r\n") + "\r\n";
}

// CRC-32 (IEEE) for the XLSX writer's STORED entries.
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zipStored(parts) {
  // parts: [{ name, data: Buffer }] — a real zip, STORED entries.
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of parts) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filenames
    local.writeUInt16LE(0, 8); // STORED
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, data);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(0, 10);
    dir.writeUInt16LE(0, 12);
    dir.writeUInt16LE(0, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(nameBuf.length, 28);
    dir.writeUInt16LE(0, 30);
    dir.writeUInt16LE(0, 32);
    dir.writeUInt16LE(0, 34);
    dir.writeUInt16LE(0, 36);
    dir.writeUInt32LE(0, 38);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralSize = central.reduce((sum, b) => sum + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, ...central, end]);
}

const xmlEscape = (text) => cellText(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function sheetXmlFor(columns, rows) {
  const columnLetter = (n) => {
    let s = "";
    let i = n;
    do { s = String.fromCharCode(65 + (i % 26)) + s; i = Math.floor(i / 26) - 1; } while (i >= 0);
    return s;
  };
  const cell = (value) => {
    if (value === null || value === undefined || value === "") return `<c/>`;
    if (typeof value === "number") return `<c t="n"><v>${value}</v></c>`;
    // String cells are sanitized: a value starting with a formula
    // character is prefixed with a quote, so opening the file can
    // never execute it. The reader strips that prefix back.
    return `<c t="inlineStr"><is><t>${xmlEscape(sanitizeSpreadsheetCell(value))}</t></is></c>`;
  };
  const allRows = [columns, ...rows.map((r) => columns.map((c) => r[c]))];
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${allRows.map((row, i) =>
    `<row r="${i + 1}">${row.map((v, j) => cell(v).replace("<c", `<c r="${columnLetter(j)}${i + 1}"`)).join("")}</row>`).join("")}</sheetData></worksheet>`;
}

// A real multi-sheet workbook. Sheet names are capped at 31
// characters (the OOXML limit) — longer names are truncated, and a
// duplicate after truncation gets a numeric suffix.
export function renderXlsxWorkbook(sheets) {
  if (!Array.isArray(sheets) || sheets.length === 0) throw new Error("a workbook needs at least one sheet");
  const seen = new Set();
  const names = sheets.map(({ name }, i) => {
    let base = String(name ?? `Sheet${i + 1}`).slice(0, 31);
    let candidate = base;
    let n = 2;
    while (seen.has(candidate)) candidate = `${base.slice(0, 28)}_${n++}`;
    seen.add(candidate);
    return candidate;
  });
  const parts = [
    { name: "[Content_Types].xml", data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`, "utf8") },
    { name: "xl/workbook.xml", data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${xmlEscape(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`, "utf8") },
    { name: "xl/_rels/workbook.xml.rels", data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`, "utf8") },
  ];
  sheets.forEach(({ columns, rows }, i) => {
    parts.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from(sheetXmlFor(columns, rows), "utf8") });
  });
  return zipStored(parts);
}

export function renderXlsx(columns, rows, sheetName = "Report") {
  return renderXlsxWorkbook([{ name: sheetName, columns, rows }]);
}

export function renderPdf(title, columns, rows) {
  // A minimal text PDF: Helvetica, one line per row, 45 lines per
  // page. Every line is literal text in the content stream, so the
  // file is checkable by reading it back.
  const lines = [title, columns.join(" | ")];
  for (const row of rows) lines.push(columns.map((c) => cellText(row[c])).join(" | "));
  const perPage = 45;
  const pages = [];
  for (let i = 0; i < lines.length; i += perPage) pages.push(lines.slice(i, i + perPage));
  const esc = (t) => t.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)").replace(/[^\x20-\x7e]/g, "?");
  const objects = [];
  objects[1] = `<< /Type /Catalog /Pages 2 0 R >>`;
  objects[2] = `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`;
  pages.forEach((pageLines, i) => {
    const content = pageLines.map((line, j) => `BT /F1 10 Tf 40 ${780 - j * 16} Td (${esc(line)}) Tj ET`).join("\n");
    objects[4 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`;
    objects[5 + i * 2] = `<< /Length ${Buffer.byteLength(content, "utf8")} >>\nstream\n${content}\nendstream`;
  });
  const parts = ["%PDF-1.4\n"];
  const offsets = [0];
  for (let i = 1; i < objects.length; i++) {
    offsets[i] = Buffer.byteLength(parts.join(""), "utf8");
    parts.push(`${i} 0 obj\n${objects[i]}\nendobj\n`);
  }
  const xrefAt = Buffer.byteLength(parts.join(""), "utf8");
  const xref = [`xref\n0 ${objects.length}\n0000000000 65535 f \n`];
  for (let i = 1; i < objects.length; i++) xref.push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  parts.push(xref.join(""));
  parts.push(`trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);
  return Buffer.from(parts.join(""), "utf8");
}

// ---- the export itself ----

const CONTENT_TYPES = {
  csv: "text/csv; charset=utf-8",
  json: "application/json; charset=utf-8",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pdf: "application/pdf",
};

export async function exportReport(client, orgId, { kind, from, to, currency = "USD", format = "csv", customReportId = null }) {
  if (!EXPORT_KINDS.includes(kind)) throw exportError("unknown_report_kind", `unknown report kind: ${kind}`);
  if (!EXPORT_FORMATS.includes(format)) throw exportError("unknown_export_format", `unknown export format: ${format}`);
  let columns = null;
  if (customReportId) {
    const custom = await getCustomReport(client, orgId, customReportId);
    if (custom.kind !== kind) throw exportError("custom_report_kind_mismatch", `this saved report is a ${custom.kind} report, not ${kind}`);
    if (Array.isArray(custom.config?.columns)) columns = custom.config.columns;
  }
  const report = await runBaseReport(client, orgId, kind, { from, to, currency });
  const flat = flatten(kind, report);
  // A saved column selection filters the base columns; an unknown
  // name is dropped, never an error, and never a new column.
  const selected = columns ? flat.columns.filter((c) => columns.includes(c)) : flat.columns;
  const rows = flat.rows.map((r) => Object.fromEntries(selected.map((c) => [c, r[c] ?? null])));
  const title = `${kind} report${from ? ` ${String(from).slice(0, 10)} to ${String(to).slice(0, 10)}` : ""}`;
  let bytes;
  if (format === "csv") bytes = Buffer.from(renderCsv(selected, rows), "utf8");
  else if (format === "json") bytes = Buffer.from(JSON.stringify({ kind, from, to, currency, columns: selected, rows }, null, 2), "utf8");
  else if (format === "xlsx") bytes = renderXlsx(selected, rows, kind);
  else bytes = renderPdf(title, selected, rows);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return {
    filename: `${kind}-report.${format}`,
    contentType: CONTENT_TYPES[format],
    bytes,
    rowCount: rows.length,
    sha256,
    manifest: { kind, format, from: from ?? null, to: to ?? null, currency, columns: selected, rowCount: rows.length, sha256, generatedAt: new Date().toISOString() },
  };
}
