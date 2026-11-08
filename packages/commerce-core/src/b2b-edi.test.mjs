import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  createCompany,
  approveCompany,
  createPriceList,
  activatePriceList,
  setPriceListItem,
  createRfq,
  submitRfq,
  createQuotation,
  sendQuotation,
  acceptQuotation,
  createPurchaseOrder,
  submitPurchaseOrder,
  approvePurchaseOrder,
  convertPurchaseOrderToOrder,
} from "./b2b.mjs";
import { issueProforma, convertProforma } from "./b2b-depth.mjs";
import { walkMachine } from "./ai-manager.mjs";
import {
  generateEdiDocument,
  receiveEdiDocument,
  validateEdiDocument,
  validateEdiPayload,
  processEdiDocument,
  sendEdiDocument,
  acknowledgeEdiDocument,
  exportEdiDocument,
  importEdiDocument,
  pollEdiDocuments,
  getEdiDocument,
  listEdiDocuments,
} from "./b2b-edi.mjs";

// Real-Postgres tests for Wave 0067 (Builder C) B2B EDI: 850/810/
// 856/846 generation from real rows, schema validation with
// named errors, the received -> validated/processed and
// generated -> sent -> acknowledged machines, EDI text
// export/import round-trips, and the honest no-partner poll.

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

async function seedStore(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, `${slug}-org`, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { brand, store };
  });
}

async function seedProduct(orgId, storeId, brandId, slug) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [storeId, brandId, `${slug}-widget`, `${slug} Widget`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status, min_price_minor) VALUES ($1, $2, $3, 'USD', 'active', $4) RETURNING id",
      [product.id, `${slug}-SKU`, 1999, null],
    );
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `Supplier ${slug}`]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, `${slug}-SUP`, `${slug} Supply`]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, moq, is_primary) VALUES ($1, $2, $3, 'USD', 1, true)", [variant.id, sp.id, 1000]);
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', 40, 3)", [orgId, variant.id]);
    return { product, variant, supplier };
  });
}

async function seedCompany(orgId, storeId, slug) {
  const company = await runAsOrg(orgId, async (c) => createCompany(c, orgId, storeId, { name: `${slug} Trading Co`, creditLimitMinor: 1000000, paymentTerms: "net-30" }));
  await runAsOrg(orgId, async (c) => approveCompany(c, orgId, company.id));
  return company;
}

// Approved PO + merchant order + real invoice (via the pro-forma
// conversion path) + a shipped fulfilment, for the 810/856 docs.
async function seedFulfilledOrder(orgId, storeId, company, variant, slug) {
  const list = await runAsOrg(orgId, async (c) => createPriceList(c, orgId, storeId, { companyId: company.id, name: `${slug} list` }));
  await runAsOrg(orgId, async (c) => activatePriceList(c, orgId, list.id));
  await runAsOrg(orgId, async (c) => setPriceListItem(c, orgId, list.id, { variantId: variant.id, priceMinor: 1500, moq: 1 }));
  const rfq = await runAsOrg(orgId, async (c) => createRfq(c, orgId, storeId, company.id, { items: [{ variantId: variant.id, quantity: 2 }] }));
  await runAsOrg(orgId, async (c) => submitRfq(c, orgId, rfq.id));
  const quote = await runAsOrg(orgId, async (c) => createQuotation(c, orgId, rfq.id, { validUntil: new Date(Date.now() + 30 * 86400e3).toISOString().slice(0, 10) }));
  await runAsOrg(orgId, async (c) => sendQuotation(c, orgId, quote.id));
  await runAsOrg(orgId, async (c) => acceptQuotation(c, orgId, quote.id));
  const po = await runAsOrg(orgId, async (c) => createPurchaseOrder(c, orgId, { quotationId: quote.id, companyId: company.id, storeId }));
  await runAsOrg(orgId, async (c) => submitPurchaseOrder(c, orgId, po.id));
  await runAsOrg(orgId, async (c) => approvePurchaseOrder(c, orgId, po.id));
  const { orderId, orderNumber } = await runAsOrg(orgId, async (c) => convertPurchaseOrderToOrder(c, orgId, po.id));
  const proforma = await runAsOrg(orgId, async (c) => issueProforma(c, orgId, quote.id, {}));
  const converted = await runAsOrg(orgId, async (c) => convertProforma(c, orgId, proforma.id, { purchaseOrderId: po.id }));
  const fulfilment = await runAsOrg(orgId, async (c) => {
    const { rows: [purchase] } = await c.query(
      "INSERT INTO supplier_purchases (order_id, supplier_id, status, cost_minor, currency) SELECT $1, s.id, 'draft', 2000, 'USD' FROM suppliers s WHERE s.org_id = $2 LIMIT 1 RETURNING id",
      [orderId, orgId],
    );
    const { rows: [f] } = await c.query(
      "INSERT INTO fulfillments (order_id, supplier_purchase_id, status, carrier, tracking_number, shipped_at) VALUES ($1, $2, 'pending', 'DHL', 'TRK-123', now()) RETURNING *",
      [orderId, purchase.id],
    );
    await walkMachine(c, "fulfillments", "fulfillments", f.id, "packed");
    await walkMachine(c, "fulfillments", "fulfillments", f.id, "shipped");
    const { rows: [shipped] } = await c.query("SELECT * FROM fulfillments WHERE id = $1", [f.id]);
    return shipped;
  });
  return { po, orderId, orderNumber, invoiceId: converted.converted_invoice_id, fulfilment };
}

test("b2b-edi: generate 850 from a real PO — payload, label, machine", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "e850");
  const { variant } = await seedProduct(orgId, store.id, brand.id, "e850");
  const company = await seedCompany(orgId, store.id, "e850");
  const { po } = await seedFulfilledOrder(orgId, store.id, company, variant, "e850");
  // A fresh approved PO for the 850 (the fulfilled one works too).
  const doc = await runAsOrg(orgId, async (c) => generateEdiDocument(c, orgId, { docType: "850", sourceId: po.id, storeId: store.id, companyId: company.id }));
  assert.equal(doc.doc_type, "850");
  assert.equal(doc.direction, "outbound");
  assert.equal(doc.status, "generated");
  assert.equal(doc.payload.transactionSet, "850");
  assert.equal(doc.payload.purchaseOrderNumber, po.po_number);
  assert.equal(doc.payload.totalMinor, 3000);
  assert.equal(doc.payload.lines.length, 1);
  assert.equal(doc.payload.lines[0].quantity, 2);
  assert.equal(doc.payload.lines[0].unitPriceMinor, 1500);
  assert.equal(doc.payload.generatedLocally, true);
  assert.equal(doc.payload.source, "generated-locally");
  const { valid, errors } = validateEdiPayload("850", doc.payload);
  assert.equal(valid, true);
  assert.deepEqual(errors, []);

  await assert.rejects(
    runAsOrg(orgId, async (c) => generateEdiDocument(c, orgId, { docType: "850", sourceId: randomUUID(), storeId: store.id })),
    (err) => err.code === "purchase_order_not_found",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => generateEdiDocument(c, orgId, { docType: "999", storeId: store.id })),
    (err) => err.code === "invalid_edi_document",
  );
});

test("b2b-edi: generate 810 / 856 / 846 from real rows", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "eall");
  const { variant } = await seedProduct(orgId, store.id, brand.id, "eall");
  const company = await seedCompany(orgId, store.id, "eall");
  const { invoiceId, fulfilment, orderNumber } = await seedFulfilledOrder(orgId, store.id, company, variant, "eall");

  const doc810 = await runAsOrg(orgId, async (c) => generateEdiDocument(c, orgId, { docType: "810", sourceId: invoiceId, storeId: store.id, companyId: company.id }));
  assert.equal(doc810.payload.transactionSet, "810");
  assert.match(doc810.payload.invoiceNumber, /^INV-\d{6}$/);
  assert.equal(doc810.payload.orderNumber, orderNumber);
  assert.equal(doc810.payload.totalMinor, 3000);
  assert.equal(doc810.payload.lines[0].quantity, 2);

  const doc856 = await runAsOrg(orgId, async (c) => generateEdiDocument(c, orgId, { docType: "856", sourceId: fulfilment.id, storeId: store.id, companyId: company.id }));
  assert.equal(doc856.payload.transactionSet, "856");
  assert.equal(doc856.payload.shipmentId, fulfilment.id);
  assert.equal(doc856.payload.carrier, "DHL");
  assert.equal(doc856.payload.trackingNumber, "TRK-123");
  assert.equal(doc856.payload.lines[0].quantity, 2);

  const doc846 = await runAsOrg(orgId, async (c) => generateEdiDocument(c, orgId, { docType: "846", storeId: store.id, companyId: company.id }));
  assert.equal(doc846.payload.transactionSet, "846");
  assert.equal(doc846.payload.items.length, 1);
  assert.equal(doc846.payload.items[0].variantId, variant.id);
  assert.equal(doc846.payload.items[0].quantityOnHand, 40);
  assert.equal(doc846.payload.items[0].quantityReserved, 3);
  const listed = await runAsOrg(orgId, async (c) => listEdiDocuments(c, orgId, {}));
  assert.equal(listed.length, 3);
});

test("b2b-edi: validateEdiPayload — named errors, never silent", { skip: !hasDb && skipReason }, async () => {
  const good850 = {
    transactionSet: "850", controlNumber: "123456789", purchaseOrderNumber: "PO-000001",
    orderDate: "2026-11-08", currency: "USD", buyerCompanyId: randomUUID(),
    lines: [{ line: 1, variantId: randomUUID(), quantity: 2, unitPriceMinor: 1500 }],
    totalMinor: 3000,
  };
  assert.deepEqual(validateEdiPayload("850", good850), { valid: true, errors: [] });

  const mismatch = { ...good850, totalMinor: 2999 };
  const r1 = validateEdiPayload("850", mismatch);
  assert.equal(r1.valid, false);
  assert.equal(r1.errors[0].code, "edi_total_mismatch");

  const noLines = { ...good850, lines: [] };
  assert.equal(validateEdiPayload("850", noLines).errors[0].code, "edi_missing_lines");

  const badDate = { ...good850, orderDate: "08/11/2026" };
  assert.ok(validateEdiPayload("850", badDate).errors.some((e) => e.code === "edi_invalid_date"));

  const wrongSet = { ...good850, transactionSet: "810" };
  assert.ok(validateEdiPayload("850", wrongSet).errors.some((e) => e.code === "edi_wrong_transaction_set"));

  assert.equal(validateEdiPayload("999", {}).errors[0].code, "edi_unknown_doc_type");
  assert.equal(validateEdiPayload("850", null).errors[0].code, "edi_invalid_payload");

  const bad846 = { transactionSet: "846", controlNumber: "1", reportDate: "2026-11-08", items: [{ variantId: "not-a-uuid", quantityOnHand: -1 }] };
  const r846 = validateEdiPayload("846", bad846);
  assert.equal(r846.valid, false);
  assert.ok(r846.errors.some((e) => e.code === "edi_missing_variant"));
  assert.ok(r846.errors.some((e) => e.code === "edi_invalid_quantity"));

  const empty846 = { transactionSet: "846", controlNumber: "1", reportDate: "2026-11-08", items: [] };
  assert.equal(validateEdiPayload("846", empty846).valid, true, "an 846 with no inventory rows is valid — empty, not guessed");
});

test("b2b-edi: receive -> validate -> process; invalid inbound is rejected with its errors", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "eval");
  const company = await seedCompany(orgId, store.id, "eval");
  const good = {
    transactionSet: "850", controlNumber: "777000111", purchaseOrderNumber: "PO-EXT-9",
    orderDate: "2026-11-08", currency: "USD", buyerCompanyId: company.id,
    lines: [{ line: 1, variantId: randomUUID(), quantity: 1, unitPriceMinor: 500 }],
    totalMinor: 500,
  };
  const doc = await runAsOrg(orgId, async (c) => receiveEdiDocument(c, orgId, { docType: "850", storeId: store.id, companyId: company.id, partnerRef: "ACME", payload: good }));
  assert.equal(doc.direction, "inbound");
  assert.equal(doc.status, "received");
  const validated = await runAsOrg(orgId, async (c) => validateEdiDocument(c, orgId, doc.id));
  assert.equal(validated.valid, true);
  assert.equal(validated.document.status, "validated");
  const processed = await runAsOrg(orgId, async (c) => processEdiDocument(c, orgId, doc.id));
  assert.equal(processed.status, "processed");
  // Validating a processed document is not a step.
  await assert.rejects(
    runAsOrg(orgId, async (c) => validateEdiDocument(c, orgId, doc.id)),
    (err) => err.code === "edi_not_received",
  );

  const bad = { ...good, totalMinor: 1 };
  const badDoc = await runAsOrg(orgId, async (c) => receiveEdiDocument(c, orgId, { docType: "850", storeId: store.id, companyId: company.id, payload: bad }));
  const rejected = await runAsOrg(orgId, async (c) => validateEdiDocument(c, orgId, badDoc.id));
  assert.equal(rejected.valid, false);
  assert.equal(rejected.document.status, "rejected");
  assert.equal(rejected.errors[0].code, "edi_total_mismatch");
});

test("b2b-edi: generated -> sent -> acknowledged; invalid edges fail", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "esnd");
  const { variant } = await seedProduct(orgId, store.id, brand.id, "esnd");
  const company = await seedCompany(orgId, store.id, "esnd");
  const { po } = await seedFulfilledOrder(orgId, store.id, company, variant, "esnd");
  const doc = await runAsOrg(orgId, async (c) => generateEdiDocument(c, orgId, { docType: "850", sourceId: po.id, storeId: store.id }));
  await assert.rejects(
    runAsOrg(orgId, async (c) => acknowledgeEdiDocument(c, orgId, doc.id)),
    (err) => err.code === "invalid_transition",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => processEdiDocument(c, orgId, doc.id)),
    (err) => err.code === "invalid_transition",
  );
  const sent = await runAsOrg(orgId, async (c) => sendEdiDocument(c, orgId, doc.id));
  assert.equal(sent.status, "sent");
  const acked = await runAsOrg(orgId, async (c) => acknowledgeEdiDocument(c, orgId, doc.id));
  assert.equal(acked.status, "acknowledged");
  assert.equal((await runAsOrg(orgId, async (c) => getEdiDocument(c, orgId, doc.id))).status, "acknowledged");
  await assert.rejects(
    runAsOrg(orgId, async (c) => getEdiDocument(c, orgId, randomUUID())),
    (err) => err.code === "edi_document_not_found",
  );
});

test("b2b-edi: export -> import round-trips losslessly for all four types", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "ert");
  const { variant } = await seedProduct(orgId, store.id, brand.id, "ert");
  const company = await seedCompany(orgId, store.id, "ert");
  const { po, invoiceId, fulfilment, orderNumber } = await seedFulfilledOrder(orgId, store.id, company, variant, "ert");

  // 850
  const doc850 = await runAsOrg(orgId, async (c) => generateEdiDocument(c, orgId, { docType: "850", sourceId: po.id, storeId: store.id, companyId: company.id }));
  const text850 = await runAsOrg(orgId, async (c) => exportEdiDocument(c, orgId, doc850.id));
  assert.match(text850.ediText, /ST\*850\*/);
  assert.match(text850.ediText, new RegExp(`BEG\\*00\\*SA\\*${po.po_number}`));
  assert.match(text850.ediText, /PO1\*1\*2\*EA\*1500\*\*VN\*/);
  assert.equal(text850.generatedLocally, true);
  const back850 = await runAsOrg(orgId, async (c) => importEdiDocument(c, orgId, { ediText: text850.ediText, storeId: store.id, companyId: company.id }));
  assert.equal(back850.document.status, "received");
  assert.equal(back850.document.direction, "inbound");
  const p850 = doc850.payload;
  const q850 = back850.payload;
  assert.deepEqual(
    { transactionSet: q850.transactionSet, controlNumber: q850.controlNumber, purchaseOrderNumber: q850.purchaseOrderNumber, orderDate: q850.orderDate, currency: q850.currency, buyerCompanyId: q850.buyerCompanyId, lines: q850.lines, totalMinor: q850.totalMinor },
    { transactionSet: p850.transactionSet, controlNumber: p850.controlNumber, purchaseOrderNumber: p850.purchaseOrderNumber, orderDate: p850.orderDate, currency: p850.currency, buyerCompanyId: p850.buyerCompanyId, lines: p850.lines, totalMinor: p850.totalMinor },
  );

  // 810
  const doc810 = await runAsOrg(orgId, async (c) => generateEdiDocument(c, orgId, { docType: "810", sourceId: invoiceId, storeId: store.id, companyId: company.id }));
  const text810 = await runAsOrg(orgId, async (c) => exportEdiDocument(c, orgId, doc810.id));
  assert.match(text810.ediText, /ST\*810\*/);
  assert.match(text810.ediText, /IT1\*1\*2\*EA\*1500\*\*VN\*/);
  const back810 = await runAsOrg(orgId, async (c) => importEdiDocument(c, orgId, { ediText: text810.ediText, storeId: store.id }));
  assert.deepEqual(
    { transactionSet: back810.payload.transactionSet, controlNumber: back810.payload.controlNumber, invoiceNumber: back810.payload.invoiceNumber, invoiceDate: back810.payload.invoiceDate, orderNumber: back810.payload.orderNumber, currency: back810.payload.currency, lines: back810.payload.lines, totalMinor: back810.payload.totalMinor },
    { transactionSet: doc810.payload.transactionSet, controlNumber: doc810.payload.controlNumber, invoiceNumber: doc810.payload.invoiceNumber, invoiceDate: doc810.payload.invoiceDate, orderNumber: doc810.payload.orderNumber, currency: doc810.payload.currency, lines: doc810.payload.lines, totalMinor: doc810.payload.totalMinor },
  );
  assert.equal(back810.payload.orderNumber, orderNumber);

  // 856
  const doc856 = await runAsOrg(orgId, async (c) => generateEdiDocument(c, orgId, { docType: "856", sourceId: fulfilment.id, storeId: store.id }));
  const text856 = await runAsOrg(orgId, async (c) => exportEdiDocument(c, orgId, doc856.id));
  assert.match(text856.ediText, /ST\*856\*/);
  assert.match(text856.ediText, /REF\*TR\*TRK-123/);
  const back856 = await runAsOrg(orgId, async (c) => importEdiDocument(c, orgId, { ediText: text856.ediText, storeId: store.id }));
  assert.deepEqual(
    { transactionSet: back856.payload.transactionSet, controlNumber: back856.payload.controlNumber, shipmentId: back856.payload.shipmentId, shipmentDate: back856.payload.shipmentDate, orderNumber: back856.payload.orderNumber, carrier: back856.payload.carrier, trackingNumber: back856.payload.trackingNumber, lines: back856.payload.lines },
    { transactionSet: doc856.payload.transactionSet, controlNumber: doc856.payload.controlNumber, shipmentId: doc856.payload.shipmentId, shipmentDate: doc856.payload.shipmentDate, orderNumber: doc856.payload.orderNumber, carrier: doc856.payload.carrier, trackingNumber: doc856.payload.trackingNumber, lines: doc856.payload.lines },
  );

  // 846
  const doc846 = await runAsOrg(orgId, async (c) => generateEdiDocument(c, orgId, { docType: "846", storeId: store.id }));
  const text846 = await runAsOrg(orgId, async (c) => exportEdiDocument(c, orgId, doc846.id));
  assert.match(text846.ediText, /ST\*846\*/);
  assert.match(text846.ediText, /QTY\*OH\*40/);
  const back846 = await runAsOrg(orgId, async (c) => importEdiDocument(c, orgId, { ediText: text846.ediText, storeId: store.id }));
  assert.deepEqual(
    back846.payload.items.map((i) => ({ variantId: i.variantId, quantityOnHand: i.quantityOnHand, quantityReserved: i.quantityReserved })),
    doc846.payload.items.map((i) => ({ variantId: i.variantId, quantityOnHand: i.quantityOnHand, quantityReserved: i.quantityReserved })),
  );
  assert.equal(back846.payload.reportDate, doc846.payload.reportDate);

  // Malformed text and invalid documents fail loudly.
  await assert.rejects(
    runAsOrg(orgId, async (c) => importEdiDocument(c, orgId, { ediText: "not edi at all", storeId: store.id })),
    (err) => err.code === "edi_parse_error",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => importEdiDocument(c, orgId, { ediText: "ST*850*123~", storeId: store.id })),
    (err) => err.code === "edi_parse_error" || err.code === "edi_invalid_document",
  );
});

test("b2b-edi: poll records no_partner_configured and does nothing else; RLS isolation", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const orgB = randomUUID();
  const { store } = await seedStore(orgId, "epol");
  await seedStore(orgB, "epol-b");
  const result = await runAsOrg(orgId, async (c) => pollEdiDocuments(c, orgId));
  assert.equal(result.outcome, "no_partner_configured");
  assert.equal(result.received, 0);
  assert.equal(result.processed, 0);
  assert.match(result.reason, /no EDI partner is configured/);
  // The poll wrote nothing.
  assert.deepEqual(await runAsOrg(orgId, async (c) => listEdiDocuments(c, orgId, {})), []);
  assert.deepEqual(await runAsOrg(orgB, async (c) => listEdiDocuments(c, orgB, {})), []);
});
