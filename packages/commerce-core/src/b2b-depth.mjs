// @botsteam-commerce/commerce-core — B2B depth (Wave 0067, Builder C):
// parent/branch company hierarchy, pro-forma invoices, contracts,
// collections + aging from real PO/invoice due dates.
//
// A pro-forma invoice is a quotation document, never a tax invoice
// and never payable: it is issued from an ACCEPTED quotation only,
// its amount must equal the quotation total, and it converts to a
// real invoice (via the existing invoices path) only once the PO
// behind it has been approved AND turned into a merchant order.
// There is a `note` column on b2b_proforma_invoices (migration
// 0067, coordinator amendment), and the non-payable watermark
// (PROFORMA_NOTE) is persisted in it at issuance and rendered
// on the admin page.
//
// Aging buckets are computed in SQL from CURRENT_DATE against real
// due dates (test DB timezone governs the date); a PO with no due
// date has an unknown bucket — null with the reason
// 'due_date_unknown', never a guessed bucket. Money is integer
// minor units. No function here BEGINs or COMMITs.

import { z } from "zod";
import { walkMachine } from "./ai-manager.mjs";
import { getCompany, getCompanyOutstanding } from "./b2b.mjs";

export const B2B_DEPTH_PERMISSION = "b2b.depth.manage";

export const AGING_BUCKETS = ["current", "0-30", "31-60", "61-90", "90+"];

export const PROFORMA_NOTE =
  "PRO-FORMA — NOT PAYABLE — this is a quotation document, not a tax invoice; do not pay against it.";

function b2bDepthError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Zod-validate an input object; a validation failure is a named
// error (never a raw ZodError leaking to a caller).
function parseInput(schema, input, code) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw b2bDepthError(code, `${first.path.join(".") || "input"}: ${first.message}`);
  }
  return parsed.data;
}

const uuidSchema = z.string().uuid();
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected a YYYY-MM-DD date");

async function getStoreCurrency(client, storeId) {
  const { rows: [store] } = await client.query("SELECT default_currency FROM stores WHERE id = $1", [storeId]);
  if (!store) throw b2bDepthError("store_not_found", "no such store");
  return store.default_currency;
}

// Bucket for a due date against CURRENT_DATE, computed in SQL so
// the DB date governs. Returns null when the due date is unknown.
async function bucketForDueDate(client, dueDate) {
  if (dueDate === null || dueDate === undefined) return null;
  const { rows: [row] } = await client.query(
    `SELECT CASE
       WHEN $1::date >= CURRENT_DATE THEN 'current'
       WHEN CURRENT_DATE - $1::date <= 30 THEN '0-30'
       WHEN CURRENT_DATE - $1::date <= 60 THEN '31-60'
       WHEN CURRENT_DATE - $1::date <= 90 THEN '61-90'
       ELSE '90+' END AS bucket`,
    [dueDate],
  );
  return row.bucket;
}

// --- Branches ---

const branchSchema = z.object({
  companyId: uuidSchema,
  parentCompanyId: uuidSchema.nullable().default(null),
  branchName: z.string().trim().min(1, "a branch needs a name"),
  location: z.record(z.string(), z.unknown()).default({}),
  purchaserRole: z.string().trim().min(1).nullable().default(null),
  approverRole: z.string().trim().min(1).nullable().default(null),
});

export async function createBranch(client, orgId, input) {
  const { companyId, parentCompanyId, branchName, location, purchaserRole, approverRole } =
    parseInput(branchSchema, input, "invalid_branch");
  await getCompany(client, orgId, companyId);
  if (parentCompanyId) {
    if (parentCompanyId === companyId) throw b2bDepthError("invalid_branch_parent", "a branch's parent company cannot be the branch's own company");
    await getCompany(client, orgId, parentCompanyId);
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO b2b_company_branches (org_id, company_id, parent_company_id, branch_name, location, purchaser_role, approver_role)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) RETURNING *`,
    [orgId, companyId, parentCompanyId, branchName, JSON.stringify(location), purchaserRole, approverRole],
  );
  return row;
}

export async function getBranch(client, orgId, branchId) {
  const { rows: [row] } = await client.query("SELECT * FROM b2b_company_branches WHERE id = $1", [branchId]);
  if (!row) throw b2bDepthError("branch_not_found", "no such branch");
  void orgId;
  return row;
}

export async function listBranches(client, orgId, companyId, { limit = 50 } = {}) {
  const { rows } = await client.query(
    "SELECT * FROM b2b_company_branches WHERE company_id = $1 ORDER BY branch_name LIMIT $2",
    [companyId, limit],
  );
  void orgId;
  return rows;
}

const branchRolesSchema = z.object({
  purchaserRole: z.string().trim().min(1).nullable().default(null),
  approverRole: z.string().trim().min(1).nullable().default(null),
});

export async function setBranchRoles(client, orgId, branchId, input) {
  const { purchaserRole, approverRole } = parseInput(branchRolesSchema, input, "invalid_branch_roles");
  if (purchaserRole === null && approverRole === null) {
    throw b2bDepthError("invalid_branch_roles", "set at least one of purchaser_role / approver_role");
  }
  const branch = await getBranch(client, orgId, branchId);
  const { rows: [row] } = await client.query(
    `UPDATE b2b_company_branches
        SET purchaser_role = COALESCE($1, purchaser_role),
            approver_role = COALESCE($2, approver_role), updated_at = now()
      WHERE id = $3 RETURNING *`,
    [purchaserRole, approverRole, branch.id],
  );
  return row;
}

// The parent/branch hierarchy as a nested tree. Nodes are
// companies: each node carries its branches and its child
// companies (companies that appear as company_id on a branch row
// whose parent_company_id is this company). A cycle is cut with
// a visited set — a hierarchy that loops is reported, not hung.
export async function getBranchTree(client, orgId, companyId) {
  await getCompany(client, orgId, companyId);
  const { rows } = await client.query(
    "SELECT * FROM b2b_company_branches ORDER BY branch_name",
  );
  void orgId;
  const branchesByCompany = new Map();
  const childrenByParent = new Map();
  for (const branch of rows) {
    if (!branchesByCompany.has(branch.company_id)) branchesByCompany.set(branch.company_id, []);
    branchesByCompany.get(branch.company_id).push(branch);
    if (branch.parent_company_id) {
      if (!childrenByParent.has(branch.parent_company_id)) childrenByParent.set(branch.parent_company_id, new Set());
      childrenByParent.get(branch.parent_company_id).add(branch.company_id);
    }
  }
  const visited = new Set();
  function build(id) {
    if (visited.has(id)) return null;
    visited.add(id);
    const childIds = [...(childrenByParent.get(id) ?? [])].sort();
    return {
      companyId: id,
      branches: branchesByCompany.get(id) ?? [],
      children: childIds.map(build).filter(Boolean),
    };
  }
  return build(companyId);
}

// --- Pro-forma invoices ---

const proformaSchema = z.object({
  validUntil: dateSchema.nullable().default(null),
});

export async function issueProforma(client, orgId, quotationId, input = {}) {
  const { validUntil } = parseInput(proformaSchema, input, "invalid_proforma");
  const { rows: [quote] } = await client.query("SELECT * FROM b2b_quotations WHERE id = $1", [quotationId]);
  if (!quote) throw b2bDepthError("quotation_not_found", "no such quotation");
  if (quote.status !== "accepted") {
    throw b2bDepthError("quotation_not_accepted", `a pro-forma invoice needs an accepted quotation (this one is ${quote.status})`);
  }
  if (validUntil && new Date(validUntil) <= new Date()) {
    throw b2bDepthError("b2b_valid_until_past", "a pro-forma invoice must be valid until a future date");
  }
  const { rows: [existing] } = await client.query(
    "SELECT id FROM b2b_proforma_invoices WHERE quotation_id = $1 AND status = 'issued' LIMIT 1",
    [quotationId],
  );
  if (existing) throw b2bDepthError("proforma_already_issued", "an issued pro-forma invoice already exists for this quotation — void it before issuing another");
  const currency = await getStoreCurrency(client, quote.store_id);
  const { rows: [{ n }] } = await client.query("SELECT nextval('b2b_proforma_number_seq') AS n");
  const number = `PF-${String(n).padStart(6, "0")}`;
  const { rows: [row] } = await client.query(
    `INSERT INTO b2b_proforma_invoices (org_id, store_id, quotation_id, company_id, number, amount_minor, currency, valid_until, note, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'issued') RETURNING *`,
    [orgId, quote.store_id, quotationId, quote.company_id, number, quote.total_minor, currency, validUntil, PROFORMA_NOTE],
  );
  // The amount is the quotation total by construction; the
  // watermark (PROFORMA_NOTE) is persisted in the note column
  // (migration 0067, coordinator amendment) and returned on the row.
  return row;
}

export async function getProforma(client, orgId, proformaId) {
  const { rows: [row] } = await client.query("SELECT * FROM b2b_proforma_invoices WHERE id = $1", [proformaId]);
  if (!row) throw b2bDepthError("proforma_not_found", "no such pro-forma invoice");
  void orgId;
  return row;
}

export async function listProformas(client, orgId, companyId, { limit = 20 } = {}) {
  const { rows } = await client.query(
    "SELECT * FROM b2b_proforma_invoices WHERE company_id = $1 ORDER BY created_at DESC LIMIT $2",
    [companyId, limit],
  );
  void orgId;
  return rows;
}

export async function voidProforma(client, orgId, proformaId) {
  const proforma = await getProforma(client, orgId, proformaId);
  if (proforma.status === "voided") return proforma;
  await walkMachine(client, "b2b_proforma_invoices", "b2b_proforma_invoices", proformaId, "voided");
  return getProforma(client, orgId, proformaId);
}

// Convert an issued pro-forma into a real invoice, on PO approval
// + fulfilment: the PO must reference the same quotation, be
// approved/fulfilled, and already have a merchant order behind
// it. The invoice is issued from the order row through the
// existing invoices path (INV- sequence, amounts snapshotted from
// the order, one invoice per order).
export async function convertProforma(client, orgId, proformaId, { purchaseOrderId }) {
  const proforma = await getProforma(client, orgId, proformaId);
  if (proforma.status === "converted") return proforma;
  if (proforma.status !== "issued") {
    throw b2bDepthError("proforma_not_issued", `only an issued pro-forma invoice converts (this one is ${proforma.status})`);
  }
  const { rows: [po] } = await client.query("SELECT * FROM b2b_purchase_orders WHERE id = $1", [purchaseOrderId]);
  if (!po) throw b2bDepthError("purchase_order_not_found", "no such purchase order");
  if (po.quotation_id !== proforma.quotation_id) {
    throw b2bDepthError("proforma_po_mismatch", "the purchase order belongs to a different quotation than this pro-forma invoice");
  }
  if (po.status !== "approved" && po.status !== "fulfilled") {
    throw b2bDepthError("purchase_order_not_approved", `the purchase order must be approved before its pro-forma converts (it is ${po.status})`);
  }
  if (!po.order_id) {
    throw b2bDepthError("proforma_order_not_created", "the purchase order has no merchant order yet — convert it to an order first, then convert the pro-forma");
  }
  const { rows: [order] } = await client.query(
    "SELECT total_minor, freight_minor, tax_minor, discount_minor, currency, price_quote_id FROM merchant_orders WHERE id = $1",
    [po.order_id],
  );
  if (!order) throw b2bDepthError("order_not_found", "the purchase order's merchant order is missing");
  const { rows: [existingInvoice] } = await client.query("SELECT * FROM invoices WHERE order_id = $1", [po.order_id]);
  let invoice = existingInvoice ?? null;
  if (!invoice) {
    const { rows: [quote] } = await client.query(
      `SELECT q.country AS tax_country, tr.name AS tax_name, tr.rate_bps AS tax_rate_bps
         FROM checkout_price_quotes q LEFT JOIN tax_rules tr ON tr.id = q.tax_rule_id WHERE q.id = $1`,
      [order.price_quote_id],
    );
    const subtotal = Number(order.total_minor) - Number(order.freight_minor) - Number(order.tax_minor) + Number(order.discount_minor);
    const { rows: [created] } = await client.query(
      `INSERT INTO invoices (org_id, store_id, order_id, invoice_number, status, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, currency, tax_rule_name, tax_rate_bps, tax_country, issued_at)
       VALUES ($1, $2, $3, 'INV-' || LPAD(nextval('invoice_number_seq')::text, 6, '0'), 'issued', $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
       RETURNING *`,
      [orgId, po.store_id, po.order_id, subtotal, order.freight_minor, order.tax_minor, order.discount_minor, order.total_minor, order.currency, quote?.tax_name ?? null, quote?.tax_rate_bps ?? null, quote?.tax_country ?? null],
    );
    invoice = created;
  }
  await client.query("UPDATE b2b_proforma_invoices SET converted_invoice_id = $1 WHERE id = $2", [invoice.id, proformaId]);
  await walkMachine(client, "b2b_proforma_invoices", "b2b_proforma_invoices", proformaId, "converted");
  return getProforma(client, orgId, proformaId);
}

// --- Contracts ---

const contractSchema = z.object({
  companyId: uuidSchema,
  priceListId: uuidSchema.nullable().default(null),
  terms: z.string().trim().min(1, "a contract needs terms"),
  validFrom: dateSchema,
  validUntil: dateSchema.nullable().default(null),
});

export async function createContract(client, orgId, storeId, input) {
  const { companyId, priceListId, terms, validFrom, validUntil } = parseInput(contractSchema, input, "invalid_contract");
  await getCompany(client, orgId, companyId);
  if (priceListId) {
    const { rows: [list] } = await client.query("SELECT id FROM b2b_price_lists WHERE id = $1", [priceListId]);
    if (!list) throw b2bDepthError("price_list_not_found", "no such price list");
  }
  if (validUntil && validUntil <= validFrom) {
    throw b2bDepthError("invalid_contract_dates", "valid_until must be after valid_from");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO b2b_contracts (org_id, store_id, company_id, price_list_id, terms, valid_from, valid_until, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft') RETURNING *`,
    [orgId, storeId, companyId, priceListId, terms, validFrom, validUntil],
  );
  return row;
}

export async function getContract(client, orgId, contractId) {
  const { rows: [row] } = await client.query("SELECT * FROM b2b_contracts WHERE id = $1", [contractId]);
  if (!row) throw b2bDepthError("contract_not_found", "no such contract");
  void orgId;
  return row;
}

export async function listContracts(client, orgId, companyId, { limit = 20 } = {}) {
  const { rows } = await client.query(
    "SELECT * FROM b2b_contracts WHERE company_id = $1 ORDER BY created_at DESC LIMIT $2",
    [companyId, limit],
  );
  void orgId;
  return rows;
}

async function walkContract(client, orgId, contractId, to) {
  const contract = await getContract(client, orgId, contractId);
  if (contract.status === to) return contract;
  await walkMachine(client, "b2b_contracts", "b2b_contracts", contractId, to);
  return getContract(client, orgId, contractId);
}

export async function submitContractForApproval(client, orgId, contractId) {
  return walkContract(client, orgId, contractId, "pending_approval");
}

export async function approveContract(client, orgId, contractId) {
  return walkContract(client, orgId, contractId, "active");
}

export async function rejectContract(client, orgId, contractId) {
  return walkContract(client, orgId, contractId, "rejected");
}

export async function terminateContract(client, orgId, contractId) {
  return walkContract(client, orgId, contractId, "terminated");
}

// Sweep active contracts whose valid_until has passed into
// 'expired'. One walk per contract, so the machine is the gate.
export async function expireContracts(client, orgId) {
  const { rows } = await client.query(
    "SELECT id FROM b2b_contracts WHERE status = 'active' AND valid_until IS NOT NULL AND valid_until < CURRENT_DATE ORDER BY valid_until",
  );
  void orgId;
  const expiredIds = [];
  for (const { id } of rows) {
    await walkMachine(client, "b2b_contracts", "b2b_contracts", id, "expired");
    expiredIds.push(id);
  }
  return { expired: expiredIds.length, contractIds: expiredIds };
}

// --- Collections + aging ---

// Aging for one company from real PO due dates vs today. Only
// approved/fulfilled POs whose order is unpaid count as
// receivables (same rule as getCompanyOutstanding). A PO with no
// due date is listed with a null bucket and the reason
// 'due_date_unknown' — never a guessed bucket.
export async function computeAging(client, orgId, companyId) {
  await getCompany(client, orgId, companyId);
  const { rows } = await client.query(
    `SELECT po.id AS po_id, po.po_number, po.total_minor::int AS total_minor,
            po.due_date::text AS due_date,
            CASE WHEN po.due_date IS NULL THEN NULL
                 WHEN po.due_date >= CURRENT_DATE THEN 'current'
                 WHEN CURRENT_DATE - po.due_date <= 30 THEN '0-30'
                 WHEN CURRENT_DATE - po.due_date <= 60 THEN '31-60'
                 WHEN CURRENT_DATE - po.due_date <= 90 THEN '61-90'
                 ELSE '90+' END AS aging_bucket,
            CASE WHEN po.due_date IS NULL THEN NULL
                 ELSE (CURRENT_DATE - po.due_date)::int END AS days_overdue
       FROM b2b_purchase_orders po
       LEFT JOIN merchant_orders o ON o.id = po.order_id
      WHERE po.company_id = $1 AND po.status IN ('approved', 'fulfilled')
        AND (po.order_id IS NULL OR o.status = 'placed')
      ORDER BY po.due_date NULLS LAST, po.po_number`,
    [companyId],
  );
  void orgId;
  const buckets = Object.fromEntries(AGING_BUCKETS.map((b) => [b, 0]));
  const items = rows.map((r) => {
    const item = {
      poId: r.po_id,
      poNumber: r.po_number,
      totalMinor: Number(r.total_minor),
      dueDate: r.due_date,
      daysOverdue: r.days_overdue === null ? null : Number(r.days_overdue),
      agingBucket: r.aging_bucket,
    };
    if (r.aging_bucket) buckets[r.aging_bucket] += Number(r.total_minor);
    else item.reason = "due_date_unknown";
    return item;
  });
  return { companyId, buckets, items };
}

export async function getCompanyAging(client, orgId, companyId) {
  const aging = await computeAging(client, orgId, companyId);
  const outstanding = await getCompanyOutstanding(client, orgId, companyId);
  return { ...aging, outstandingMinor: outstanding.outstandingMinor, creditLimitMinor: outstanding.creditLimitMinor };
}

const collectionCaseSchema = z.object({
  companyId: uuidSchema,
  storeId: uuidSchema,
  poId: uuidSchema.nullable().default(null),
  invoiceId: uuidSchema.nullable().default(null),
  amountMinor: z.number().int().min(0, "the case amount must be a non-negative integer in minor units"),
  dueDate: dateSchema,
});

export async function openCollectionCase(client, orgId, input) {
  const { companyId, storeId, poId, invoiceId, amountMinor, dueDate } =
    parseInput(collectionCaseSchema, input, "invalid_collection_case");
  await getCompany(client, orgId, companyId);
  if (poId) {
    const { rows: [po] } = await client.query("SELECT company_id FROM b2b_purchase_orders WHERE id = $1", [poId]);
    if (!po) throw b2bDepthError("purchase_order_not_found", "no such purchase order");
    if (po.company_id !== companyId) throw b2bDepthError("collection_company_mismatch", "the purchase order belongs to a different company");
  }
  if (invoiceId) {
    const { rows: [invoice] } = await client.query("SELECT id FROM invoices WHERE id = $1", [invoiceId]);
    if (!invoice) throw b2bDepthError("invoice_not_found", "no such invoice");
  }
  const bucket = await bucketForDueDate(client, dueDate);
  if (!bucket) throw b2bDepthError("b2b_due_date_unknown", "a collection case needs a due date to bucket against");
  // One live case per receivable: re-opening the same PO/invoice
  // refreshes the amount, due date and bucket instead of
  // duplicating the case.
  const { rows: [existing] } = await client.query(
    `SELECT * FROM b2b_collections
      WHERE company_id = $1 AND status IN ('open', 'contacted', 'promised')
        AND (($2::uuid IS NOT NULL AND po_id = $2) OR ($3::uuid IS NOT NULL AND invoice_id = $3))
      ORDER BY created_at DESC LIMIT 1`,
    [companyId, poId, invoiceId],
  );
  if (existing) {
    const { rows: [row] } = await client.query(
      `UPDATE b2b_collections SET amount_minor = $1, due_date = $2, aging_bucket = $3, updated_at = now()
        WHERE id = $4 RETURNING *`,
      [amountMinor, dueDate, bucket, existing.id],
    );
    return { ...row, created: false };
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO b2b_collections (org_id, store_id, company_id, po_id, invoice_id, amount_minor, due_date, aging_bucket, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'open') RETURNING *`,
    [orgId, storeId, companyId, poId, invoiceId, amountMinor, dueDate, bucket],
  );
  return { ...row, created: true };
}

export async function getCollectionCase(client, orgId, caseId) {
  const { rows: [row] } = await client.query("SELECT * FROM b2b_collections WHERE id = $1", [caseId]);
  if (!row) throw b2bDepthError("collection_case_not_found", "no such collection case");
  void orgId;
  return row;
}

export async function listCollectionCases(client, orgId, companyId, { limit = 20 } = {}) {
  const { rows } = await client.query(
    "SELECT * FROM b2b_collections WHERE company_id = $1 ORDER BY due_date, created_at DESC LIMIT $2",
    [companyId, limit],
  );
  void orgId;
  return rows;
}

async function walkCollectionCase(client, orgId, caseId, to) {
  const c = await getCollectionCase(client, orgId, caseId);
  if (c.status === to) return c;
  await walkMachine(client, "b2b_collections", "b2b_collections", caseId, to);
  return getCollectionCase(client, orgId, caseId);
}

export async function contactCase(client, orgId, caseId) {
  return walkCollectionCase(client, orgId, caseId, "contacted");
}

export async function promisePayment(client, orgId, caseId) {
  return walkCollectionCase(client, orgId, caseId, "promised");
}

export async function collectCase(client, orgId, caseId) {
  return walkCollectionCase(client, orgId, caseId, "collected");
}

export async function writeOffCase(client, orgId, caseId) {
  return walkCollectionCase(client, orgId, caseId, "written_off");
}

// Scheduler entry (wired by the coordinator as
// `b2b_collections_scan`): finds newly overdue receivables —
// approved/fulfilled POs, unpaid, due date passed — and opens or
// refreshes a collection case for each. Cases for POs that have
// since been paid are counted and left alone: closing them is a
// human decision, not a sweep's.
export async function scanB2bCollections(client, orgId) {
  const { rows: overdue } = await client.query(
    `SELECT po.id AS po_id, po.company_id, po.store_id, po.total_minor::int AS total_minor,
            po.due_date::text AS due_date
       FROM b2b_purchase_orders po
       LEFT JOIN merchant_orders o ON o.id = po.order_id
      WHERE po.status IN ('approved', 'fulfilled')
        AND po.due_date IS NOT NULL AND po.due_date < CURRENT_DATE
        AND (po.order_id IS NULL OR o.status = 'placed')
      ORDER BY po.due_date`,
  );
  void orgId;
  let opened = 0;
  let updated = 0;
  for (const po of overdue) {
    const c = await openCollectionCase(client, orgId, {
      companyId: po.company_id,
      storeId: po.store_id,
      poId: po.po_id,
      amountMinor: Number(po.total_minor),
      dueDate: po.due_date,
    });
    if (c.created) opened += 1;
    else updated += 1;
  }
  const { rows: [{ n: paidButCaseOpen }] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM b2b_collections c
      JOIN b2b_purchase_orders po ON po.id = c.po_id
      LEFT JOIN merchant_orders o ON o.id = po.order_id
     WHERE c.status IN ('open', 'contacted', 'promised')
       AND po.order_id IS NOT NULL AND o.status <> 'placed'`,
  );
  return {
    outcome: "ok",
    scanned: overdue.length,
    opened,
    updated,
    paidButCaseOpen,
    note: paidButCaseOpen > 0
      ? `${paidButCaseOpen} open case(s) belong to POs whose order is no longer unpaid — a human decides whether to collect or write them off; the scan leaves them alone.`
      : null,
  };
}
