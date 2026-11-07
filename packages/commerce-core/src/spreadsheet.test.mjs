import test from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { parseSpreadsheet, parseCsv, excelSerialToIso, SPREADSHEET_LIMITS } from "./spreadsheet.mjs";
import { renderXlsxWorkbook, renderCsv } from "./exports.mjs";

// Pure spreadsheet tests (no database): the reader must round-trip
// what the writer writes, and must also read a real-Excel-shaped
// workbook — shared strings, DEFLATE entries, cached formulas —
// because that is what users actually upload. Formulas are never
// executed; a formula without a cached value reads as null.

function crc32Table() {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
}
const TABLE = crc32Table();
function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// A minimal real-Excel-shaped workbook: shared strings, DEFLATE
// entries, one sheet with a cached formula and one formula without
// a cached value.
function makeRealXlsx() {
  const parts = [
    { name: "[Content_Types].xml", data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`, "utf8") },
    { name: "xl/workbook.xml", data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Products" sheetId="1" r:id="rId1"/></sheets></workbook>`, "utf8") },
    { name: "xl/_rels/workbook.xml.rels", data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`, "utf8") },
    { name: "xl/sharedStrings.xml", data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3"><si><t>handle</t></si><si><t>00123</t></si><si><t>Widget &amp; Co</t></si></sst>`, "utf8") },
    { name: "xl/worksheets/sheet1.xml", data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row><row r="2"><c r="A2" t="str"><f>CONCAT("a","b")</f><v>ab</v></c><c r="B2"><v>42</v></c><c r="C2"><f>1/0</f></c></row></sheetData></worksheet>`, "utf8") },
  ];
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of parts) {
    const compressed = deflateRawSync(data);
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, compressed);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt16LE(0, 12);
    dir.writeUInt16LE(0, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(compressed.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(nameBuf.length, 28);
    dir.writeUInt16LE(0, 30);
    dir.writeUInt16LE(0, 32);
    dir.writeUInt16LE(0, 34);
    dir.writeUInt16LE(0, 36);
    dir.writeUInt32LE(0, 38);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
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

test("spreadsheet: writer -> reader round-trip preserves strings, numbers, SKUs and formula-looking text", () => {
  const bytes = renderXlsxWorkbook([
    { name: "Products", columns: ["handle", "title", "price"], rows: [
      { handle: "00123", title: "Widget & Co", price: 19.99 },
      { handle: "calc", title: "=2+2", price: 0 },
    ] },
    { name: "Empty", columns: ["a"], rows: [] },
  ]);
  const parsed = parseSpreadsheet(bytes, { filename: "catalog.xlsx" });
  assert.equal(parsed.format, "xlsx");
  assert.equal(parsed.sheets.length, 2);
  const products = parsed.sheets[0];
  assert.deepEqual(products.columns, ["handle", "title", "price"]);
  assert.equal(products.rows[0].handle, "00123"); // leading zeros kept — the SKU is text
  assert.equal(products.rows[0].title, "Widget & Co");
  assert.equal(products.rows[0].price, 19.99);
  assert.equal(products.rows[1].title, "=2+2"); // the sanitize prefix is stripped back on read
  assert.deepEqual(parsed.sheets[1].rows, []);
});

test("spreadsheet: real-Excel shape — shared strings, DEFLATE, cached formula, formula without a value", () => {
  const parsed = parseSpreadsheet(makeRealXlsx(), { filename: "real.xlsx" });
  const sheet = parsed.sheets[0];
  assert.equal(sheet.name, "Products");
  assert.deepEqual(sheet.columns, ["handle", "00123", "Widget & Co"]);
  assert.equal(sheet.rows.length, 1);
  assert.equal(sheet.rows[0].handle, "ab"); // cached formula value, never executed
  assert.equal(sheet.rows[0]["00123"], 42);
  assert.equal(sheet.rows[0]["Widget & Co"], null); // formula without a cached value reads as null
});

test("spreadsheet: CSV — quoted commas, embedded newlines, doubled quotes, BOM", () => {
  const csv = "\uFEFFhandle,title,price\r\n\"00123\",\"Widget, \"\"Deluxe\"\"\",19.99\r\n\"multi\",\"line one\nline two\",5\r\n";
  const parsed = parseCsv(csv);
  assert.equal(parsed.sheets[0].rows[0].title, 'Widget, "Deluxe"');
  assert.equal(parsed.sheets[0].rows[0].handle, "00123");
  assert.equal(parsed.sheets[0].rows[1].title, "line one\nline two");
  const roundTripped = parseSpreadsheet(Buffer.from(renderCsv(["handle", "title"], [{ handle: "a,b", title: 'say "hi"' }]), "utf8"), { filename: "t.csv" });
  assert.equal(roundTripped.sheets[0].rows[0].handle, "a,b");
  assert.equal(roundTripped.sheets[0].rows[0].title, 'say "hi"');
});

test("spreadsheet: limits and refusals are named, not silent", () => {
  assert.throws(() => parseSpreadsheet(Buffer.from("not a workbook"), { filename: "t.xlsx" }), (e) => e.code === "not_a_zip");
  assert.throws(() => parseSpreadsheet(Buffer.from("x"), { filename: "t.xls" }), (e) => e.code === "legacy_xls_unsupported");
  assert.throws(() => parseSpreadsheet(Buffer.from("x"), { filename: "t.pdf" }), (e) => e.code === "unsupported_format");
  assert.throws(() => parseSpreadsheet(Buffer.alloc(0), { filename: "t.xlsx" }), (e) => e.code === "empty_file");
  assert.throws(() => parseSpreadsheet(Buffer.alloc(SPREADSHEET_LIMITS.maxFileBytes + 1), { filename: "t.xlsx" }), (e) => e.code === "file_too_large");
});

test("spreadsheet: Excel serial dates convert to ISO", () => {
  assert.equal(excelSerialToIso(44927), "2023-01-01");
  assert.equal(excelSerialToIso(45658), "2025-01-01");
  assert.equal(excelSerialToIso("not a number"), null);
});
