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
  getEffectiveMoq,
  getCompanyPrice,
  createRfq,
  submitRfq,
  createQuotation,
  sendQuotation,
  acceptQuotation,
  createPurchaseOrder,
  submitPurchaseOrder,
  approvePurchaseOrder,
  convertPurchaseOrderToOrder,
  getCompanyOutstanding,
} from "./b2b.mjs";
import {
  issueProforma,
  convertProforma,
  computeAging,
  getCompanyAging,
} from "./b2b-depth.mjs";

// §63 acceptance #7 (Wave 0067, Builder C): one continuous B2B
// chain — company signup -> approval -> price book -> MOQ ->
// RFQ -> quotation -> PO -> fulfilment -> invoice -> receivable
// -> aging bucket. Every link is the real engine path; the
// aging bucket is computed from the PO's real due date against
// today (the due date is moved 45 days into the past by the
// test, so the bucket is 31-60 — the date itself is real, only
// its position in time is the test's doing).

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

test("acceptance-63-b2b: company signup -> approval -> price book -> MOQ -> RFQ -> quotation -> PO -> fulfilment -> invoice -> receivable -> aging", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand, variant } = await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, "acc63b-org", "Acc63b Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "acc63b-brand", "Acc63b Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "acc63b-store", "Acc63b Store"],
    );
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "acc63b-widget", "Acc63b Widget"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status, min_price_minor) VALUES ($1, $2, $3, 'USD', 'active', $4) RETURNING id",
      [product.id, "ACC63B-SKU", 1999, null],
    );
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, "Supplier acc63b"]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, "ACC63B-SUP", "Acc63b Supply"]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, moq, is_primary) VALUES ($1, $2, $3, 'USD', $4, true)", [variant.id, sp.id, 1000, 5]);
    return { store, brand, variant };
  });

  // 1. Company signup (pending) -> approval (active).
  const company = await runAsOrg(orgId, async (c) => createCompany(c, orgId, store.id, {
    name: "Acc63b Trading Co", creditLimitMinor: 1000000, paymentTerms: "net-30",
  }));
  assert.equal(company.status, "pending");
  const approved = await runAsOrg(orgId, async (c) => approveCompany(c, orgId, company.id));
  assert.equal(approved.status, "active");

  // 2. Price book: company list, active, 1500/unit, MOQ 2.
  const list = await runAsOrg(orgId, async (c) => createPriceList(c, orgId, store.id, { companyId: company.id, name: "Acc63b list" }));
  await runAsOrg(orgId, async (c) => activatePriceList(c, orgId, list.id));
  await runAsOrg(orgId, async (c) => setPriceListItem(c, orgId, list.id, { variantId: variant.id, priceMinor: 1500, moq: 2 }));

  // 3. MOQ: supplier MOQ is 5, list MOQ is 2 — the effective MOQ is 5.
  const moq = await runAsOrg(orgId, async (c) => getEffectiveMoq(c, orgId, company.id, variant.id));
  assert.equal(moq, 5);
  const price = await runAsOrg(orgId, async (c) => getCompanyPrice(c, orgId, store.id, company.id, variant.id));
  assert.equal(price.priceMinor, 1500);
  assert.equal(price.source, "company_list");

  // Below-MOQ RFQ is refused.
  await assert.rejects(
    runAsOrg(orgId, async (c) => createRfq(c, orgId, store.id, company.id, { items: [{ variantId: variant.id, quantity: 2 }] })),
    (err) => err.code === "b2b_below_moq",
  );

  // 4. RFQ (6 units, above MOQ) -> submit.
  const rfq = await runAsOrg(orgId, async (c) => createRfq(c, orgId, store.id, company.id, { items: [{ variantId: variant.id, quantity: 6 }] }));
  assert.equal(rfq.status, "draft");
  await runAsOrg(orgId, async (c) => submitRfq(c, orgId, rfq.id));

  // 5. Quotation: 6 x 1500 = 9000, priced from the company list.
  const quote = await runAsOrg(orgId, async (c) => createQuotation(c, orgId, rfq.id, { validUntil: new Date(Date.now() + 30 * 86400e3).toISOString().slice(0, 10) }));
  assert.equal(Number(quote.total_minor), 9000);
  assert.equal(quote.lines[0].unitPriceMinor, 1500);
  assert.equal(quote.lines[0].priceSource, "company_list");
  await runAsOrg(orgId, async (c) => sendQuotation(c, orgId, quote.id));
  const accepted = await runAsOrg(orgId, async (c) => acceptQuotation(c, orgId, quote.id));
  assert.equal(accepted.status, "accepted");

  // 6. Pro-forma (non-payable) from the accepted quotation.
  const proforma = await runAsOrg(orgId, async (c) => issueProforma(c, orgId, quote.id, {}));
  assert.match(proforma.number, /^PF-\d{6}$/);
  assert.equal(Number(proforma.amount_minor), 9000);

  // 7. PO -> submit -> approve (due date = approval + net-30).
  const po = await runAsOrg(orgId, async (c) => createPurchaseOrder(c, orgId, { quotationId: quote.id, companyId: company.id, storeId: store.id }));
  assert.equal(po.status, "draft");
  assert.equal(Number(po.total_minor), 9000);
  await runAsOrg(orgId, async (c) => submitPurchaseOrder(c, orgId, po.id));
  const approvedPo = await runAsOrg(orgId, async (c) => approvePurchaseOrder(c, orgId, po.id));
  assert.equal(approvedPo.status, "approved");
  assert.ok(approvedPo.due_date, "approval sets the due date from the payment terms");

  // 8. Fulfilment: the PO becomes a merchant order through the single order book.
  const { orderId, orderNumber } = await runAsOrg(orgId, async (c) => convertPurchaseOrderToOrder(c, orgId, po.id));
  assert.match(orderNumber, /^ORD-\d{6}$/);
  const fulfilledPo = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status, order_id FROM b2b_purchase_orders WHERE id = $1", [po.id]);
    return row;
  });
  assert.equal(fulfilledPo.status, "fulfilled");
  assert.equal(fulfilledPo.order_id, orderId);

  // 9. Invoice: the pro-forma converts to a real invoice from the order.
  const converted = await runAsOrg(orgId, async (c) => convertProforma(c, orgId, proforma.id, { purchaseOrderId: po.id }));
  assert.equal(converted.status, "converted");
  const invoice = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT * FROM invoices WHERE id = $1", [converted.converted_invoice_id]);
    return row;
  });
  assert.equal(invoice.status, "issued");
  assert.equal(Number(invoice.total_minor), 9000);
  assert.match(invoice.invoice_number, /^INV-\d{6}$/);

  // 10. Receivable: the company owes 9000 on the unpaid order.
  const outstanding = await runAsOrg(orgId, async (c) => getCompanyOutstanding(c, orgId, company.id));
  assert.equal(outstanding.outstandingMinor, 9000);
  assert.deepEqual(outstanding.overdue, [], "not overdue yet — the due date is 30 days out");

  // 11. Aging bucket: move the real due date 45 days into the past.
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE b2b_purchase_orders SET due_date = CURRENT_DATE - 45 WHERE id = $1", [po.id]);
  });
  const aging = await runAsOrg(orgId, async (c) => computeAging(c, orgId, company.id));
  assert.equal(aging.items.length, 1);
  assert.equal(aging.items[0].poNumber, po.po_number);
  assert.equal(aging.items[0].totalMinor, 9000);
  assert.equal(aging.items[0].daysOverdue, 45);
  assert.equal(aging.items[0].agingBucket, "31-60");
  assert.deepEqual(aging.buckets, { current: 0, "0-30": 0, "31-60": 9000, "61-90": 0, "90+": 0 });
  const summary = await runAsOrg(orgId, async (c) => getCompanyAging(c, orgId, company.id));
  assert.equal(summary.outstandingMinor, 9000);
  const outstandingNow = await runAsOrg(orgId, async (c) => getCompanyOutstanding(c, orgId, company.id));
  assert.equal(outstandingNow.overdue.length, 1);
  assert.equal(outstandingNow.overdue[0].poNumber, po.po_number);
});
