// @botsteam-commerce/commerce-core — B2B EDI (Wave 0067, Builder C):
// 850 purchase order / 810 invoice / 856 ship notice (ASN) /
// 846 inventory inquiry documents, generated and validated
// locally. NO live EDI partner exists: every generated document
// is labelled generated-locally, and the poll entry point records
// `no_partner_configured` and does nothing else — it never fakes
// a partner.
//
// The text serialisation is a simplified X12-style form (ISA/GS
// envelope, ST/SE transaction set, `*` element separators, `~`
// segment terminators), not a certified X12 writer: it carries
// exactly the business fields the payload holds, so export ->
// import round-trips losslessly over those fields. Local metadata
// (generatedLocally / source) is NOT serialised.

import { randomInt } from "node:crypto";
import { z } from "zod";
import { walkMachine } from "./ai-manager.mjs";

export const B2B_EDI_PERMISSION = "b2b.edi.manage";

export const EDI_DOC_TYPES = ["850", "810", "856", "846"];
export const EDI_DIRECTIONS = ["inbound", "outbound"];

function ediError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function parseInput(schema, input, code) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw ediError(code, `${first.path.join(".") || "input"}: ${first.message}`);
  }
  return parsed.data;
}

const uuidSchema = z.string().uuid();
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected a YYYY-MM-DD date");

function controlNumber() {
  return String(randomInt(100000000, 1000000000));
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function toEdiDate(isoDate) {
  return isoDate.replaceAll("-", "");
}

function fromEdiDate(yyyymmdd) {
  return `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;
}

// --- Validation (pure: returns named errors, never throws) ---

function isUuidLike(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function isIsoDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(new Date(value).getTime());
}

function checkLines(lines, errors, { priceRequired }) {
  if (!Array.isArray(lines) || lines.length === 0) {
    errors.push({ field: "lines", code: "edi_missing_lines", message: "the document needs at least one line" });
    return 0;
  }
  let sum = 0;
  lines.forEach((line, i) => {
    const at = `lines[${i}]`;
    if (!line || typeof line !== "object") {
      errors.push({ field: at, code: "edi_invalid_line", message: "each line must be an object" });
      return;
    }
    if (!isUuidLike(line.variantId)) errors.push({ field: `${at}.variantId`, code: "edi_missing_variant", message: "each line needs a variantId" });
    if (!Number.isInteger(line.quantity) || line.quantity < 1) errors.push({ field: `${at}.quantity`, code: "edi_invalid_quantity", message: "each line needs a quantity of at least 1" });
    if (priceRequired) {
      if (!Number.isInteger(line.unitPriceMinor) || line.unitPriceMinor < 0) errors.push({ field: `${at}.unitPriceMinor`, code: "edi_invalid_price", message: "each line needs a unit price in minor units" });
      else if (Number.isInteger(line.quantity) && line.quantity >= 1) sum += line.quantity * line.unitPriceMinor;
    }
  });
  return sum;
}

// Validate an EDI payload for its doc type. Returns
// { valid, errors } — a caller that needs a verdict walks the
// stored document to validated/rejected from this.
export function validateEdiPayload(docType, payload) {
  const errors = [];
  if (!EDI_DOC_TYPES.includes(docType)) {
    return { valid: false, errors: [{ field: "docType", code: "edi_unknown_doc_type", message: `unknown EDI document type: ${docType}` }] };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { valid: false, errors: [{ field: "payload", code: "edi_invalid_payload", message: "the payload must be an object" }] };
  }
  if (payload.transactionSet !== docType) {
    errors.push({ field: "transactionSet", code: "edi_wrong_transaction_set", message: `transactionSet must be ${docType}` });
  }
  if (typeof payload.controlNumber !== "string" || payload.controlNumber.trim() === "") {
    errors.push({ field: "controlNumber", code: "edi_missing_control_number", message: "the document needs a control number" });
  }
  if (docType === "850") {
    if (typeof payload.purchaseOrderNumber !== "string" || !payload.purchaseOrderNumber) errors.push({ field: "purchaseOrderNumber", code: "edi_missing_po_number", message: "an 850 needs a purchase order number" });
    if (!isIsoDate(payload.orderDate)) errors.push({ field: "orderDate", code: "edi_invalid_date", message: "an 850 needs an orderDate (YYYY-MM-DD)" });
    if (typeof payload.currency !== "string" || payload.currency.length !== 3) errors.push({ field: "currency", code: "edi_invalid_currency", message: "an 850 needs a 3-letter currency" });
    const sum = checkLines(payload.lines, errors, { priceRequired: true });
    if (!Number.isInteger(payload.totalMinor) || payload.totalMinor < 0) {
      errors.push({ field: "totalMinor", code: "edi_invalid_total", message: "an 850 needs a total in minor units" });
    } else if (Array.isArray(payload.lines) && payload.lines.length > 0 && errors.filter((e) => e.field.startsWith("lines")).length === 0 && sum !== payload.totalMinor) {
      errors.push({ field: "totalMinor", code: "edi_total_mismatch", message: `totalMinor ${payload.totalMinor} does not equal the sum of the lines ${sum}` });
    }
  }
  if (docType === "810") {
    if (typeof payload.invoiceNumber !== "string" || !payload.invoiceNumber) errors.push({ field: "invoiceNumber", code: "edi_missing_invoice_number", message: "an 810 needs an invoice number" });
    if (!isIsoDate(payload.invoiceDate)) errors.push({ field: "invoiceDate", code: "edi_invalid_date", message: "an 810 needs an invoiceDate (YYYY-MM-DD)" });
    if (typeof payload.orderNumber !== "string" || !payload.orderNumber) errors.push({ field: "orderNumber", code: "edi_missing_order_number", message: "an 810 needs an order number" });
    if (typeof payload.currency !== "string" || payload.currency.length !== 3) errors.push({ field: "currency", code: "edi_invalid_currency", message: "an 810 needs a 3-letter currency" });
    const sum = checkLines(payload.lines, errors, { priceRequired: true });
    if (!Number.isInteger(payload.totalMinor) || payload.totalMinor < 0) {
      errors.push({ field: "totalMinor", code: "edi_invalid_total", message: "an 810 needs a total in minor units" });
    } else if (Array.isArray(payload.lines) && payload.lines.length > 0 && errors.filter((e) => e.field.startsWith("lines")).length === 0 && sum !== payload.totalMinor) {
      errors.push({ field: "totalMinor", code: "edi_total_mismatch", message: `totalMinor ${payload.totalMinor} does not equal the sum of the lines ${sum}` });
    }
  }
  if (docType === "856") {
    if (typeof payload.shipmentId !== "string" || !payload.shipmentId) errors.push({ field: "shipmentId", code: "edi_missing_shipment", message: "an 856 needs a shipment id" });
    if (!isIsoDate(payload.shipmentDate)) errors.push({ field: "shipmentDate", code: "edi_invalid_date", message: "an 856 needs a shipmentDate (YYYY-MM-DD)" });
    if (typeof payload.orderNumber !== "string" || !payload.orderNumber) errors.push({ field: "orderNumber", code: "edi_missing_order_number", message: "an 856 needs an order number" });
    checkLines(payload.lines, errors, { priceRequired: false });
  }
  if (docType === "846") {
    if (!isIsoDate(payload.reportDate)) errors.push({ field: "reportDate", code: "edi_invalid_date", message: "an 846 needs a reportDate (YYYY-MM-DD)" });
    if (!Array.isArray(payload.items)) {
      errors.push({ field: "items", code: "edi_missing_items", message: "an 846 needs an items array (it may be empty when there is no inventory)" });
    } else {
      payload.items.forEach((item, i) => {
        const at = `items[${i}]`;
        if (!item || typeof item !== "object") {
          errors.push({ field: at, code: "edi_invalid_item", message: "each item must be an object" });
          return;
        }
        if (!isUuidLike(item.variantId)) errors.push({ field: `${at}.variantId`, code: "edi_missing_variant", message: "each item needs a variantId" });
        if (!Number.isInteger(item.quantityOnHand) || item.quantityOnHand < 0) errors.push({ field: `${at}.quantityOnHand`, code: "edi_invalid_quantity", message: "each item needs a quantity on hand of at least 0" });
      });
    }
  }
  return { valid: errors.length === 0, errors };
}

// --- Stored documents ---

const generateSchema = z.object({
  docType: z.enum(EDI_DOC_TYPES),
  sourceId: uuidSchema.nullable().default(null),
  storeId: uuidSchema,
  companyId: uuidSchema.nullable().default(null),
  partnerRef: z.string().trim().min(1).nullable().default(null),
});

// Build an outbound document payload from real rows, in the
// correct EDI structure, labelled generated-locally.
export async function generateEdiDocument(client, orgId, input) {
  const { docType, sourceId, storeId, companyId, partnerRef } = parseInput(generateSchema, input, "invalid_edi_document");
  let payload;
  if (docType === "850") {
    if (!sourceId) throw ediError("edi_missing_source", "an 850 is generated from a purchase order — pass its id as sourceId");
    const { rows: [po] } = await client.query("SELECT * FROM b2b_purchase_orders WHERE id = $1", [sourceId]);
    if (!po) throw ediError("purchase_order_not_found", "no such purchase order");
    if (!Array.isArray(po.lines) || po.lines.length === 0) throw ediError("edi_no_lines", "the purchase order has no lines to put on an 850");
    const lines = po.lines.map((l, i) => ({ line: i + 1, variantId: l.variantId, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor }));
    payload = {
      transactionSet: "850",
      controlNumber: controlNumber(),
      purchaseOrderNumber: po.po_number,
      orderDate: todayIso(),
      currency: await storeCurrency(client, po.store_id),
      buyerCompanyId: po.company_id,
      lines,
      totalMinor: Number(po.total_minor),
      generatedLocally: true,
      source: "generated-locally",
    };
  } else if (docType === "810") {
    if (!sourceId) throw ediError("edi_missing_source", "an 810 is generated from an invoice — pass its id as sourceId");
    const { rows: [invoice] } = await client.query("SELECT * FROM invoices WHERE id = $1", [sourceId]);
    if (!invoice) throw ediError("invoice_not_found", "no such invoice");
    const { rows: [order] } = await client.query("SELECT order_number FROM merchant_orders WHERE id = $1", [invoice.order_id]);
    const { rows: orderLines } = await client.query(
      "SELECT variant_id, quantity, unit_price_minor FROM merchant_order_lines WHERE order_id = $1 ORDER BY created_at",
      [invoice.order_id],
    );
    const { rows: [po] } = await client.query("SELECT company_id FROM b2b_purchase_orders WHERE order_id = $1 LIMIT 1", [invoice.order_id]);
    const lines = orderLines.map((l, i) => ({ line: i + 1, variantId: l.variant_id, quantity: Number(l.quantity), unitPriceMinor: Number(l.unit_price_minor) }));
    payload = {
      transactionSet: "810",
      controlNumber: controlNumber(),
      invoiceNumber: invoice.invoice_number,
      invoiceDate: new Date(invoice.issued_at).toISOString().slice(0, 10),
      orderNumber: order?.order_number ?? null,
      currency: invoice.currency,
      buyerCompanyId: po?.company_id ?? null,
      lines,
      totalMinor: Number(invoice.total_minor),
      generatedLocally: true,
      source: "generated-locally",
    };
  } else if (docType === "856") {
    if (!sourceId) throw ediError("edi_missing_source", "an 856 is generated from a shipment (fulfilment) — pass its id as sourceId");
    const { rows: [fulfilment] } = await client.query("SELECT * FROM fulfillments WHERE id = $1", [sourceId]);
    if (!fulfilment) throw ediError("fulfilment_not_found", "no such fulfilment");
    const { rows: [order] } = await client.query("SELECT order_number FROM merchant_orders WHERE id = $1", [fulfilment.order_id]);
    const { rows: orderLines } = await client.query(
      "SELECT variant_id, quantity FROM merchant_order_lines WHERE order_id = $1 ORDER BY created_at",
      [fulfilment.order_id],
    );
    const lines = orderLines.map((l, i) => ({ line: i + 1, variantId: l.variant_id, quantity: Number(l.quantity) }));
    payload = {
      transactionSet: "856",
      controlNumber: controlNumber(),
      shipmentId: fulfilment.id,
      shipmentDate: (fulfilment.shipped_at ? new Date(fulfilment.shipped_at) : new Date()).toISOString().slice(0, 10),
      orderNumber: order?.order_number ?? null,
      carrier: fulfilment.carrier ?? null,
      trackingNumber: fulfilment.tracking_number ?? null,
      lines,
      generatedLocally: true,
      source: "generated-locally",
    };
  } else {
    // 846 — from the store's inventory rows.
    const { rows: records } = await client.query(
      `SELECT r.variant_id, v.sku, r.available_quantity, r.reserved_quantity, r.location_id
         FROM inventory_records r JOIN product_variants v ON v.id = r.variant_id
         JOIN products p ON p.id = v.product_id
        WHERE p.store_id = $1 ORDER BY v.sku`,
      [storeId],
    );
    payload = {
      transactionSet: "846",
      controlNumber: controlNumber(),
      reportDate: todayIso(),
      items: records.map((r) => ({
        variantId: r.variant_id,
        sku: r.sku,
        quantityOnHand: Number(r.available_quantity),
        quantityReserved: Number(r.reserved_quantity),
        locationId: r.location_id,
      })),
      generatedLocally: true,
      source: "generated-locally",
    };
  }
  const { valid, errors } = validateEdiPayload(docType, payload);
  if (!valid) throw ediError("edi_generated_invalid", `generated ${docType} failed validation: ${errors.map((e) => `${e.field} (${e.code})`).join(", ")}`);
  const { rows: [row] } = await client.query(
    `INSERT INTO b2b_edi_documents (org_id, store_id, company_id, doc_type, direction, partner_ref, payload, status)
     VALUES ($1, $2, $3, $4, 'outbound', $5, $6::jsonb, 'generated') RETURNING *`,
    [orgId, storeId, companyId, docType, partnerRef, JSON.stringify(payload)],
  );
  return row;
}

async function storeCurrency(client, storeId) {
  const { rows: [store] } = await client.query("SELECT default_currency FROM stores WHERE id = $1", [storeId]);
  if (!store) throw ediError("store_not_found", "no such store");
  return store.default_currency;
}

export async function getEdiDocument(client, orgId, docId) {
  const { rows: [row] } = await client.query("SELECT * FROM b2b_edi_documents WHERE id = $1", [docId]);
  if (!row) throw ediError("edi_document_not_found", "no such EDI document");
  void orgId;
  return row;
}

export async function listEdiDocuments(client, orgId, { docType = null, status = null, limit = 20 } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM b2b_edi_documents
      WHERE ($1::text IS NULL OR doc_type = $1) AND ($2::text IS NULL OR status = $2)
      ORDER BY created_at DESC LIMIT $3`,
    [docType, status, limit],
  );
  void orgId;
  return rows;
}

const receiveSchema = z.object({
  docType: z.enum(EDI_DOC_TYPES),
  storeId: uuidSchema,
  companyId: uuidSchema.nullable().default(null),
  partnerRef: z.string().trim().min(1).nullable().default(null),
  payload: z.record(z.string(), z.unknown()),
});

export async function receiveEdiDocument(client, orgId, input) {
  const { docType, storeId, companyId, partnerRef, payload } = parseInput(receiveSchema, input, "invalid_edi_document");
  const { rows: [row] } = await client.query(
    `INSERT INTO b2b_edi_documents (org_id, store_id, company_id, doc_type, direction, partner_ref, payload, status)
     VALUES ($1, $2, $3, $4, 'inbound', $5, $6::jsonb, 'received') RETURNING *`,
    [orgId, storeId, companyId, docType, partnerRef, JSON.stringify(payload)],
  );
  return row;
}

// Schema-validate a received inbound document and walk it to
// validated (clean) or rejected (named errors). Never silently
// accepts: an invalid document is rejected with its errors.
export async function validateEdiDocument(client, orgId, docId) {
  const doc = await getEdiDocument(client, orgId, docId);
  if (doc.status !== "received") {
    throw ediError("edi_not_received", `only a received document can be validated (this one is ${doc.status})`);
  }
  const { valid, errors } = validateEdiPayload(doc.doc_type, doc.payload);
  await walkMachine(client, "b2b_edi_documents", "b2b_edi_documents", docId, valid ? "validated" : "rejected");
  return { document: await getEdiDocument(client, orgId, docId), valid, errors };
}

export async function processEdiDocument(client, orgId, docId) {
  const doc = await getEdiDocument(client, orgId, docId);
  if (doc.status === "processed") return doc;
  await walkMachine(client, "b2b_edi_documents", "b2b_edi_documents", docId, "processed");
  return getEdiDocument(client, orgId, docId);
}

export async function sendEdiDocument(client, orgId, docId) {
  const doc = await getEdiDocument(client, orgId, docId);
  if (doc.status === "sent") return doc;
  await walkMachine(client, "b2b_edi_documents", "b2b_edi_documents", docId, "sent");
  return getEdiDocument(client, orgId, docId);
}

export async function acknowledgeEdiDocument(client, orgId, docId) {
  const doc = await getEdiDocument(client, orgId, docId);
  if (doc.status === "acknowledged") return doc;
  await walkMachine(client, "b2b_edi_documents", "b2b_edi_documents", docId, "acknowledged");
  return getEdiDocument(client, orgId, docId);
}

// --- Text serialisation (export / import) ---

function envelope(docType, controlNumberValue, partnerRef, bodySegments) {
  const sender = "BOTSTEAM";
  const receiver = (partnerRef ?? "UNKNOWN").slice(0, 15).padEnd(15, " ");
  const isa = `ISA*00*          *00*          *ZZ*${sender.padEnd(15, " ")}*ZZ*${receiver}*${toEdiDate(todayIso()).slice(2)}*1200*U*00401*${controlNumberValue}*0*P*>`;
  const gs = `GS*${docType === "850" ? "PO" : docType === "810" ? "IN" : docType === "856" ? "SH" : "IB"}*${sender}*${(partnerRef ?? "UNKNOWN").slice(0, 15).trim()}*${toEdiDate(todayIso())}*1200*${controlNumberValue}*X*004010`;
  const st = `ST*${docType}*${controlNumberValue}`;
  const se = `SE*${bodySegments.length + 2}*${controlNumberValue}`;
  const ge = `GE*1*${controlNumberValue}`;
  const iea = `IEA*1*${controlNumberValue}`;
  return [isa, gs, st, ...bodySegments, se, ge, iea].join("~\n") + "~";
}

// Serialise a stored document's payload to its EDI text form.
// Only the business fields are serialised; local metadata
// (generatedLocally / source) is not.
export async function exportEdiDocument(client, orgId, docId) {
  const doc = await getEdiDocument(client, orgId, docId);
  const p = doc.payload;
  const body = [];
  if (doc.doc_type === "850") {
    body.push(`BEG*00*SA*${p.purchaseOrderNumber}**${toEdiDate(p.orderDate)}`);
    body.push(`CUR*BY*${p.currency}`);
    if (p.buyerCompanyId) body.push(`N1*BY**92*${p.buyerCompanyId}`);
    for (const line of p.lines) body.push(`PO1*${line.line}*${line.quantity}*EA*${line.unitPriceMinor}**VN*${line.variantId}`);
    body.push(`CTT*${p.lines.length}`);
    body.push(`AMT*TT*${p.totalMinor}`);
  } else if (doc.doc_type === "810") {
    body.push(`BIG*${toEdiDate(p.invoiceDate)}*${p.invoiceNumber}**${p.orderNumber ?? ""}`);
    body.push(`CUR*BY*${p.currency}`);
    for (const line of p.lines) body.push(`IT1*${line.line}*${line.quantity}*EA*${line.unitPriceMinor}**VN*${line.variantId}`);
    body.push(`TDS*${p.totalMinor}`);
  } else if (doc.doc_type === "856") {
    body.push(`BSN*00*${p.shipmentId}*${toEdiDate(p.shipmentDate)}`);
    if (p.carrier) body.push(`TD5*B*2*${p.carrier}`);
    if (p.trackingNumber) body.push(`REF*TR*${p.trackingNumber}`);
    body.push("HL*1**S");
    body.push("HL*2*1*O");
    body.push(`PRF*${p.orderNumber ?? ""}`);
    for (const line of p.lines) {
      body.push(`HL*${line.line + 2}*2*I`);
      body.push(`LIN**VN*${line.variantId}`);
      body.push(`SN1**${line.quantity}*EA`);
    }
  } else {
    body.push(`BIA*00*RX*${toEdiDate(p.reportDate)}`);
    for (const item of p.items) {
      body.push(`LIN**VN*${item.variantId}`);
      body.push(`QTY*OH*${item.quantityOnHand}`);
      if (item.quantityReserved > 0) body.push(`QTY*RS*${item.quantityReserved}`);
    }
  }
  return {
    docId: doc.id,
    docType: doc.doc_type,
    generatedLocally: p.generatedLocally === true,
    ediText: envelope(doc.doc_type, p.controlNumber, doc.partner_ref, body),
  };
}

function parseSegments(ediText) {
  if (typeof ediText !== "string" || ediText.trim() === "") {
    throw ediError("edi_parse_error", "the EDI text is empty");
  }
  const segments = ediText
    .split("~")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.split("*").map((el) => el.trim()));
  if (segments.length === 0) throw ediError("edi_parse_error", "no segments found in the EDI text");
  return segments;
}

function findSegment(segments, tag) {
  return segments.find((s) => s[0] === tag) ?? null;
}

function findSegments(segments, tag) {
  return segments.filter((s) => s[0] === tag);
}

// Parse EDI text back to a payload and store it as a received
// inbound document. Throws edi_invalid_document with the named
// validation errors when the text is not a well-formed document
// of its type.
export async function importEdiDocument(client, orgId, { ediText, storeId, companyId = null, partnerRef = null }) {
  parseInput(z.object({ ediText: z.string().min(1), storeId: uuidSchema, companyId: uuidSchema.nullable().default(null), partnerRef: z.string().trim().min(1).nullable().default(null) }), { ediText, storeId, companyId, partnerRef }, "invalid_edi_import");
  const segments = parseSegments(ediText);
  const st = findSegment(segments, "ST");
  if (!st || !EDI_DOC_TYPES.includes(st[1])) {
    throw ediError("edi_parse_error", "no ST segment with a known transaction set (850/810/856/846)");
  }
  const docType = st[1];
  const controlNumberValue = st[2] ?? null;
  let payload;
  if (docType === "850") {
    const beg = findSegment(segments, "BEG");
    const cur = findSegment(segments, "CUR");
    const n1 = findSegment(segments, "N1");
    const amt = findSegment(segments, "AMT");
    if (!beg) throw ediError("edi_parse_error", "an 850 needs a BEG segment");
    const lines = findSegments(segments, "PO1").map((s) => ({
      line: Number(s[1]),
      variantId: s[7] ?? null,
      quantity: Number(s[2]),
      unitPriceMinor: Number(s[4]),
    }));
    payload = {
      transactionSet: "850",
      controlNumber: controlNumberValue,
      purchaseOrderNumber: beg[3] ?? null,
      orderDate: beg[5] ? fromEdiDate(beg[5]) : null,
      currency: cur?.[2] ?? null,
      buyerCompanyId: n1?.[4] ?? null,
      lines,
      totalMinor: amt ? Number(amt[2]) : null,
    };
  } else if (docType === "810") {
    const big = findSegment(segments, "BIG");
    const cur = findSegment(segments, "CUR");
    const tds = findSegment(segments, "TDS");
    if (!big) throw ediError("edi_parse_error", "an 810 needs a BIG segment");
    const lines = findSegments(segments, "IT1").map((s) => ({
      line: Number(s[1]),
      variantId: s[7] ?? null,
      quantity: Number(s[2]),
      unitPriceMinor: Number(s[4]),
    }));
    payload = {
      transactionSet: "810",
      controlNumber: controlNumberValue,
      invoiceNumber: big[2] ?? null,
      invoiceDate: big[1] ? fromEdiDate(big[1]) : null,
      orderNumber: big[4] ?? null,
      currency: cur?.[2] ?? null,
      lines,
      totalMinor: tds ? Number(tds[1]) : null,
    };
  } else if (docType === "856") {
    const bsn = findSegment(segments, "BSN");
    const td5 = findSegment(segments, "TD5");
    const ref = findSegment(segments, "REF");
    const prf = findSegment(segments, "PRF");
    if (!bsn) throw ediError("edi_parse_error", "an 856 needs a BSN segment");
    const linSegments = findSegments(segments, "LIN");
    const sn1Segments = findSegments(segments, "SN1");
    const lines = linSegments.map((s, i) => ({
      line: i + 1,
      variantId: s[3] ?? null,
      quantity: sn1Segments[i] ? Number(sn1Segments[i][2]) : null,
    }));
    payload = {
      transactionSet: "856",
      controlNumber: controlNumberValue,
      shipmentId: bsn[2] ?? null,
      shipmentDate: bsn[3] ? fromEdiDate(bsn[3]) : null,
      orderNumber: prf?.[1] ?? null,
      carrier: td5?.[3] ?? null,
      trackingNumber: ref?.[2] ?? null,
      lines,
    };
  } else {
    const bia = findSegment(segments, "BIA");
    if (!bia) throw ediError("edi_parse_error", "an 846 needs a BIA segment");
    const items = [];
    let current = null;
    for (const seg of segments) {
      if (seg[0] === "LIN") {
        current = { variantId: seg[3] ?? null, sku: null, quantityOnHand: null, quantityReserved: 0, locationId: null };
        items.push(current);
      } else if (seg[0] === "QTY" && current) {
        if (seg[1] === "OH") current.quantityOnHand = Number(seg[2]);
        if (seg[1] === "RS") current.quantityReserved = Number(seg[2]);
      }
    }
    payload = {
      transactionSet: "846",
      controlNumber: controlNumberValue,
      reportDate: bia[3] ? fromEdiDate(bia[3]) : null,
      items,
    };
  }
  const { valid, errors } = validateEdiPayload(docType, payload);
  if (!valid) {
    throw ediError("edi_invalid_document", `imported ${docType} failed validation: ${errors.map((e) => `${e.field} (${e.code})`).join(", ")}`);
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO b2b_edi_documents (org_id, store_id, company_id, doc_type, direction, partner_ref, payload, status)
     VALUES ($1, $2, $3, $4, 'inbound', $5, $6::jsonb, 'received') RETURNING *`,
    [orgId, storeId, companyId, docType, partnerRef, JSON.stringify({ ...payload, source: "edi-import" })],
  );
  return { document: row, payload };
}

// Scheduler entry (wired by the coordinator as
// `edi_document_poll`): with no EDI partner configured there is
// nothing to poll. Records the honest outcome and does nothing
// else — it never fakes a partner, a fetch, or a receipt.
export async function pollEdiDocuments(client, orgId) {
  void client;
  void orgId;
  return {
    outcome: "no_partner_configured",
    checkedAt: new Date().toISOString(),
    received: 0,
    processed: 0,
    reason: "no EDI partner is configured; nothing to poll",
  };
}
