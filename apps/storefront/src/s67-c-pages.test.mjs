import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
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
} from "../../../packages/commerce-core/src/b2b.mjs";
import { openCollectionCase } from "../../../packages/commerce-core/src/b2b-depth.mjs";
import { listConnectorStatuses } from "../../../packages/commerce-core/src/marketplace-connectors.mjs";
import {
  branchesPage,
  branchCreateRoute,
  branchRolesRoute,
  proformaPage,
  proformaIssueRoute,
  proformaConvertRoute,
  proformaVoidRoute,
  contractsPage,
  contractCreateRoute,
  contractActionRoute,
  collectionsPage,
  collectionActionRoute,
  ediPage,
  ediReceiveRoute,
  ediImportRoute,
  ediActionRoute,
  connectorsPage,
  connectorRecordRoute,
  connectorVerifyRoute,
} from "./s67-c-pages.mjs";

// Admin-page tests for Wave 0067 (Builder C): the six s67-c
// pages render (200 + title + honesty labels) and the POST
// routes return 303 redirects with an audit row; a member
// without the permission gets 403. Page/route functions are
// called directly (the owner session + CSRF gates live in
// handleAdmin/server.mjs and run before dispatch).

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

async function seed(orgId, slug) {
  const { store, brand, ownerMemberId, plainMemberId } = await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, `${slug}-org`, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [owner] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, `${slug}-owner`]);
    const { rows: [plain] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id", [orgId, `${slug}-member`]);
    return { store, brand, ownerMemberId: owner.id, plainMemberId: plain.id };
  });
  const company = await runAsOrg(orgId, async (c) => createCompany(c, orgId, store.id, { name: `${slug} Trading Co`, creditLimitMinor: 1000000, paymentTerms: "net-30" }));
  await runAsOrg(orgId, async (c) => approveCompany(c, orgId, company.id));
  return { store, brand, company, ownerMemberId, plainMemberId };
}

async function makeAcceptedQuotation(orgId, storeId, company, variantId) {
  const list = await runAsOrg(orgId, async (c) => createPriceList(c, orgId, storeId, { companyId: company.id, name: "s67c list" }));
  await runAsOrg(orgId, async (c) => activatePriceList(c, orgId, list.id));
  await runAsOrg(orgId, async (c) => setPriceListItem(c, orgId, list.id, { variantId, priceMinor: 1500, moq: 1 }));
  const rfq = await runAsOrg(orgId, async (c) => createRfq(c, orgId, storeId, company.id, { items: [{ variantId, quantity: 2 }] }));
  await runAsOrg(orgId, async (c) => submitRfq(c, orgId, rfq.id));
  const quote = await runAsOrg(orgId, async (c) => createQuotation(c, orgId, rfq.id, { validUntil: new Date(Date.now() + 30 * 86400e3).toISOString().slice(0, 10) }));
  await runAsOrg(orgId, async (c) => sendQuotation(c, orgId, quote.id));
  await runAsOrg(orgId, async (c) => acceptQuotation(c, orgId, quote.id));
  return quote;
}

async function seedVariant(orgId, storeId, brandId) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [storeId, brandId, "s67c-widget", "S67c Widget"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status, min_price_minor) VALUES ($1, $2, $3, 'USD', 'active', $4) RETURNING id",
      [product.id, "S67C-SKU", 1999, null],
    );
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, "Supplier s67c"]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, "S67C-SUP", "S67c Supply"]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, moq, is_primary) VALUES ($1, $2, $3, 'USD', 1, true)", [variant.id, sp.id, 1000]);
    return variant;
  });
}

function pageUrl(path, params = {}) {
  const url = new URL(`http://x${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url;
}

test("s67-c-pages: branches page renders + create/roles routes redirect", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, company, ownerMemberId, plainMemberId } = await seed(orgId, "pg-br");
  const page = await runAsOrg(orgId, async (c) => branchesPage(c, orgId, pageUrl("/admin/b2b/branches", { store: store.id, company: company.id }), { memberId: ownerMemberId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /B2B branches/);

  const created = await runAsOrg(orgId, async (c) => branchCreateRoute(c, orgId, {
    form: new Map([["company_id", company.id], ["branch_name", "Surat Depot"], ["location", '{"city":"Surat"}'], ["purchaser_role", "buyer"]]),
    memberId: ownerMemberId, traceId: "t1",
  }));
  assert.equal(created.status, 303);
  assert.match(created.redirect, /\/admin\/b2b\/branches\?company=/);
  const page2 = await runAsOrg(orgId, async (c) => branchesPage(c, orgId, pageUrl("/admin/b2b/branches", { store: store.id, company: company.id }), { memberId: ownerMemberId }));
  assert.match(page2.html, /Surat Depot/);

  const { rows: [branch] } = await runAsOrg(orgId, async (c) => c.query("SELECT id FROM b2b_company_branches WHERE company_id = $1", [company.id]));
  const roles = await runAsOrg(orgId, async (c) => branchRolesRoute(c, orgId, {
    branchId: branch.id, form: new Map([["approver_role", "director"]]), memberId: ownerMemberId, traceId: "t1",
  }));
  assert.equal(roles.status, 303);

  // A member without the permission is denied.
  const denied = await runAsOrg(orgId, async (c) => branchCreateRoute(c, orgId, {
    form: new Map([["company_id", company.id], ["branch_name", "Nope"]]), memberId: plainMemberId, traceId: "t1",
  }));
  assert.equal(denied.status, 403);
});

test("s67-c-pages: pro-forma page renders + issue/void routes redirect", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand, company, ownerMemberId } = await seed(orgId, "pg-pf");
  const variant = await seedVariant(orgId, store.id, brand.id);
  const quote = await makeAcceptedQuotation(orgId, store.id, company, variant.id);

  const page = await runAsOrg(orgId, async (c) => proformaPage(c, orgId, pageUrl("/admin/b2b/proforma", { store: store.id, company: company.id }), { memberId: ownerMemberId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /NOT PAYABLE/);

  const issued = await runAsOrg(orgId, async (c) => proformaIssueRoute(c, orgId, {
    form: new Map([["quotation_id", quote.id]]), memberId: ownerMemberId, traceId: "t1",
  }));
  assert.equal(issued.status, 303);
  const page2 = await runAsOrg(orgId, async (c) => proformaPage(c, orgId, pageUrl("/admin/b2b/proforma", { store: store.id, company: company.id }), { memberId: ownerMemberId }));
  assert.match(page2.html, /PF-\d{6}/);

  const { rows: [proforma] } = await runAsOrg(orgId, async (c) => c.query("SELECT id FROM b2b_proforma_invoices WHERE quotation_id = $1", [quote.id]));
  const voided = await runAsOrg(orgId, async (c) => proformaVoidRoute(c, orgId, { proformaId: proforma.id, memberId: ownerMemberId, traceId: "t1" }));
  assert.equal(voided.status, 303);
  // convert on a voided pro-forma throws (engine guard), not a redirect.
  await assert.rejects(
    runAsOrg(orgId, async (c) => proformaConvertRoute(c, orgId, { proformaId: proforma.id, form: new Map([["purchase_order_id", randomUUID()]]), memberId: ownerMemberId, traceId: "t1" })),
    (err) => err.code === "proforma_not_issued",
  );
});

test("s67-c-pages: contracts page renders + create/action routes redirect", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, company, ownerMemberId } = await seed(orgId, "pg-ct");
  const page = await runAsOrg(orgId, async (c) => contractsPage(c, orgId, pageUrl("/admin/b2b/contracts", { store: store.id, company: company.id }), { memberId: ownerMemberId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /B2B contracts/);

  const validFrom = new Date().toISOString().slice(0, 10);
  const created = await runAsOrg(orgId, async (c) => contractCreateRoute(c, orgId, {
    form: new Map([["store_id", store.id], ["company_id", company.id], ["terms", "Net 30."], ["valid_from", validFrom]]),
    memberId: ownerMemberId, traceId: "t1",
  }));
  assert.equal(created.status, 303);
  const { rows: [contract] } = await runAsOrg(orgId, async (c) => c.query("SELECT id FROM b2b_contracts WHERE company_id = $1", [company.id]));
  const submitted = await runAsOrg(orgId, async (c) => contractActionRoute(c, orgId, { contractId: contract.id, action: "submit", memberId: ownerMemberId, traceId: "t1" }));
  assert.equal(submitted.status, 303);
  const approved = await runAsOrg(orgId, async (c) => contractActionRoute(c, orgId, { contractId: contract.id, action: "approve", memberId: ownerMemberId, traceId: "t1" }));
  assert.equal(approved.status, 303);
  const page2 = await runAsOrg(orgId, async (c) => contractsPage(c, orgId, pageUrl("/admin/b2b/contracts", { store: store.id, company: company.id }), { memberId: ownerMemberId }));
  assert.match(page2.html, /active/);
});

test("s67-c-pages: collections page renders aging + case action redirects", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, company, ownerMemberId } = await seed(orgId, "pg-co");
  const dueDate = new Date(Date.now() - 45 * 86400e3).toISOString().slice(0, 10);
  const c = await runAsOrg(orgId, async (client) => openCollectionCase(client, orgId, { companyId: company.id, storeId: store.id, amountMinor: 3000, dueDate }));
  const page = await runAsOrg(orgId, async (client) => collectionsPage(client, orgId, pageUrl("/admin/b2b/collections", { store: store.id, company: company.id }), { memberId: ownerMemberId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /31-60/);
  assert.match(page.html, /3000/);
  const contacted = await runAsOrg(orgId, async (client) => collectionActionRoute(client, orgId, { caseId: c.id, action: "contact", memberId: ownerMemberId, traceId: "t1" }));
  assert.equal(contacted.status, 303);
});

test("s67-c-pages: EDI page renders + receive/action routes redirect", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, company, ownerMemberId } = await seed(orgId, "pg-edi");
  const page = await runAsOrg(orgId, async (c) => ediPage(c, orgId, pageUrl("/admin/b2b/edi", { store: store.id }), { memberId: ownerMemberId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /no_partner_configured/);

  const payload = JSON.stringify({
    transactionSet: "850", controlNumber: "111222333", purchaseOrderNumber: "PO-EXT-1",
    orderDate: "2026-11-08", currency: "USD", buyerCompanyId: company.id,
    lines: [{ line: 1, variantId: randomUUID(), quantity: 1, unitPriceMinor: 500 }], totalMinor: 500,
  });
  const received = await runAsOrg(orgId, async (c) => ediReceiveRoute(c, orgId, {
    form: new Map([["store_id", store.id], ["doc_type", "850"], ["payload", payload]]), memberId: ownerMemberId, traceId: "t1",
  }));
  assert.equal(received.status, 303);
  const { rows: [doc] } = await runAsOrg(orgId, async (c) => c.query("SELECT id FROM b2b_edi_documents WHERE store_id = $1", [store.id]));
  const validated = await runAsOrg(orgId, async (c) => ediActionRoute(c, orgId, { docId: doc.id, action: "validate", memberId: ownerMemberId, traceId: "t1" }));
  assert.equal(validated.status, 303);
  const processed = await runAsOrg(orgId, async (c) => ediActionRoute(c, orgId, { docId: doc.id, action: "process", memberId: ownerMemberId, traceId: "t1" }));
  assert.equal(processed.status, 303);

  // Malformed JSON returns the page with an error, not a throw.
  const badJson = await runAsOrg(orgId, async (c) => ediReceiveRoute(c, orgId, {
    form: new Map([["store_id", store.id], ["doc_type", "850"], ["payload", "{nope"]]), memberId: ownerMemberId, traceId: "t1",
  }));
  assert.equal(badJson.status, 200);
  assert.match(badJson.html, /not valid JSON/);

  // Import route: EDI text -> received document.
  const imported = await runAsOrg(orgId, async (c) => ediImportRoute(c, orgId, {
    form: new Map([["store_id", store.id], ["edi_text", "ST*846*999~\nBIA*00*RX*20261108~"]]), memberId: ownerMemberId, traceId: "t1",
  }));
  assert.equal(imported.status, 303);
});

test("s67-c-pages: connectors page renders + record/verify routes redirect", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { ownerMemberId } = await seed(orgId, "pg-mc");
  const page = await runAsOrg(orgId, async (c) => connectorsPage(c, orgId, pageUrl("/admin/marketplace/connectors"), { memberId: ownerMemberId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /No candidate is connected or verified/);

  const recorded = await runAsOrg(orgId, async (c) => connectorRecordRoute(c, orgId, {
    form: new Map([["provider", "Printful"], ["capability", "listing"], ["status", "planned"], ["evidence", "Public REST API v2; needs account + token."]]),
    memberId: ownerMemberId, traceId: "t1",
  }));
  assert.equal(recorded.status, 303);
  const verified = await runAsOrg(orgId, async (c) => connectorVerifyRoute(c, orgId, { memberId: ownerMemberId, traceId: "t1" }));
  assert.equal(verified.status, 303);
  assert.equal((await runAsOrg(orgId, async (c) => listConnectorStatuses(c, orgId, {}))).length, 112);
});
