// @botsteam-commerce/commerce-core — Master Spec v1.1 §35:
// spreadsheet reading (XLSX + CSV) for catalog import.
//
// No third-party spreadsheet dependency: the XLSX reader parses the
// OOXML zip itself (STORED and DEFLATE entries, via node:zlib), the
// shared-strings table, and the worksheet XML. Formulas are NEVER
// executed — a formula cell contributes its cached value only; a
// formula without a cached value reads as null and the validator
// reports the missing value. Macros are not read at all.
// A .xls file is refused with a clear error, never a fake parse.
// CSV is RFC 4180. Limits are enforced and named in the error:
// max file 25 MB, max 50,000 rows per sheet, max 25 sheets.

import { inflateRawSync } from "node:zlib";

export const SPREADSHEET_LIMITS = {
  maxFileBytes: 25 * 1024 * 1024,
  maxRowsPerSheet: 50000,
  maxSheets: 25,
};

function sheetError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// A cell whose text starts with a spreadsheet-formula character is
// dangerous on export (CSV injection): the writers prefix it with a
// single quote. The import strips exactly that prefix back, so a
// round-trip preserves the value.
export function sanitizeSpreadsheetCell(value) {
  if (typeof value !== "string") return value;
  return /^[=+@|%\t ]*[=+@|%]/.test(value) || /^[=+\-@|%]/.test(value) ? `'${value}` : value;
}

export function unsanitizeSpreadsheetCell(value) {
  if (typeof value !== "string") return value;
  if (value.startsWith("'") && /^[=+\-@|%]/.test(value.slice(1))) return value.slice(1);
  return value;
}

function decodeXmlEntities(text) {
  return text
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseAttrs(tag) {
  const attrs = {};
  for (const match of tag.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*"([^"]*)"/g)) attrs[match[1]] = decodeXmlEntities(match[2]);
  return attrs;
}

function columnIndex(letters) {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function splitCellRef(ref) {
  const match = /^([A-Z]+)(\d+)$/.exec(ref);
  if (!match) return null;
  return { col: columnIndex(match[1]), row: Number(match[2]) };
}

// ---- zip reading (STORED + DEFLATE) ----

function readZip(buffer) {
  if (buffer.length < 22 || buffer.readUInt32LE(buffer.length - 22) !== 0x06054b50) {
    throw sheetError("not_a_zip", "this file is not a .xlsx workbook (no zip directory found)");
  }
  // End of central directory is 22 bytes: signature 0-3, disks
  // 4-7, entry counts 8-11, central size 12-15, central offset
  // 16-19, comment length 20-21. The counts and offset live at
  // length-12 and length-6, not length-10/length-16.
  const centralCount = buffer.readUInt16LE(buffer.length - 12);
  let offset = buffer.readUInt32LE(buffer.length - 6);
  const entries = new Map();
  for (let i = 0; i < centralCount; i++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw sheetError("bad_zip", "corrupt zip central directory");
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = buffer.subarray(dataStart, dataStart + compressedSize);
    entries.set(name, method === 0 ? Buffer.from(data) : inflateRawSync(data));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

// ---- XLSX reading ----

function parseSharedStrings(xml) {
  const strings = [];
  for (const si of xml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    let text = "";
    for (const t of si[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) text += decodeXmlEntities(t[1]);
    strings.push(text);
  }
  return strings;
}

function parseSheetXml(xml, sharedStrings) {
  const rows = [];
  const sheetData = /<sheetData>([\s\S]*?)<\/sheetData>/.exec(xml);
  if (!sheetData) return rows;
  for (const rowMatch of sheetData[1].matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
    const rowAttrs = parseAttrs(rowMatch[1]);
    const rowNumber = Number(rowAttrs.r ?? rows.length + 1);
    const cells = new Map();
    for (const cellMatch of rowMatch[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = parseAttrs(cellMatch[1]);
      const ref = splitCellRef(attrs.r ?? "");
      if (!ref) continue;
      const inner = cellMatch[2] ?? "";
      const type = attrs.t ?? "n";
      let value = null;
      if (type === "s") {
        const v = /<v>(-?\d+)<\/v>/.exec(inner);
        value = v ? (sharedStrings[Number(v[1])] ?? null) : null;
      } else if (type === "inlineStr" || type === "str") {
        const t = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/.exec(inner) ?? /<v>([\s\S]*?)<\/v>/.exec(inner);
        value = t ? decodeXmlEntities(t[1]) : null;
      } else if (type === "b") {
        const v = /<v>([01])<\/v>/.exec(inner);
        value = v ? v[1] === "1" : null;
      } else if (type === "e") {
        value = null; // an error cell (#REF!, #VALUE!, ...) — the validator reports the missing value
      } else {
        const v = /<v>([\s\S]*?)<\/v>/.exec(inner);
        if (v) {
          const n = Number(v[1]);
          value = Number.isFinite(n) ? n : decodeXmlEntities(v[1]);
        }
      }
      cells.set(ref.col, value);
    }
    rows.push({ rowNumber, cells });
  }
  return rows;
}

export function parseXlsx(buffer) {
  const entries = readZip(buffer);
  const workbookXml = entries.get("xl/workbook.xml");
  if (!workbookXml) throw sheetError("not_a_workbook", "this file has no xl/workbook.xml — it is not a valid .xlsx workbook");
  const relsXml = entries.get("xl/_rels/workbook.xml.rels");
  const relTargets = new Map();
  if (relsXml) {
    for (const rel of relsXml.toString("utf8").matchAll(/<Relationship\b([^>]*)\/>/g)) {
      const attrs = parseAttrs(rel[1]);
      if (attrs.Id && attrs.Target) relTargets.set(attrs.Id, attrs.Target);
    }
  }
  const sharedStrings = entries.has("xl/sharedStrings.xml") ? parseSharedStrings(entries.get("xl/sharedStrings.xml").toString("utf8")) : [];
  const sheets = [];
  const sheetMatches = [...workbookXml.toString("utf8").matchAll(/<sheet\b([^>]*)\/>/g)];
  if (sheetMatches.length === 0) throw sheetError("empty_workbook", "this workbook has no sheets");
  if (sheetMatches.length > SPREADSHEET_LIMITS.maxSheets) {
    throw sheetError("too_many_sheets", `this workbook has ${sheetMatches.length} sheets; the limit is ${SPREADSHEET_LIMITS.maxSheets}`);
  }
  for (const match of sheetMatches) {
    const attrs = parseAttrs(match[1]);
    const name = attrs.name ?? `Sheet${sheets.length + 1}`;
    const target = relTargets.get(attrs["r:id"] ?? "");
    const path = target ? (target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\//, "")}`) : `xl/worksheets/sheet${sheets.length + 1}.xml`;
    const sheetXml = entries.get(path);
    if (!sheetXml) throw sheetError("missing_sheet", `sheet "${name}" points at ${path}, which is not in this workbook`);
    const parsedRows = parseSheetXml(sheetXml.toString("utf8"), sharedStrings);
    sheets.push(sheetRows(name, parsedRows));
  }
  return { format: "xlsx", sheets };
}

function sheetRows(name, parsedRows) {
  if (parsedRows.length === 0) return { name, columns: [], rows: [] };
  const headerRow = parsedRows[0];
  const maxCol = Math.max(...parsedRows.flatMap((r) => [...r.cells.keys()]), -1);
  const columns = [];
  for (let c = 0; c <= maxCol; c++) {
    const header = headerRow.cells.get(c);
    columns.push(typeof header === "string" && header.trim() !== "" ? header.trim() : `__col_${c + 1}`);
  }
  const rows = [];
  for (const parsed of parsedRows.slice(1)) {
    if (parsed.rowNumber - 1 > SPREADSHEET_LIMITS.maxRowsPerSheet) {
      throw sheetError("too_many_rows", `sheet "${name}" has more than ${SPREADSHEET_LIMITS.maxRowsPerSheet} rows`);
    }
    const row = { __row: parsed.rowNumber };
    let anyValue = false;
    for (let c = 0; c <= maxCol; c++) {
      const value = parsed.cells.get(c) ?? null;
      if (value !== null && value !== "") anyValue = true;
      row[columns[c]] = typeof value === "string" ? unsanitizeSpreadsheetCell(value) : value;
    }
    if (anyValue) rows.push(row);
  }
  return { name, columns, rows };
}

// ---- CSV reading (RFC 4180) ----

export function parseCsv(text) {
  const clean = text.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      if (!fieldStarted && field === "") { inQuotes = true; fieldStarted = true; }
      else field += ch;
    } else if (ch === ",") {
      row.push(field); field = ""; fieldStarted = false;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && clean[i + 1] === "\n") i++;
      row.push(field); field = ""; fieldStarted = false;
      rows.push(row); row = [];
    } else {
      field += ch; fieldStarted = true;
    }
  }
  if (field !== "" || row.length > 0) { row.push(field); rows.push(row); }
  const nonEmpty = rows.filter((r) => r.some((v) => v !== ""));
  if (nonEmpty.length === 0) return { format: "csv", sheets: [{ name: "CSV", columns: [], rows: [] }] };
  const columns = nonEmpty[0].map((h, i) => h.trim() !== "" ? h.trim() : `__col_${i + 1}`);
  const data = [];
  for (let i = 1; i < nonEmpty.length; i++) {
    if (i > SPREADSHEET_LIMITS.maxRowsPerSheet) throw sheetError("too_many_rows", `this file has more than ${SPREADSHEET_LIMITS.maxRowsPerSheet} rows`);
    const rowObj = { __row: i + 1 };
    columns.forEach((c, j) => { rowObj[c] = unsanitizeSpreadsheetCell(nonEmpty[i][j] ?? null); });
    data.push(rowObj);
  }
  return { format: "csv", sheets: [{ name: "CSV", columns, rows: data }] };
}

// ---- entry point ----

export function parseSpreadsheet(buffer, { filename = "upload.xlsx" } = {}) {
  if (!Buffer.isBuffer(buffer)) throw sheetError("invalid_file", "the upload must be a file buffer");
  if (buffer.length === 0) throw sheetError("empty_file", "the uploaded file is empty");
  if (buffer.length > SPREADSHEET_LIMITS.maxFileBytes) {
    throw sheetError("file_too_large", `this file is ${(buffer.length / 1048576).toFixed(1)} MB; the limit is ${SPREADSHEET_LIMITS.maxFileBytes / 1048576} MB`);
  }
  const lower = filename.toLowerCase();
  if (lower.endsWith(".xlsx")) return parseXlsx(buffer);
  if (lower.endsWith(".csv")) return parseCsv(buffer.toString("utf8"));
  if (lower.endsWith(".xls")) {
    throw sheetError("legacy_xls_unsupported", ".xls files are not parsed — save the file as .xlsx or .csv and upload again");
  }
  throw sheetError("unsupported_format", `only .xlsx and .csv files are accepted (got "${filename}")`);
}

// Excel serial dates: serial 1 = 1900-01-01; the 25569 offset (days
// 1899-12-30 → 1970-01-01) already accounts for Excel's fake 1900
// leap day for every serial that matters (>= 61).
export function excelSerialToIso(serial) {
  if (typeof serial !== "number" || !Number.isFinite(serial)) return null;
  const ms = Math.round((serial - 25569) * 86400 * 1000);
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}
