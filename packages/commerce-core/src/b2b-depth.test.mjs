import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  createCompany,
  approveCompany,
  getCompanyWithBranches,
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
  getCompanyOutstanding,
} from "./b2b.mjs";
import {
  createBranch,
  getBranch,
  listBranches,
  getBranchTree,
  setBranchRoles,
  issueProforma,
  getProforma,
  listProformas,
  convertProforma,
  voidProforma,
  createContract,
  getContract,
  submitContractForApproval,
  approveContract,
  rejectContract,
  terminateContract,
  expireContracts,
  computeAging,
  getCompanyAging,
  openCollectionCase,
  getCollectionCase,
  listCollectionCases,
  contactCase,
  promisePayment,
  collectCase,
  writeOffCase,
  scanB2bCollections,
  PROFORMA_NOTE,
} from "./b2b-depth.mjs";

// Real-Postgres tests for Wave 0067 (Builder C) B2B depth:
// parent/branch hierarchy, pro-forma invoices, contracts,
// collections + aging from real due dates, and the collections
// scan scheduler entry.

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

async function seedProduct(orgId, storeId, brandId, slug, { price = 1999, cost = 1000, moq = 1 } = {}) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [storeId, brandId, `${slug}-widget`, `${slug} Widget`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status, min_price_minor) VALUES ($1, $2, $3, 'USD', 'active', $4) RETURNING id",
      [product.id, `${slug}-SKU`, price, null],
    );
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `Supplier ${slug}`]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, `${slug}-SUP`, `${slug} Supply`]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, moq, is_primary) VALUES ($1, $2, $3, 'USD', $4, true)", [variant.id, sp.id, cost, moq]);
    return { product, variant, supplier };
  });
}

async function seedCompany(orgId, storeId, slug, { creditLimitMinor = 1000000 } = {}) {
  const company = await runAsOrg(orgId, async (c) => createCompany(c, orgId, storeId, { name: `${slug} Trading Co`, creditLimitMinor, paymentTerms: "net-30" }));
  await runAsOrg(orgId, async (c) => approveCompany(c, orgId, company.id));
  return company;
}

// Full RFQ -> quotation -> PO chain, PO left approved (due date
// = approval date + 30 days). One PO per call (total 3000).
async function makeApprovedPo(orgId, storeId, company, variantId, slug) {
  const list = await runAsOrg(orgId, async (c) => createPriceList(c, orgId, storeId, { companyId: company.id, name: `${slug} list` }));
  await runAsOrg(orgId, async (c) => activatePriceList(c, orgId, list.id));
  await runAsOrg(orgId, async (c) => setPriceListItem(c, orgId, list.id, { variantId, priceMinor: 1500, moq: 1 }));
  const rfq = await runAsOrg(orgId, async (c) => createRfq(c, orgId, storeId, company.id, { items: [{ variantId, quantity: 2 }] }));
  await runAsOrg(orgId, async (c) => submitRfq(c, orgId, rfq.id));
  const quote = await runAsOrg(orgId, async (c) => createQuotation(c, orgId, rfq.id, { validUntil: new Date(Date.now() + 30 * 86400e3).toISOString().slice(0, 10) }));
  await runAsOrg(orgId, async (c) => sendQuotation(c, orgId, quote.id));
  await runAsOrg(orgId, async (c) => acceptQuotation(c, orgId, quote.id));
  const po = await runAsOrg(orgId, async (c) => createPurchaseOrder(c, orgId, { quotationId: quote.id, companyId: company.id, storeId }));
  await runAsOrg(orgId, async (c) => submitPurchaseOrder(c, orgId, po.id));
  const approved = await runAsOrg(orgId, async (c) => approvePurchaseOrder(c, orgId, po.id));
  return { quote, po: approved };
}

async function setPoDueDate(orgId, poId, daysFromToday) {
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE b2b_purchase_orders SET due_date = CURRENT_DATE + ($1 || ' days')::interval WHERE id = $2", [String(daysFromToday), poId]);
  });
}

test("b2b-depth: migration 0067 state total is 841 with the four new B2B machines", { skip: !hasDb && skipReason }, async () => {
  const { rows: total } = await ctx.owner.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total[0].n, 841, "672 + 63 (0067) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const { rows: machine } = await ctx.owner.query(
    "SELECT entity, COUNT(*)::int AS n FROM state_transitions WHERE entity IN ('b2b_proforma_invoices', 'b2b_contracts', 'b2b_collections', 'b2b_edi_documents') GROUP BY entity ORDER BY entity",
  );
  assert.deepEqual(machine.map((r) => [r.entity, r.n]), [
    ["b2b_collections", 6],
    ["b2b_contracts", 6],
    ["b2b_edi_documents", 8],
    ["b2b_proforma_invoices", 3],
  ]);
});

test("b2b-depth: branches — create, list, tree, roles, validation", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "br");
  const parent = await seedCompany(orgId, store.id, "br-parent");
  const child = await seedCompany(orgId, store.id, "br-child");
  const branch = await runAsOrg(orgId, async (c) => createBranch(c, orgId, {
    companyId: child.id, parentCompanyId: parent.id, branchName: "Surat Depot",
    location: { city: "Surat", country: "IN" }, purchaserRole: "buyer", approverRole: "manager",
  }));
  assert.equal(branch.branch_name, "Surat Depot");
  assert.equal(branch.purchaser_role, "buyer");
  const hq = await runAsOrg(orgId, async (c) => createBranch(c, orgId, { companyId: parent.id, branchName: "HQ" }));
  assert.equal(hq.parent_company_id, null);

  const listed = await runAsOrg(orgId, async (c) => listBranches(c, orgId, child.id));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, branch.id);

  const tree = await runAsOrg(orgId, async (c) => getBranchTree(c, orgId, parent.id));
  assert.equal(tree.companyId, parent.id);
  assert.equal(tree.branches.length, 1);
  assert.equal(tree.branches[0].branch_name, "HQ");
  assert.equal(tree.children.length, 1);
  assert.equal(tree.children[0].companyId, child.id);
  assert.equal(tree.children[0].branches[0].branch_name, "Surat Depot");

  const updated = await runAsOrg(orgId, async (c) => setBranchRoles(c, orgId, branch.id, { approverRole: "director" }));
  assert.equal(updated.approver_role, "director");
  assert.equal(updated.purchaser_role, "buyer");

  // Branch-aware lookup in b2b.mjs.
  const withBranches = await runAsOrg(orgId, async (c) => getCompanyWithBranches(c, orgId, parent.id));
  assert.equal(withBranches.branches.length, 1);
  assert.deepEqual(withBranches.childCompanyIds, [child.id]);

  await assert.rejects(
    runAsOrg(orgId, async (c) => createBranch(c, orgId, { companyId: child.id, parentCompanyId: child.id, branchName: "Loop" })),
    (err) => err.code === "invalid_branch_parent",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => createBranch(c, orgId, { companyId: child.id, branchName: "  " })),
    (err) => err.code === "invalid_branch",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => setBranchRoles(c, orgId, branch.id, {})),
    (err) => err.code === "invalid_branch_roles",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => getBranch(c, orgId, randomUUID())),
    (err) => err.code === "branch_not_found",
  );
});

test("b2b-depth: pro-forma — issue from accepted quotation, watermark, void, convert", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "pf");
  const { variant } = await seedProduct(orgId, store.id, brand.id, "pf");
  const company = await seedCompany(orgId, store.id, "pf");
  const { quote, po } = await makeApprovedPo(orgId, store.id, company, variant.id, "pf");

  const proforma = await runAsOrg(orgId, async (c) => issueProforma(c, orgId, quote.id, {}));
  assert.match(proforma.number, /^PF-\d{6}$/);
  assert.equal(Number(proforma.amount_minor), 3000, "amount must equal the quotation total");
  assert.equal(proforma.currency, "USD");
  assert.equal(proforma.status, "issued");
  assert.equal(proforma.note, PROFORMA_NOTE);
  assert.match(proforma.note, /NOT PAYABLE/);

  // One issued pro-forma per quotation.
  await assert.rejects(
    runAsOrg(orgId, async (c) => issueProforma(c, orgId, quote.id, {})),
    (err) => err.code === "proforma_already_issued",
  );

  // Convert needs the PO turned into an order first.
  await assert.rejects(
    runAsOrg(orgId, async (c) => convertProforma(c, orgId, proforma.id, { purchaseOrderId: po.id })),
    (err) => err.code === "proforma_order_not_created",
  );
  await runAsOrg(orgId, async (c) => convertPurchaseOrderToOrder(c, orgId, po.id));
  const converted = await runAsOrg(orgId, async (c) => convertProforma(c, orgId, proforma.id, { purchaseOrderId: po.id }));
  assert.equal(converted.status, "converted");
  assert.ok(converted.converted_invoice_id);
  const { rows: [invoice] } = await runAsOrg(orgId, async (c) => c.query("SELECT * FROM invoices WHERE id = $1", [converted.converted_invoice_id]));
  assert.equal(invoice.status, "issued");
  assert.equal(Number(invoice.total_minor), 3000);
  assert.match(invoice.invoice_number, /^INV-\d{6}$/);
  // Converting again is idempotent.
  const again = await runAsOrg(orgId, async (c) => convertProforma(c, orgId, proforma.id, { purchaseOrderId: po.id }));
  assert.equal(again.converted_invoice_id, converted.converted_invoice_id);

  // Void path on a second quotation.
  const { quote: quote2 } = await makeApprovedPo(orgId, store.id, company, variant.id, "pf2");
  const proforma2 = await runAsOrg(orgId, async (c) => issueProforma(c, orgId, quote2.id, {}));
  const voided = await runAsOrg(orgId, async (c) => voidProforma(c, orgId, proforma2.id));
  assert.equal(voided.status, "voided");
  await assert.rejects(
    runAsOrg(orgId, async (c) => convertProforma(c, orgId, proforma2.id, { purchaseOrderId: po.id })),
    (err) => err.code === "proforma_not_issued",
  );
  const listed = await runAsOrg(orgId, async (c) => listProformas(c, orgId, company.id));
  assert.equal(listed.length, 2);
  await assert.rejects(
    runAsOrg(orgId, async (c) => getProforma(c, orgId, randomUUID())),
    (err) => err.code === "proforma_not_found",
  );
});

test("b2b-depth: pro-forma refuses a non-accepted quotation", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "pfn");
  const { variant } = await seedProduct(orgId, store.id, brand.id, "pfn");
  const company = await seedCompany(orgId, store.id, "pfn");
  const list = await runAsOrg(orgId, async (c) => createPriceList(c, orgId, store.id, { companyId: company.id, name: "pfn list" }));
  await runAsOrg(orgId, async (c) => activatePriceList(c, orgId, list.id));
  await runAsOrg(orgId, async (c) => setPriceListItem(c, orgId, list.id, { variantId: variant.id, priceMinor: 1500, moq: 1 }));
  const rfq = await runAsOrg(orgId, async (c) => createRfq(c, orgId, store.id, company.id, { items: [{ variantId: variant.id, quantity: 1 }] }));
  await runAsOrg(orgId, async (c) => submitRfq(c, orgId, rfq.id));
  const quote = await runAsOrg(orgId, async (c) => createQuotation(c, orgId, rfq.id, { validUntil: new Date(Date.now() + 30 * 86400e3).toISOString().slice(0, 10) }));
  await assert.rejects(
    runAsOrg(orgId, async (c) => issueProforma(c, orgId, quote.id, {})),
    (err) => err.code === "quotation_not_accepted",
  );
});

test("b2b-depth: contracts — full lifecycle, invalid edges, expiry sweep", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "ct");
  const company = await seedCompany(orgId, store.id, "ct");
  const validFrom = new Date().toISOString().slice(0, 10);
  const validUntil = new Date(Date.now() + 90 * 86400e3).toISOString().slice(0, 10);
  const contract = await runAsOrg(orgId, async (c) => createContract(c, orgId, store.id, {
    companyId: company.id, terms: "Net 30, MOQ 10, price list v1.", validFrom, validUntil,
  }));
  assert.equal(contract.status, "draft");
  assert.equal(contract.version, 1);

  // Approve straight from draft is not an edge.
  await assert.rejects(
    runAsOrg(orgId, async (c) => approveContract(c, orgId, contract.id)),
    (err) => err.code === "invalid_transition",
  );
  const pending = await runAsOrg(orgId, async (c) => submitContractForApproval(c, orgId, contract.id));
  assert.equal(pending.status, "pending_approval");
  const active = await runAsOrg(orgId, async (c) => approveContract(c, orgId, contract.id));
  assert.equal(active.status, "active");
  // Reject from active is not an edge.
  await assert.rejects(
    runAsOrg(orgId, async (c) => rejectContract(c, orgId, contract.id)),
    (err) => err.code === "invalid_transition",
  );
  const terminated = await runAsOrg(orgId, async (c) => terminateContract(c, orgId, contract.id));
  assert.equal(terminated.status, "terminated");

  // Reject path.
  const contract2 = await runAsOrg(orgId, async (c) => createContract(c, orgId, store.id, { companyId: company.id, terms: "v2", validFrom }));
  await runAsOrg(orgId, async (c) => submitContractForApproval(c, orgId, contract2.id));
  const rejected = await runAsOrg(orgId, async (c) => rejectContract(c, orgId, contract2.id));
  assert.equal(rejected.status, "rejected");

  // Expiry sweep: active contract whose valid_until passed.
  const contract3 = await runAsOrg(orgId, async (c) => createContract(c, orgId, store.id, {
    companyId: company.id, terms: "old", validFrom, validUntil,
  }));
  await runAsOrg(orgId, async (c) => submitContractForApproval(c, orgId, contract3.id));
  await runAsOrg(orgId, async (c) => approveContract(c, orgId, contract3.id));
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE b2b_contracts SET valid_until = CURRENT_DATE - 1 WHERE id = $1", [contract3.id]);
  });
  const sweep = await runAsOrg(orgId, async (c) => expireContracts(c, orgId));
  assert.equal(sweep.expired, 1);
  assert.deepEqual(sweep.contractIds, [contract3.id]);
  assert.equal((await runAsOrg(orgId, async (c) => getContract(c, orgId, contract3.id))).status, "expired");
  const sweepAgain = await runAsOrg(orgId, async (c) => expireContracts(c, orgId));
  assert.equal(sweepAgain.expired, 0);

  await assert.rejects(
    runAsOrg(orgId, async (c) => createContract(c, orgId, store.id, { companyId: company.id, terms: "bad", validFrom: validUntil, validUntil: validFrom })),
    (err) => err.code === "invalid_contract_dates",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => getContract(c, orgId, randomUUID())),
    (err) => err.code === "contract_not_found",
  );
});

test("b2b-depth: aging buckets from real PO due dates + collection case lifecycle", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "ag");
  const { variant } = await seedProduct(orgId, store.id, brand.id, "ag");
  const company = await seedCompany(orgId, store.id, "ag");
  const pos = [];
  for (const slug of ["ag-a", "ag-b", "ag-c", "ag-d", "ag-e"]) {
    const { po } = await makeApprovedPo(orgId, store.id, company, variant.id, slug);
    pos.push(po);
  }
  // -5d (0-30), -45d (31-60), -75d (61-90), -120d (90+), +10d (current).
  await setPoDueDate(orgId, pos[0].id, -5);
  await setPoDueDate(orgId, pos[1].id, -45);
  await setPoDueDate(orgId, pos[2].id, -75);
  await setPoDueDate(orgId, pos[3].id, -120);
  await setPoDueDate(orgId, pos[4].id, 10);

  const aging = await runAsOrg(orgId, async (c) => computeAging(c, orgId, company.id));
  assert.deepEqual(aging.buckets, { current: 3000, "0-30": 3000, "31-60": 3000, "61-90": 3000, "90+": 3000 });
  const byBucket = Object.fromEntries(aging.items.map((i) => [i.agingBucket, i]));
  assert.equal(byBucket["0-30"].daysOverdue, 5);
  assert.equal(byBucket["31-60"].daysOverdue, 45);
  assert.equal(byBucket["61-90"].daysOverdue, 75);
  assert.equal(byBucket["90+"].daysOverdue, 120);
  assert.equal(byBucket.current.daysOverdue, -10);
  assert.match(byBucket["0-30"].dueDate, /^\d{4}-\d{2}-\d{2}$/, "due dates come back as ::text");

  const summary = await runAsOrg(orgId, async (c) => getCompanyAging(c, orgId, company.id));
  assert.equal(summary.outstandingMinor, 15000);
  assert.equal(summary.creditLimitMinor, 1000000);

  // Collection case lifecycle on the 45-day-overdue PO.
  const dueDate = byBucket["31-60"].dueDate;
  const c1 = await runAsOrg(orgId, async (c) => openCollectionCase(c, orgId, {
    companyId: company.id, storeId: store.id, poId: pos[1].id, amountMinor: 3000, dueDate,
  }));
  assert.equal(c1.status, "open");
  assert.equal(c1.aging_bucket, "31-60");
  assert.equal(c1.created, true);
  // Re-opening the same PO refreshes instead of duplicating.
  const c1b = await runAsOrg(orgId, async (c) => openCollectionCase(c, orgId, {
    companyId: company.id, storeId: store.id, poId: pos[1].id, amountMinor: 3000, dueDate,
  }));
  assert.equal(c1b.id, c1.id);
  assert.equal(c1b.created, false);
  const listed = await runAsOrg(orgId, async (c) => listCollectionCases(c, orgId, company.id));
  assert.equal(listed.length, 1);

  // collect straight from open is not an edge; promise from open is not an edge.
  await assert.rejects(
    runAsOrg(orgId, async (c) => collectCase(c, orgId, c1.id)),
    (err) => err.code === "invalid_transition",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => promisePayment(c, orgId, c1.id)),
    (err) => err.code === "invalid_transition",
  );
  const contacted = await runAsOrg(orgId, async (c) => contactCase(c, orgId, c1.id));
  assert.equal(contacted.status, "contacted");
  const promised = await runAsOrg(orgId, async (c) => promisePayment(c, orgId, c1.id));
  assert.equal(promised.status, "promised");
  const collected = await runAsOrg(orgId, async (c) => collectCase(c, orgId, c1.id));
  assert.equal(collected.status, "collected");

  // Write-off from open and from contacted.
  const c2 = await runAsOrg(orgId, async (c) => openCollectionCase(c, orgId, {
    companyId: company.id, storeId: store.id, poId: pos[2].id, amountMinor: 3000, dueDate: byBucket["61-90"].dueDate,
  }));
  const writtenOff = await runAsOrg(orgId, async (c) => writeOffCase(c, orgId, c2.id));
  assert.equal(writtenOff.status, "written_off");
  const c3 = await runAsOrg(orgId, async (c) => openCollectionCase(c, orgId, {
    companyId: company.id, storeId: store.id, poId: pos[3].id, amountMinor: 3000, dueDate: byBucket["90+"].dueDate,
  }));
  await runAsOrg(orgId, async (c) => contactCase(c, orgId, c3.id));
  assert.equal((await runAsOrg(orgId, async (c) => writeOffCase(c, orgId, c3.id))).status, "written_off");

  await assert.rejects(
    runAsOrg(orgId, async (c) => getCollectionCase(c, orgId, randomUUID())),
    (err) => err.code === "collection_case_not_found",
  );
});

test("b2b-depth: scanB2bCollections opens cases for newly overdue POs, updates on re-run", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "sc");
  const { variant } = await seedProduct(orgId, store.id, brand.id, "sc");
  const company = await seedCompany(orgId, store.id, "sc");
  const { po: poOverdue } = await makeApprovedPo(orgId, store.id, company, variant.id, "sc-a");
  const { po: poCurrent } = await makeApprovedPo(orgId, store.id, company, variant.id, "sc-b");
  await setPoDueDate(orgId, poOverdue.id, -20);
  await setPoDueDate(orgId, poCurrent.id, 15);

  const first = await runAsOrg(orgId, async (c) => scanB2bCollections(c, orgId));
  assert.equal(first.outcome, "ok");
  assert.equal(first.scanned, 1);
  assert.equal(first.opened, 1);
  assert.equal(first.updated, 0);
  assert.equal(first.paidButCaseOpen, 0);
  const cases = await runAsOrg(orgId, async (c) => listCollectionCases(c, orgId, company.id));
  assert.equal(cases.length, 1);
  assert.equal(cases[0].po_id, poOverdue.id);
  assert.equal(cases[0].aging_bucket, "0-30");

  // Second run refreshes the same case instead of opening another.
  const second = await runAsOrg(orgId, async (c) => scanB2bCollections(c, orgId));
  assert.equal(second.scanned, 1);
  assert.equal(second.opened, 0);
  assert.equal(second.updated, 1);
  assert.equal((await runAsOrg(orgId, async (c) => listCollectionCases(c, orgId, company.id))).length, 1);

  // A PO whose order is paid leaves the scan's scope and is counted, not closed.
  await runAsOrg(orgId, async (c) => convertPurchaseOrderToOrder(c, orgId, poOverdue.id));
  const { rows: [poRow] } = await runAsOrg(orgId, async (c) => c.query("SELECT order_id FROM b2b_purchase_orders WHERE id = $1", [poOverdue.id]));
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE merchant_orders SET status = 'paid' WHERE id = $1", [poRow.order_id]);
  });
  const third = await runAsOrg(orgId, async (c) => scanB2bCollections(c, orgId));
  assert.equal(third.scanned, 0);
  assert.equal(third.paidButCaseOpen, 1);
  assert.match(third.note, /human decides/);
  assert.equal((await runAsOrg(orgId, async (c) => getCollectionCase(c, orgId, cases[0].id))).status, "open");
});

test("b2b-depth: RLS isolation — another org sees nothing", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const { store } = await seedStore(orgA, "rl");
  const company = await seedCompany(orgA, store.id, "rl");
  const branch = await runAsOrg(orgA, async (c) => createBranch(c, orgA, { companyId: company.id, branchName: "A branch" }));
  await seedStore(orgB, "rl-b");

  assert.deepEqual(await runAsOrg(orgB, async (c) => listBranches(c, orgB, company.id)), []);
  await assert.rejects(
    runAsOrg(orgB, async (c) => getBranch(c, orgB, branch.id)),
    (err) => err.code === "branch_not_found",
  );
  await assert.rejects(
    runAsOrg(orgB, async (c) => getCompanyWithBranches(c, orgB, company.id)),
    (err) => err.code === "company_not_found",
  );
  const agingB = await runAsOrg(orgB, async (c) => computeAging(c, orgB, company.id).catch((e) => e));
  assert.equal(agingB.code, "company_not_found");
  const scanB = await runAsOrg(orgB, async (c) => scanB2bCollections(c, orgB));
  assert.equal(scanB.scanned, 0);
});
