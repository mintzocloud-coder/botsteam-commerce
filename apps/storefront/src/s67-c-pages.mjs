// @botsteam-commerce/storefront — Wave 0067 (Builder C), B2B depth
// + EDI + marketplace connectors admin pages.
//
// INTEGRATOR WIRING (admin.mjs — this file changes neither the
// dispatch nor the server; the integrator adds them, exactly as
// for the Wave 0063 CX pages):
//   import { branchesPage, branchCreateRoute, branchRolesRoute,
//     proformaPage, proformaIssueRoute, proformaConvertRoute,
//     proformaVoidRoute, contractsPage, contractCreateRoute,
//     contractActionRoute, collectionsPage, collectionActionRoute,
//     ediPage, ediReceiveRoute, ediImportRoute, ediActionRoute,
//     connectorsPage, connectorRecordRoute, connectorVerifyRoute
//     } from "./s67-c-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0062/0063 routes):
//   //   /admin/b2b/branches                    -> branchCreateRoute
//   //   /admin/b2b/branches/:id/roles          -> branchRolesRoute
//   //   /admin/b2b/proforma                    -> proformaIssueRoute
//   //   /admin/b2b/proforma/:id/convert        -> proformaConvertRoute
//   //   /admin/b2b/proforma/:id/void           -> proformaVoidRoute
//   //   /admin/b2b/contracts                   -> contractCreateRoute
//   //   /admin/b2b/contracts/:id/:action       -> contractActionRoute (submit|approve|reject|terminate)
//   //   /admin/b2b/collections/:id/:action     -> collectionActionRoute (contact|promise|collect|write-off)
//   //   /admin/b2b/edi/receive                 -> ediReceiveRoute
//   //   /admin/b2b/edi/import                  -> ediImportRoute
//   //   /admin/b2b/edi/:id/:action             -> ediActionRoute (send|acknowledge|process)
//   //   /admin/marketplace/connectors          -> connectorRecordRoute
//   //   /admin/marketplace/connectors/verify   -> connectorVerifyRoute
//   // handleAdmin GET:
//   //   /admin/b2b/branches /admin/b2b/proforma /admin/b2b/contracts
//   //   /admin/b2b/collections /admin/b2b/edi /admin/marketplace/connectors
//   // + ADMIN_NAV entries for the six new pages.
//
// Conventions copied from cx-experience-pages.mjs: helpers
// (renderAdminPage / table / getStores / getOrgName /
// writeAdminAudit / denyWithoutPermission) are imported from
// ./admin.mjs — no local copies. The session + CSRF gates live
// in handleAdmin/server.mjs and run BEFORE dispatch, so —
// exactly like the 0062/0063 routes — these route functions
// assume they are called post-CSRF-check and only enforce the
// RBAC permission themselves.
//
// Permissions:
// - branches / pro-forma / contracts / collections:
//   b2b.depth.manage
// - EDI documents: b2b.edi.manage
// - marketplace connectors: b2b.depth.manage (same B2B depth
//   surface; no separate permission was defined for it)
// Page functions take { memberId }: when the wiring passes one,
// the view permission is enforced; when it does not, the page
// renders (the BI GET pattern — the owner session gate already
// ran). A null memberId on a POST route fails closed (denied).
//
// Honesty rules, enforced here, not just in the engines:
// - a pro-forma invoice is labelled PRO-FORMA — NOT PAYABLE on
//   every render; it is never presented as an invoice.
// - EDI documents generated here are labelled generated-locally;
//   the poll outcome (no partner configured) is shown as-is.
// - no connector is shown as connected or verified: the table
//   shows exactly what marketplace_connector_status holds, and
//   the page says no live call has been made for any candidate.

import { escapeHtml } from "./render.mjs";
import {
  renderAdminPage,
  table,
  getStores,
  getOrgName,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
import {
  createBranch,
  listBranches,
  getBranchTree,
  setBranchRoles,
  issueProforma,
  listProformas,
  convertProforma,
  voidProforma,
  createContract,
  listContracts,
  submitContractForApproval,
  approveContract,
  rejectContract,
  terminateContract,
  computeAging,
  listCollectionCases,
  contactCase,
  promisePayment,
  collectCase,
  writeOffCase,
  scanB2bCollections,
  PROFORMA_NOTE,
  B2B_DEPTH_PERMISSION,
  receiveEdiDocument,
  validateEdiDocument,
  processEdiDocument,
  sendEdiDocument,
  acknowledgeEdiDocument,
  exportEdiDocument,
  importEdiDocument,
  pollEdiDocuments,
  B2B_EDI_PERMISSION,
  recordConnectorStatus,
  listConnectorStatuses,
  verifyConnectors,
  CONNECTOR_PROVIDERS,
  CONNECTOR_CAPABILITIES,
} from "@botsteam-commerce/commerce-core";

export const S67_C_PERMISSIONS = {
  depth: B2B_DEPTH_PERMISSION,
  edi: B2B_EDI_PERMISSION,
};

function s67Links() {
  return `<p><a href="/admin/b2b/branches">Branches</a> &middot; <a href="/admin/b2b/proforma">Pro-forma invoices</a> &middot; <a href="/admin/b2b/contracts">Contracts</a> &middot; <a href="/admin/b2b/collections">Collections &amp; aging</a> &middot; <a href="/admin/b2b/edi">EDI</a> &middot; <a href="/admin/marketplace/connectors">Marketplace connectors</a></p>`;
}

async function gateView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, permission);
}

function parseOptionalText(form, name) {
  const raw = (form.get(name) ?? "").trim();
  return raw === "" ? null : raw;
}

async function listCompaniesForStore(client, storeId) {
  const { rows } = await client.query(
    "SELECT id, name, status FROM b2b_companies WHERE store_id = $1 ORDER BY name",
    [storeId],
  );
  return rows;
}

function companyOptions(companies, selectedId) {
  return companies.map((c) => `<option value="${c.id}"${c.id === selectedId ? " selected" : ""}>${escapeHtml(c.name)} (${escapeHtml(c.status)})</option>`).join("");
}

// ---------------------------------------------------------------- branches

/** GET /admin/b2b/branches — parent/branch hierarchy + roles. */
export async function branchesPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, S67_C_PERMISSIONS.depth);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const companies = storeId ? await listCompaniesForStore(client, storeId) : [];
  const companyId = url.searchParams.get("company") || companies[0]?.id || "";
  const branches = companyId ? await listBranches(client, orgId, companyId) : [];
  const tree = companyId ? await getBranchTree(client, orgId, companyId) : null;
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>B2B branches</h1>
<p>Parent/branch company hierarchy. A branch carries a location and a purchaser + approver role; the tree below shows the company, its branches, and its child companies.</p>
${s67Links()}
<form method="get" action="/admin/b2b/branches"><label>Store <select name="store"><option value="">— pick a store —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <button type="submit">Show</button></form>
${storeId ? `
<form method="get" action="/admin/b2b/branches"><input type="hidden" name="store" value="${escapeHtml(storeId)}"><label>Company <select name="company">${companyOptions(companies, companyId)}</select></label> <button type="submit">Show</button></form>
<h2>Branches</h2>
${table(["Branch", "Parent company", "Location", "Purchaser role", "Approver role", ""], branches.map((b) => [
  escapeHtml(b.branch_name),
  b.parent_company_id ? escapeHtml(b.parent_company_id.slice(0, 8)) : "—",
  escapeHtml(JSON.stringify(b.location ?? {})),
  escapeHtml(b.purchaser_role ?? "—"),
  escapeHtml(b.approver_role ?? "—"),
  `<form method="post" action="/admin/b2b/branches/${b.id}/roles" style="display:inline"><input name="approver_role" placeholder="approver role" size="12"> <button type="submit">Set approver</button></form>`,
]))}
${tree ? `<h3>Branch tree</h3><p>Root company ${escapeHtml(tree.companyId.slice(0, 8))}: ${tree.branches.length} branch(es), ${tree.children.length} child compan(ies).</p>` : ""}
<h3>Create a branch</h3>
<form method="post" action="/admin/b2b/branches"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><input type="hidden" name="company_id" value="${escapeHtml(companyId)}">
<p><label>Branch name <input name="branch_name" required></label>
<label>Parent company ID (blank = none) <input name="parent_company_id"></label></p>
<p><label>Location (JSON) <input name="location" value="{}"></label>
<label>Purchaser role <input name="purchaser_role"></label>
<label>Approver role <input name="approver_role"></label></p>
<p><button type="submit">Create branch</button></p></form>
` : "<p>Pick a store to manage its B2B branches.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "B2B branches", body }) };
}

/** POST /admin/b2b/branches — create a branch. */
export async function branchCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_C_PERMISSIONS.depth);
  if (denied) return denied;
  const companyId = (form.get("company_id") ?? "").trim();
  const parentCompanyId = parseOptionalText(form, "parent_company_id");
  let location = {};
  const rawLocation = (form.get("location") ?? "").trim();
  if (rawLocation) location = JSON.parse(rawLocation);
  const branch = await createBranch(client, orgId, {
    companyId,
    parentCompanyId,
    branchName: (form.get("branch_name") ?? "").trim(),
    location,
    purchaserRole: parseOptionalText(form, "purchaser_role"),
    approverRole: parseOptionalText(form, "approver_role"),
  });
  await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_company_branches", entityId: branch.id, action: "b2b_branch_created", details: { companyId, branchName: branch.branch_name }, traceId });
  return { status: 303, redirect: `/admin/b2b/branches?company=${companyId}` };
}

/** POST /admin/b2b/branches/:id/roles — set purchaser/approver roles. */
export async function branchRolesRoute(client, orgId, { branchId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_C_PERMISSIONS.depth);
  if (denied) return denied;
  const branch = await setBranchRoles(client, orgId, branchId, {
    purchaserRole: parseOptionalText(form, "purchaser_role"),
    approverRole: parseOptionalText(form, "approver_role"),
  });
  await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_company_branches", entityId: branch.id, action: "b2b_branch_roles_set", details: { purchaserRole: branch.purchaser_role, approverRole: branch.approver_role }, traceId });
  return { status: 303, redirect: `/admin/b2b/branches?company=${branch.company_id}` };
}

// ---------------------------------------------------------------- pro-forma

/** GET /admin/b2b/proforma — pro-forma invoices (watermarked non-payable). */
export async function proformaPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, S67_C_PERMISSIONS.depth);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const companies = storeId ? await listCompaniesForStore(client, storeId) : [];
  const companyId = url.searchParams.get("company") || companies[0]?.id || "";
  const proformas = companyId ? await listProformas(client, orgId, companyId) : [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Pro-forma invoices</h1>
<p>${escapeHtml(PROFORMA_NOTE)}</p>
${s67Links()}
<form method="get" action="/admin/b2b/proforma"><label>Store <select name="store"><option value="">— pick a store —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <button type="submit">Show</button></form>
${storeId ? `
<form method="get" action="/admin/b2b/proforma"><input type="hidden" name="store" value="${escapeHtml(storeId)}"><label>Company <select name="company">${companyOptions(companies, companyId)}</select></label> <button type="submit">Show</button></form>
<h2>Pro-forma invoices</h2>
${table(["Number", "Amount (minor)", "Currency", "Valid until", "Status", "Converted invoice", ""], proformas.map((p) => [
  escapeHtml(p.number),
  String(p.amount_minor),
  escapeHtml(p.currency),
  p.valid_until ? escapeHtml(new Date(p.valid_until).toISOString().slice(0, 10)) : "—",
  escapeHtml(p.status),
  p.converted_invoice_id ? escapeHtml(p.converted_invoice_id.slice(0, 8)) : "—",
  p.status === "issued"
    ? `<form method="post" action="/admin/b2b/proforma/${p.id}/convert" style="display:inline"><input name="purchase_order_id" placeholder="purchase order ID" size="20" required> <button type="submit">Convert to invoice</button></form> <form method="post" action="/admin/b2b/proforma/${p.id}/void" style="display:inline"><button type="submit">Void</button></form>`
    : "",
]))}
<h3>Issue a pro-forma invoice</h3>
<p>Only from an accepted quotation; the amount is the quotation total.</p>
<form method="post" action="/admin/b2b/proforma"><input type="hidden" name="company_id" value="${escapeHtml(companyId)}">
<p><label>Quotation ID <input name="quotation_id" required></label>
<label>Valid until (blank = none) <input name="valid_until" type="date"></label></p>
<p><button type="submit">Issue pro-forma</button></p></form>
` : "<p>Pick a store to manage its pro-forma invoices.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Pro-forma invoices", body }) };
}

/** POST /admin/b2b/proforma — issue from an accepted quotation. */
export async function proformaIssueRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_C_PERMISSIONS.depth);
  if (denied) return denied;
  const quotationId = (form.get("quotation_id") ?? "").trim();
  const validUntil = parseOptionalText(form, "valid_until");
  const proforma = await issueProforma(client, orgId, quotationId, { validUntil });
  await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_proforma_invoices", entityId: proforma.id, action: "b2b_proforma_issued", details: { number: proforma.number, amountMinor: proforma.amount_minor }, traceId });
  return { status: 303, redirect: `/admin/b2b/proforma?company=${proforma.company_id}` };
}

/** POST /admin/b2b/proforma/:id/convert — convert to a real invoice on PO approval + fulfilment. */
export async function proformaConvertRoute(client, orgId, { proformaId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_C_PERMISSIONS.depth);
  if (denied) return denied;
  const purchaseOrderId = (form.get("purchase_order_id") ?? "").trim();
  const proforma = await convertProforma(client, orgId, proformaId, { purchaseOrderId });
  await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_proforma_invoices", entityId: proforma.id, action: "b2b_proforma_converted", details: { convertedInvoiceId: proforma.converted_invoice_id }, traceId });
  return { status: 303, redirect: `/admin/b2b/proforma?company=${proforma.company_id}` };
}

/** POST /admin/b2b/proforma/:id/void — void an issued pro-forma. */
export async function proformaVoidRoute(client, orgId, { proformaId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_C_PERMISSIONS.depth);
  if (denied) return denied;
  const proforma = await voidProforma(client, orgId, proformaId);
  await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_proforma_invoices", entityId: proforma.id, action: "b2b_proforma_voided", details: { number: proforma.number }, traceId });
  return { status: 303, redirect: `/admin/b2b/proforma?company=${proforma.company_id}` };
}

// ---------------------------------------------------------------- contracts

/** GET /admin/b2b/contracts — contracts + approval workflow. */
export async function contractsPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, S67_C_PERMISSIONS.depth);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const companies = storeId ? await listCompaniesForStore(client, storeId) : [];
  const companyId = url.searchParams.get("company") || companies[0]?.id || "";
  const contracts = companyId ? await listContracts(client, orgId, companyId) : [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>B2B contracts</h1>
<p>Terms + validity + approval: draft → pending approval → active / rejected; active → expired / terminated. Expiry is swept by the scheduler, never guessed here.</p>
${s67Links()}
<form method="get" action="/admin/b2b/contracts"><label>Store <select name="store"><option value="">— pick a store —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <button type="submit">Show</button></form>
${storeId ? `
<form method="get" action="/admin/b2b/contracts"><input type="hidden" name="store" value="${escapeHtml(storeId)}"><label>Company <select name="company">${companyOptions(companies, companyId)}</select></label> <button type="submit">Show</button></form>
<h2>Contracts</h2>
${table(["Version", "Terms", "Valid from", "Valid until", "Status", ""], contracts.map((c) => [
  String(c.version),
  escapeHtml(c.terms.slice(0, 80)),
  escapeHtml(new Date(c.valid_from).toISOString().slice(0, 10)),
  c.valid_until ? escapeHtml(new Date(c.valid_until).toISOString().slice(0, 10)) : "—",
  escapeHtml(c.status),
  ["submit", "approve", "reject", "terminate"].filter((a) =>
    (a === "submit" && c.status === "draft") ||
    ((a === "approve" || a === "reject") && c.status === "pending_approval") ||
    (a === "terminate" && c.status === "active"),
  ).map((a) => `<form method="post" action="/admin/b2b/contracts/${c.id}/${a}" style="display:inline"><button type="submit">${a}</button></form>`).join(" "),
]))}
<h3>Create a contract</h3>
<form method="post" action="/admin/b2b/contracts"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><input type="hidden" name="company_id" value="${escapeHtml(companyId)}">
<p><label>Terms <input name="terms" required size="60"></label></p>
<p><label>Price list ID (blank = none) <input name="price_list_id"></label>
<label>Valid from <input name="valid_from" type="date" required></label>
<label>Valid until (blank = none) <input name="valid_until" type="date"></label></p>
<p><button type="submit">Create contract</button></p></form>
` : "<p>Pick a store to manage its contracts.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "B2B contracts", body }) };
}

/** POST /admin/b2b/contracts — create a draft contract. */
export async function contractCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_C_PERMISSIONS.depth);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  const contract = await createContract(client, orgId, storeId, {
    companyId: (form.get("company_id") ?? "").trim(),
    priceListId: parseOptionalText(form, "price_list_id"),
    terms: (form.get("terms") ?? "").trim(),
    validFrom: (form.get("valid_from") ?? "").trim(),
    validUntil: parseOptionalText(form, "valid_until"),
  });
  await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_contracts", entityId: contract.id, action: "b2b_contract_created", details: { companyId: contract.company_id }, traceId });
  return { status: 303, redirect: `/admin/b2b/contracts?company=${contract.company_id}` };
}

/** POST /admin/b2b/contracts/:id/:action — submit | approve | reject | terminate. */
export async function contractActionRoute(client, orgId, { contractId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_C_PERMISSIONS.depth);
  if (denied) return denied;
  const fn = { submit: submitContractForApproval, approve: approveContract, reject: rejectContract, terminate: terminateContract }[action];
  if (!fn) return { status: 400, html: "<h1>Unknown contract action</h1>" };
  const contract = await fn(client, orgId, contractId);
  await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_contracts", entityId: contract.id, action: `b2b_contract_${action}d`, details: { status: contract.status }, traceId });
  return { status: 303, redirect: `/admin/b2b/contracts?company=${contract.company_id}` };
}

// ---------------------------------------------------------------- collections

/** GET /admin/b2b/collections — aging buckets + collection cases. */
export async function collectionsPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, S67_C_PERMISSIONS.depth);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const companies = storeId ? await listCompaniesForStore(client, storeId) : [];
  const companyId = url.searchParams.get("company") || companies[0]?.id || "";
  const aging = companyId ? await computeAging(client, orgId, companyId) : null;
  const cases = companyId ? await listCollectionCases(client, orgId, companyId) : [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Collections &amp; aging</h1>
<p>Aging buckets are computed from real PO due dates against today. Cases are opened by the collections scan for newly overdue receivables; a case moves open → contacted → promised → collected, or open/contacted → written off.</p>
${s67Links()}
<form method="get" action="/admin/b2b/collections"><label>Store <select name="store"><option value="">— pick a store —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <button type="submit">Show</button></form>
${storeId ? `
<form method="get" action="/admin/b2b/collections"><input type="hidden" name="store" value="${escapeHtml(storeId)}"><label>Company <select name="company">${companyOptions(companies, companyId)}</select></label> <button type="submit">Show</button></form>
${aging ? `<h2>Aging</h2>
${table(["Bucket", "Amount (minor)"], Object.entries(aging.buckets).map(([bucket, amount]) => [escapeHtml(bucket), String(amount)]))}
${aging.items.filter((i) => i.agingBucket === null).length > 0 ? `<p>${aging.items.filter((i) => i.agingBucket === null).length} receivable(s) have no due date — bucket unknown, never guessed.</p>` : ""}` : ""}
<h2>Collection cases</h2>
${table(["PO", "Amount (minor)", "Due date", "Bucket", "Status", ""], cases.map((c) => [
  c.po_id ? escapeHtml(c.po_id.slice(0, 8)) : "—",
  String(c.amount_minor),
  escapeHtml(new Date(c.due_date).toISOString().slice(0, 10)),
  escapeHtml(c.aging_bucket),
  escapeHtml(c.status),
  ["contact", "promise", "collect", "write-off"].filter((a) =>
    (a === "contact" && c.status === "open") ||
    (a === "promise" && c.status === "contacted") ||
    (a === "collect" && c.status === "promised") ||
    (a === "write-off" && (c.status === "open" || c.status === "contacted")),
  ).map((a) => `<form method="post" action="/admin/b2b/collections/${c.id}/${a}" style="display:inline"><button type="submit">${a}</button></form>`).join(" "),
]))}
` : "<p>Pick a store to manage its collections.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Collections & aging", body }) };
}

/** POST /admin/b2b/collections/:id/:action — contact | promise | collect | write-off. */
export async function collectionActionRoute(client, orgId, { caseId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_C_PERMISSIONS.depth);
  if (denied) return denied;
  const fn = { contact: contactCase, promise: promisePayment, collect: collectCase, "write-off": writeOffCase }[action];
  if (!fn) return { status: 400, html: "<h1>Unknown collection action</h1>" };
  const c = await fn(client, orgId, caseId);
  await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_collections", entityId: c.id, action: `b2b_collection_${action === "write-off" ? "written_off" : `${action}ed`}`, details: { status: c.status }, traceId });
  return { status: 303, redirect: `/admin/b2b/collections?company=${c.company_id}` };
}

// ---------------------------------------------------------------- EDI

/** GET /admin/b2b/edi — EDI documents + poll outcome. */
export async function ediPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, S67_C_PERMISSIONS.edi);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const { rows: docs } = storeId
    ? await client.query(
        "SELECT id, doc_type, direction, partner_ref, status, created_at FROM b2b_edi_documents WHERE store_id = $1 ORDER BY created_at DESC LIMIT 100",
        [storeId],
      )
    : { rows: [] };
  const exportId = url.searchParams.get("export") || "";
  let exported = null;
  if (exportId) exported = await exportEdiDocument(client, orgId, exportId);
  const poll = await pollEdiDocuments(client, orgId);
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>EDI documents</h1>
<p>850 purchase orders, 810 invoices, 856 ship notices, 846 inventory — generated and validated locally, labelled generated-locally. No live EDI partner exists: the poll outcome is <strong>${escapeHtml(poll.outcome)}</strong> — ${escapeHtml(poll.reason)}.</p>
${s67Links()}
<form method="get" action="/admin/b2b/edi"><label>Store <select name="store"><option value="">— pick a store —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <button type="submit">Show</button></form>
${storeId ? `
<h2>Documents</h2>
${table(["Type", "Direction", "Partner", "Status", "Created", ""], docs.map((d) => [
  escapeHtml(d.doc_type),
  escapeHtml(d.direction),
  escapeHtml(d.partner_ref ?? "—"),
  escapeHtml(d.status),
  escapeHtml(new Date(d.created_at).toISOString().slice(0, 10)),
  `<a href="/admin/b2b/edi?store=${storeId}&export=${d.id}">Export text</a>` +
  (d.status === "generated" ? ` <form method="post" action="/admin/b2b/edi/${d.id}/send" style="display:inline"><button type="submit">Send</button></form>` : "") +
  (d.status === "sent" ? ` <form method="post" action="/admin/b2b/edi/${d.id}/acknowledge" style="display:inline"><button type="submit">Acknowledge</button></form>` : "") +
  (d.status === "received" ? ` <form method="post" action="/admin/b2b/edi/${d.id}/validate" style="display:inline"><button type="submit">Validate</button></form>` : "") +
  (d.status === "validated" ? ` <form method="post" action="/admin/b2b/edi/${d.id}/process" style="display:inline"><button type="submit">Process</button></form>` : ""),
]))}
${exported ? `<h3>EDI text (${escapeHtml(exported.docType)})</h3><pre>${escapeHtml(exported.ediText)}</pre>` : ""}
<h3>Receive an inbound document (JSON payload)</h3>
<form method="post" action="/admin/b2b/edi/receive"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}">
<p><label>Doc type <select name="doc_type"><option>850</option><option>810</option><option>856</option><option>846</option></select></label>
<label>Partner ref <input name="partner_ref"></label></p>
<p><label>Payload (JSON) <textarea name="payload" rows="4" cols="80" required>{}</textarea></label></p>
<p><button type="submit">Receive document</button></p></form>
<h3>Import EDI text</h3>
<form method="post" action="/admin/b2b/edi/import"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}">
<p><label>Partner ref <input name="partner_ref"></label></p>
<p><label>EDI text <textarea name="edi_text" rows="6" cols="80" required></textarea></label></p>
<p><button type="submit">Import</button></p></form>
` : "<p>Pick a store to manage its EDI documents.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "EDI documents", body }) };
}

/** POST /admin/b2b/edi/receive — receive an inbound document. */
export async function ediReceiveRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_C_PERMISSIONS.edi);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  let payload;
  try {
    payload = JSON.parse((form.get("payload") ?? "").trim() || "{}");
  } catch {
    return ediPage(client, orgId, new URL(`http://x/admin/b2b/edi?store=${storeId}`), { memberId }, "the payload is not valid JSON");
  }
  const doc = await receiveEdiDocument(client, orgId, {
    docType: (form.get("doc_type") ?? "").trim(),
    storeId,
    partnerRef: parseOptionalText(form, "partner_ref"),
    payload,
  });
  await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_edi_documents", entityId: doc.id, action: "b2b_edi_received", details: { docType: doc.doc_type }, traceId });
  return { status: 303, redirect: `/admin/b2b/edi?store=${storeId}` };
}

/** POST /admin/b2b/edi/import — parse EDI text back to a received document. */
export async function ediImportRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_C_PERMISSIONS.edi);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  const { document } = await importEdiDocument(client, orgId, {
    ediText: (form.get("edi_text") ?? "").trim(),
    storeId,
    partnerRef: parseOptionalText(form, "partner_ref"),
  });
  await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_edi_documents", entityId: document.id, action: "b2b_edi_imported", details: { docType: document.doc_type }, traceId });
  return { status: 303, redirect: `/admin/b2b/edi?store=${storeId}` };
}

/** POST /admin/b2b/edi/:id/:action — send | acknowledge | process | validate. */
export async function ediActionRoute(client, orgId, { docId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_C_PERMISSIONS.edi);
  if (denied) return denied;
  let doc;
  if (action === "send") doc = await sendEdiDocument(client, orgId, docId);
  else if (action === "acknowledge") doc = await acknowledgeEdiDocument(client, orgId, docId);
  else if (action === "process") doc = await processEdiDocument(client, orgId, docId);
  else if (action === "validate") {
    const result = await validateEdiDocument(client, orgId, docId);
    doc = result.document;
  } else return { status: 400, html: "<h1>Unknown EDI action</h1>" };
  await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_edi_documents", entityId: doc.id, action: `b2b_edi_${action}d`, details: { status: doc.status }, traceId });
  return { status: 303, redirect: `/admin/b2b/edi?store=${doc.store_id}` };
}

// ---------------------------------------------------------------- connectors

/** GET /admin/marketplace/connectors — §18 connector status registry. */
export async function connectorsPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, S67_C_PERMISSIONS.depth);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const provider = url.searchParams.get("provider") || "";
  const rows = await listConnectorStatuses(client, orgId, { provider: provider || null });
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Marketplace connectors</h1>
<p>Per-candidate status from public documentation (checked 2026-11-08). No candidate is connected or verified: no live call has been made and no adapter is built — every candidate needs an owner-side account, approval or paid plan first. Only the <code>test</code> supplier adapter is verified, and it is not a marketplace candidate.</p>
${s67Links()}
<form method="get" action="/admin/marketplace/connectors"><label>Provider <select name="provider"><option value="">All providers</option>${CONNECTOR_PROVIDERS.map((p) => `<option value="${p}"${p === provider ? " selected" : ""}>${escapeHtml(p)}</option>`).join("")}</select></label> <button type="submit">Show</button></form>
${table(["Provider", "Capability", "Status", "Evidence", "Checked"], rows.map((r) => [
  escapeHtml(r.provider),
  escapeHtml(r.capability),
  escapeHtml(r.status),
  escapeHtml(r.evidence.slice(0, 200)),
  escapeHtml(new Date(r.checked_at).toISOString().slice(0, 10)),
]))}
<h3>Record a status</h3>
<p>Evidence is mandatory — a status without a basis is not recorded.</p>
<form method="post" action="/admin/marketplace/connectors">
<p><label>Provider <select name="provider">${CONNECTOR_PROVIDERS.map((p) => `<option>${p}</option>`).join("")}</select></label>
<label>Capability <select name="capability">${CONNECTOR_CAPABILITIES.map((c) => `<option>${c}</option>`).join("")}</select></label>
<label>Status <select name="status"><option>not_supported</option><option>planned</option><option>sandbox</option><option>connected</option><option>verified</option><option>degraded</option><option>disconnected</option></select></label></p>
<p><label>Evidence <input name="evidence" size="80" required></label></p>
<p><button type="submit">Record status</button></p></form>
<h3>Re-verify all candidates</h3>
<p>Re-records every provider × capability from the research matrix (112 rows). Nothing becomes connected or verified by re-running it.</p>
<form method="post" action="/admin/marketplace/connectors/verify"><button type="submit">Verify all connectors</button></form>
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Marketplace connectors", body }) };
}

/** POST /admin/marketplace/connectors — record one status row. */
export async function connectorRecordRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_C_PERMISSIONS.depth);
  if (denied) return denied;
  const row = await recordConnectorStatus(
    client, orgId,
    (form.get("provider") ?? "").trim(),
    (form.get("capability") ?? "").trim(),
    (form.get("status") ?? "").trim(),
    (form.get("evidence") ?? "").trim(),
  );
  await writeAdminAudit(client, { orgId, memberId, entityType: "marketplace_connector_status", entityId: row.id, action: "marketplace_connector_status_recorded", details: { provider: row.provider, capability: row.capability, status: row.status }, traceId });
  return { status: 303, redirect: `/admin/marketplace/connectors?provider=${row.provider}` };
}

/** POST /admin/marketplace/connectors/verify — re-run the honest verification. */
export async function connectorVerifyRoute(client, orgId, { memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_C_PERMISSIONS.depth);
  if (denied) return denied;
  const result = await verifyConnectors(client, orgId);
  await writeAdminAudit(client, { orgId, memberId, entityType: "marketplace_connector_status", entityId: orgId, action: "marketplace_connectors_verified", details: { recorded: result.recorded, byStatus: result.byStatus }, traceId });
  return { status: 303, redirect: "/admin/marketplace/connectors" };
}
