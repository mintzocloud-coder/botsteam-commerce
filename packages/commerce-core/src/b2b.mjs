// @botsteam-commerce/commerce-core — Commerce Models, B2B wholesale
// core: company accounts (isolated from D2C customers by RLS — a
// company is never a customers row), approval workflows, customer-
// specific pricing, MOQ enforcement at order time, RFQ → quotation
// → purchase order with payment terms (overdue + credit-limit
// gates), wholesale fulfilment through the single order book, and
// sales-agent commissions from realised margin only.
//
// A purchase order becomes a merchant order through the same
// chain a D2C checkout uses (cart → price quote → checkout session
// → checkout lines → merchant order → lines) so there is one order
// book. The order's customer_id stays NULL and the purchase order
// links it to the company; no D2C customer row is ever created
// for a company.

import { createHash } from "node:crypto";
import { walkMachine } from "./ai-manager.mjs";
import { checkMarginFloor } from "./ai-budgets.mjs";
import { computeOrderMargin } from "./analytics.mjs";
import { hashQuoteInput } from "./pricing.mjs";

export const PAYMENT_TERMS = ["advance", "net-15", "net-30", "net-45", "net-60"];
export const TERM_DAYS = { advance: 0, "net-15": 15, "net-30": 30, "net-45": 45, "net-60": 60 };

function b2bError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function getStoreCurrency(client, storeId) {
  const { rows: [store] } = await client.query("SELECT default_currency FROM stores WHERE id = $1", [storeId]);
  if (!store) throw b2bError("store_not_found", "no such store");
  return store.default_currency;
}

// --- Companies ---

export async function createCompany(client, orgId, storeId, { name, taxId = null, tier = null, billingAddress = {}, creditLimitMinor = 0, paymentTerms = "net-30" }) {
  if (!name || !name.trim()) throw b2bError("invalid_company_name", "a company needs a name");
  if (!PAYMENT_TERMS.includes(paymentTerms)) throw b2bError("invalid_payment_terms", `payment terms must be one of ${PAYMENT_TERMS.join(", ")}`);
  if (!Number.isInteger(creditLimitMinor) || creditLimitMinor < 0) throw b2bError("invalid_credit_limit", "the credit limit must be a non-negative integer in minor units");
  const { rows: [row] } = await client.query(
    `INSERT INTO b2b_companies (org_id, store_id, name, tax_id, tier, billing_address, credit_limit_minor, payment_terms)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8) RETURNING *`,
    [orgId, storeId, name.trim(), taxId, tier, JSON.stringify(billingAddress), creditLimitMinor, paymentTerms],
  );
  return row;
}

export async function getCompany(client, orgId, companyId) {
  const { rows: [row] } = await client.query("SELECT * FROM b2b_companies WHERE id = $1", [companyId]);
  if (!row) throw b2bError("company_not_found", "no such company");
  void orgId;
  return row;
}

export async function listCompanies(client, orgId, storeId, { limit = 20 } = {}) {
  const { rows } = await client.query("SELECT * FROM b2b_companies WHERE store_id = $1 ORDER BY name LIMIT $2", [storeId, limit]);
  void orgId;
  return rows;
}

// Branch-aware company lookup (Wave 0067): the company plus its
// branches and the ids of its child companies (companies that
// appear as company_id on a branch row whose parent_company_id
// is this company). Read-only; existing behaviour untouched.
export async function getCompanyWithBranches(client, orgId, companyId) {
  const company = await getCompany(client, orgId, companyId);
  const { rows: branches } = await client.query(
    "SELECT * FROM b2b_company_branches WHERE company_id = $1 ORDER BY branch_name",
    [companyId],
  );
  const { rows: children } = await client.query(
    "SELECT DISTINCT company_id FROM b2b_company_branches WHERE parent_company_id = $1 ORDER BY company_id",
    [companyId],
  );
  void orgId;
  return { ...company, branches, childCompanyIds: children.map((r) => r.company_id) };
}

async function walkCompany(client, orgId, companyId, to) {
  const company = await getCompany(client, orgId, companyId);
  if (company.status === to) return company;
  await walkMachine(client, "b2b_companies", "b2b_companies", companyId, to);
  return getCompany(client, orgId, companyId);
}

export async function approveCompany(client, orgId, companyId) {
  return walkCompany(client, orgId, companyId, "active");
}

export async function rejectCompany(client, orgId, companyId) {
  return walkCompany(client, orgId, companyId, "rejected");
}

export async function suspendCompany(client, orgId, companyId) {
  return walkCompany(client, orgId, companyId, "suspended");
}

export async function reactivateCompany(client, orgId, companyId) {
  return walkCompany(client, orgId, companyId, "active");
}

function requireActiveCompany(company) {
  if (company.status !== "active") throw b2bError("b2b_company_not_active", `company ${company.name} is ${company.status}, not active`);
}

export async function addCompanyContact(client, orgId, companyId, { name, email, phone = null, role = null, isPrimary = false }) {
  await getCompany(client, orgId, companyId);
  if (!name || !name.trim() || !email || !email.trim()) throw b2bError("invalid_company_contact", "a contact needs a name and an email");
  const { rows: [row] } = await client.query(
    `INSERT INTO b2b_company_contacts (org_id, company_id, name, email, phone, role, is_primary)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [orgId, companyId, name.trim(), email.trim(), phone, role, isPrimary],
  );
  return row;
}

export async function listCompanyContacts(client, orgId, companyId) {
  const { rows } = await client.query("SELECT * FROM b2b_company_contacts WHERE company_id = $1 ORDER BY is_primary DESC, name", [companyId]);
  void orgId;
  return rows;
}

// --- Price lists ---

export async function createPriceList(client, orgId, storeId, { companyId = null, tier = null, name }) {
  if ((companyId === null) === (tier === null)) throw b2bError("invalid_price_list_scope", "a price list is for one company or one tier, never both and never neither");
  if (companyId) await getCompany(client, orgId, companyId);
  if (!name || !name.trim()) throw b2bError("invalid_price_list_name", "a price list needs a name");
  const { rows: [row] } = await client.query(
    "INSERT INTO b2b_price_lists (org_id, store_id, company_id, tier, name) VALUES ($1, $2, $3, $4, $5) RETURNING *",
    [orgId, storeId, companyId, tier, name.trim()],
  );
  return row;
}

export async function getPriceList(client, orgId, priceListId) {
  const { rows: [row] } = await client.query("SELECT * FROM b2b_price_lists WHERE id = $1", [priceListId]);
  if (!row) throw b2bError("price_list_not_found", "no such price list");
  void orgId;
  return row;
}

export async function listPriceLists(client, orgId, storeId) {
  const { rows } = await client.query("SELECT * FROM b2b_price_lists WHERE store_id = $1 ORDER BY name", [storeId]);
  void orgId;
  return rows;
}

export async function activatePriceList(client, orgId, priceListId) {
  const list = await getPriceList(client, orgId, priceListId);
  if (list.status === "active") return list;
  await walkMachine(client, "b2b_price_lists", "b2b_price_lists", priceListId, "active");
  return getPriceList(client, orgId, priceListId);
}

export async function archivePriceList(client, orgId, priceListId) {
  const list = await getPriceList(client, orgId, priceListId);
  if (list.status === "archived") return list;
  await walkMachine(client, "b2b_price_lists", "b2b_price_lists", priceListId, "archived");
  return getPriceList(client, orgId, priceListId);
}

// The floor for a variant: the higher of the active policy's
// margin floor, the variant's own minimum price, and the primary
// offer's cost. No policy and no minimum means the cost is the
// floor — a price below the known cost is never allowed. No cost
// and no minimum means no floor is knowable — null, never zero.
export async function getVariantFloor(client, orgId, variantId) {
  try {
    const check = await checkMarginFloor(client, orgId, { variantId, priceMinor: 0 });
    if (check.floorPriceMinor !== null) return { floorPriceMinor: check.floorPriceMinor, costMinor: check.costMinor, source: "policy_or_variant_minimum" };
    if (check.costMinor !== null) return { floorPriceMinor: check.costMinor, costMinor: check.costMinor, source: "cost" };
    return { floorPriceMinor: null, costMinor: null, source: "unknown" };
  } catch (err) {
    if (err.code !== "no_policy") throw err;
    const { rows: [variant] } = await client.query("SELECT min_price_minor FROM product_variants WHERE id = $1", [variantId]);
    if (!variant) throw b2bError("variant_not_found", "no such variant");
    const { rows: [offer] } = await client.query("SELECT cost_minor FROM supplier_offers WHERE variant_id = $1 AND is_primary = true LIMIT 1", [variantId]);
    const cost = offer ? Number(offer.cost_minor) : null;
    const floor = Math.max(variant.min_price_minor ?? 0, cost ?? 0);
    if (floor === 0) return { floorPriceMinor: null, costMinor: cost, source: "unknown" };
    return { floorPriceMinor: floor, costMinor: cost, source: variant.min_price_minor !== null && variant.min_price_minor > (cost ?? 0) ? "variant_minimum" : "cost" };
  }
}

export async function setPriceListItem(client, orgId, priceListId, { variantId, priceMinor, moq = 1 }) {
  const list = await getPriceList(client, orgId, priceListId);
  if (list.status === "archived") throw b2bError("price_list_archived", "an archived price list cannot change");
  if (!Number.isInteger(priceMinor) || priceMinor < 0) throw b2bError("invalid_price_list_item", "the list price must be a non-negative integer in minor units");
  if (!Number.isInteger(moq) || moq < 1) throw b2bError("invalid_price_list_moq", "the list MOQ must be at least 1");
  const floor = await getVariantFloor(client, orgId, variantId);
  if (floor.floorPriceMinor !== null && priceMinor < floor.floorPriceMinor) {
    throw b2bError("b2b_price_below_floor", `list price ${priceMinor} is below the margin floor ${floor.floorPriceMinor} for this variant`);
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO b2b_price_list_items (org_id, price_list_id, variant_id, price_minor, moq)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (price_list_id, variant_id) DO UPDATE SET price_minor = EXCLUDED.price_minor, moq = EXCLUDED.moq, updated_at = now()
     RETURNING *`,
    [orgId, priceListId, variantId, priceMinor, moq],
  );
  return row;
}

export async function listPriceListItems(client, orgId, priceListId) {
  const { rows } = await client.query("SELECT * FROM b2b_price_list_items WHERE price_list_id = $1 ORDER BY variant_id", [priceListId]);
  void orgId;
  return rows;
}

// The effective MOQ for a company + variant: the higher of the
// supplier's primary-offer MOQ and the company's list MOQ.
export async function getEffectiveMoq(client, orgId, companyId, variantId) {
  const { rows: [offer] } = await client.query(
    "SELECT moq FROM supplier_offers WHERE variant_id = $1 AND is_primary = true LIMIT 1",
    [variantId],
  );
  const supplierMoq = offer ? Number(offer.moq) : 1;
  const { rows: [item] } = await client.query(
    `SELECT i.moq FROM b2b_price_list_items i
       JOIN b2b_price_lists l ON l.id = i.price_list_id
      WHERE l.company_id = $1 AND i.variant_id = $2 AND l.status = 'active' LIMIT 1`,
    [companyId, variantId],
  );
  void orgId;
  return Math.max(supplierMoq, item ? Number(item.moq) : 1);
}

// The effective price for a company + variant: the company's own
// active list first, then the company's tier list, then the store
// price. The answer always says which list applied and why.
export async function getCompanyPrice(client, orgId, storeId, companyId, variantId) {
  const company = await getCompany(client, orgId, companyId);
  const { rows: [variant] } = await client.query(
    `SELECT v.price_minor, v.currency FROM product_variants v
       JOIN products p ON p.id = v.product_id WHERE v.id = $1 AND p.store_id = $2`,
    [variantId, storeId],
  );
  if (!variant) throw b2bError("variant_not_found", "no such variant in this store");
  const { rows: [companyItem] } = await client.query(
    `SELECT i.price_minor, i.moq, l.id AS price_list_id FROM b2b_price_list_items i
       JOIN b2b_price_lists l ON l.id = i.price_list_id
      WHERE l.company_id = $1 AND i.variant_id = $2 AND l.status = 'active' LIMIT 1`,
    [companyId, variantId],
  );
  if (companyItem) return { priceMinor: Number(companyItem.price_minor), moq: Number(companyItem.moq), source: "company_list", priceListId: companyItem.price_list_id, currency: variant.currency };
  if (company.tier) {
    const { rows: [tierItem] } = await client.query(
      `SELECT i.price_minor, i.moq, l.id AS price_list_id FROM b2b_price_list_items i
         JOIN b2b_price_lists l ON l.id = i.price_list_id
        WHERE l.tier = $1 AND l.store_id = $2 AND i.variant_id = $3 AND l.status = 'active' LIMIT 1`,
      [company.tier, storeId, variantId],
    );
    if (tierItem) return { priceMinor: Number(tierItem.price_minor), moq: Number(tierItem.moq), source: "tier_list", priceListId: tierItem.price_list_id, currency: variant.currency };
  }
  return { priceMinor: Number(variant.price_minor), moq: 1, source: "store_price", priceListId: null, currency: variant.currency };
}

// --- RFQ ---

async function validateRfqItems(client, orgId, storeId, companyId, items) {
  if (!Array.isArray(items) || items.length === 0) throw b2bError("invalid_rfq_items", "an RFQ needs at least one line");
  const validated = [];
  const seen = new Set();
  for (const item of items) {
    if (!item.variantId || !Number.isInteger(item.quantity) || item.quantity < 1) throw b2bError("invalid_rfq_items", "each RFQ line needs a variant and a quantity of at least 1");
    if (seen.has(item.variantId)) throw b2bError("invalid_rfq_items", `variant ${item.variantId} appears twice in the RFQ — combine it into one line`);
    seen.add(item.variantId);
    const { rows: [variant] } = await client.query(
      `SELECT v.id FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.id = $1 AND p.store_id = $2`,
      [item.variantId, storeId],
    );
    if (!variant) throw b2bError("variant_not_found", `no such variant in this store: ${item.variantId}`);
    const moq = await getEffectiveMoq(client, orgId, companyId, item.variantId);
    if (item.quantity < moq) throw b2bError("b2b_below_moq", `quantity ${item.quantity} is below the minimum order quantity ${moq} for variant ${item.variantId}`);
    validated.push({ variantId: item.variantId, quantity: item.quantity });
  }
  return validated;
}

export async function createRfq(client, orgId, storeId, companyId, { items }) {
  const company = await getCompany(client, orgId, companyId);
  requireActiveCompany(company);
  const validated = await validateRfqItems(client, orgId, storeId, companyId, items);
  const { rows: [row] } = await client.query(
    "INSERT INTO b2b_rfqs (org_id, store_id, company_id, items) VALUES ($1, $2, $3, $4::jsonb) RETURNING *",
    [orgId, storeId, companyId, JSON.stringify(validated)],
  );
  return row;
}

export async function listRfqs(client, orgId, companyId, { limit = 20 } = {}) {
  const { rows } = await client.query("SELECT * FROM b2b_rfqs WHERE company_id = $1 ORDER BY created_at DESC LIMIT $2", [companyId, limit]);
  void orgId;
  return rows;
}

export async function getRfq(client, orgId, rfqId) {
  const { rows: [row] } = await client.query("SELECT * FROM b2b_rfqs WHERE id = $1", [rfqId]);
  if (!row) throw b2bError("rfq_not_found", "no such RFQ");
  void orgId;
  return row;
}

export async function submitRfq(client, orgId, rfqId) {
  const rfq = await getRfq(client, orgId, rfqId);
  if (rfq.status === "submitted") return rfq;
  await walkMachine(client, "b2b_rfqs", "b2b_rfqs", rfqId, "submitted");
  return getRfq(client, orgId, rfqId);
}

export async function declineRfq(client, orgId, rfqId) {
  const rfq = await getRfq(client, orgId, rfqId);
  if (rfq.status === "declined") return rfq;
  await walkMachine(client, "b2b_rfqs", "b2b_rfqs", rfqId, "declined");
  return getRfq(client, orgId, rfqId);
}

// --- Quotations ---

export async function createQuotation(client, orgId, rfqId, { validUntil }) {
  const rfq = await getRfq(client, orgId, rfqId);
  if (rfq.status !== "submitted") throw b2bError("rfq_not_submitted", `an RFQ must be submitted before it can be quoted (it is ${rfq.status})`);
  const until = new Date(validUntil);
  if (Number.isNaN(until.getTime()) || until <= new Date()) throw b2bError("b2b_valid_until_past", "a quotation must be valid until a future date");
  const lines = [];
  let total = 0;
  let priceListId = null;
  for (const item of rfq.items) {
    const price = await getCompanyPrice(client, orgId, rfq.store_id, rfq.company_id, item.variantId);
    if (price.priceListId) priceListId = price.priceListId;
    const { rows: [offer] } = await client.query(
      "SELECT cost_minor, currency FROM supplier_offers WHERE variant_id = $1 AND is_primary = true LIMIT 1",
      [item.variantId],
    );
    if (!offer) throw b2bError("b2b_landed_cost_unknown", `no primary supplier offer for variant ${item.variantId} — the landed cost is unknown, so no honest quotation can be priced`);
    const floor = await getVariantFloor(client, orgId, item.variantId);
    if (floor.floorPriceMinor !== null && price.priceMinor < floor.floorPriceMinor) {
      throw b2bError("b2b_quote_below_floor", `the effective price ${price.priceMinor} for variant ${item.variantId} is below the margin floor ${floor.floorPriceMinor}`);
    }
    const lineTotal = price.priceMinor * item.quantity;
    total += lineTotal;
    lines.push({
      variantId: item.variantId,
      quantity: item.quantity,
      unitPriceMinor: price.priceMinor,
      lineTotalMinor: lineTotal,
      landedCostMinor: Number(offer.cost_minor),
      floorMinor: floor.floorPriceMinor,
      priceSource: price.source,
      currency: price.currency,
    });
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO b2b_quotations (org_id, store_id, rfq_id, company_id, price_list_id, valid_until, lines, total_minor)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8) RETURNING *`,
    [orgId, rfq.store_id, rfqId, rfq.company_id, priceListId, until.toISOString().slice(0, 10), JSON.stringify(lines), total],
  );
  await walkMachine(client, "b2b_rfqs", "b2b_rfqs", rfqId, "quoted");
  return row;
}

export async function listQuotations(client, orgId, companyId, { limit = 20 } = {}) {
  const { rows } = await client.query("SELECT * FROM b2b_quotations WHERE company_id = $1 ORDER BY created_at DESC LIMIT $2", [companyId, limit]);
  void orgId;
  return rows;
}

export async function getQuotation(client, orgId, quotationId) {
  const { rows: [row] } = await client.query("SELECT * FROM b2b_quotations WHERE id = $1", [quotationId]);
  if (!row) throw b2bError("quotation_not_found", "no such quotation");
  void orgId;
  return row;
}

export async function sendQuotation(client, orgId, quotationId) {
  const quote = await getQuotation(client, orgId, quotationId);
  if (quote.status === "sent") return quote;
  await walkMachine(client, "b2b_quotations", "b2b_quotations", quotationId, "sent");
  return getQuotation(client, orgId, quotationId);
}

export async function acceptQuotation(client, orgId, quotationId) {
  const quote = await getQuotation(client, orgId, quotationId);
  if (quote.status === "accepted") return quote;
  if (new Date(quote.valid_until) < new Date()) throw b2bError("b2b_quotation_expired", "this quotation's valid-until date has passed");
  await walkMachine(client, "b2b_quotations", "b2b_quotations", quotationId, "accepted");
  await walkMachine(client, "b2b_rfqs", "b2b_rfqs", quote.rfq_id, "accepted");
  return getQuotation(client, orgId, quotationId);
}

export async function declineQuotation(client, orgId, quotationId) {
  const quote = await getQuotation(client, orgId, quotationId);
  if (quote.status === "declined") return quote;
  await walkMachine(client, "b2b_quotations", "b2b_quotations", quotationId, "declined");
  await walkMachine(client, "b2b_rfqs", "b2b_rfqs", quote.rfq_id, "declined");
  return getQuotation(client, orgId, quotationId);
}

// --- Purchase orders ---

// Outstanding = approved/fulfilled POs whose order was never paid
// (a 'placed' order) plus approved POs not yet converted. Overdue =
// an outstanding PO whose due date has passed.
export async function getCompanyOutstanding(client, orgId, companyId) {
  const company = await getCompany(client, orgId, companyId);
  const { rows: pos } = await client.query(
    `SELECT po.id, po.po_number, po.total_minor, po.due_date, po.order_id,
            o.status AS order_status
       FROM b2b_purchase_orders po
       LEFT JOIN merchant_orders o ON o.id = po.order_id
      WHERE po.company_id = $1 AND po.status IN ('approved', 'fulfilled')`,
    [companyId],
  );
  void orgId;
  let outstandingMinor = 0;
  const overdue = [];
  for (const po of pos) {
    const unpaid = po.order_id === null || po.order_status === "placed";
    if (!unpaid) continue;
    outstandingMinor += Number(po.total_minor);
    if (po.due_date && new Date(po.due_date) < new Date()) overdue.push({ poNumber: po.po_number, dueDate: po.due_date, totalMinor: Number(po.total_minor) });
  }
  return { outstandingMinor, overdue, creditLimitMinor: Number(company.credit_limit_minor) };
}

export async function createPurchaseOrder(client, orgId, { quotationId, companyId, storeId, paymentTerms = null }) {
  const quote = await getQuotation(client, orgId, quotationId);
  if (quote.status !== "accepted") throw b2bError("quotation_not_accepted", `a purchase order needs an accepted quotation (this one is ${quote.status})`);
  const company = await getCompany(client, orgId, companyId);
  if (quote.company_id !== companyId) throw b2bError("quotation_company_mismatch", "the quotation belongs to a different company");
  requireActiveCompany(company);
  const terms = paymentTerms ?? company.payment_terms;
  if (!PAYMENT_TERMS.includes(terms)) throw b2bError("invalid_payment_terms", `payment terms must be one of ${PAYMENT_TERMS.join(", ")}`);
  const { rows: [{ n }] } = await client.query("SELECT nextval('b2b_po_number_seq') AS n");
  const poNumber = `PO-${String(n).padStart(6, "0")}`;
  const { rows: [row] } = await client.query(
    `INSERT INTO b2b_purchase_orders (org_id, store_id, company_id, quotation_id, po_number, payment_terms, total_minor, lines)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb) RETURNING *`,
    [orgId, storeId, companyId, quotationId, poNumber, terms, quote.total_minor, JSON.stringify(quote.lines)],
  );
  return row;
}

export async function listPurchaseOrders(client, orgId, companyId, { limit = 20 } = {}) {
  const { rows } = await client.query("SELECT * FROM b2b_purchase_orders WHERE company_id = $1 ORDER BY created_at DESC LIMIT $2", [companyId, limit]);
  void orgId;
  return rows;
}

export async function getPurchaseOrder(client, orgId, poId) {
  const { rows: [row] } = await client.query("SELECT * FROM b2b_purchase_orders WHERE id = $1", [poId]);
  if (!row) throw b2bError("purchase_order_not_found", "no such purchase order");
  void orgId;
  return row;
}

export async function submitPurchaseOrder(client, orgId, poId) {
  const po = await getPurchaseOrder(client, orgId, poId);
  if (po.status === "submitted") return po;
  await walkMachine(client, "b2b_purchase_orders", "b2b_purchase_orders", poId, "submitted");
  return getPurchaseOrder(client, orgId, poId);
}

export async function approvePurchaseOrder(client, orgId, poId) {
  const po = await getPurchaseOrder(client, orgId, poId);
  if (po.status === "approved") return po;
  const outstanding = await getCompanyOutstanding(client, orgId, po.company_id);
  if (outstanding.overdue.length > 0) {
    const first = outstanding.overdue[0];
    throw b2bError("b2b_company_overdue", `company has an overdue purchase order ${first.poNumber} (due ${first.dueDate}) — clear it or get it approved first`);
  }
  if (outstanding.outstandingMinor + Number(po.total_minor) > outstanding.creditLimitMinor) {
    throw b2bError("b2b_credit_limit_exceeded", `approving this PO would take the company's outstanding ${outstanding.outstandingMinor + Number(po.total_minor)} over its credit limit ${outstanding.creditLimitMinor}`);
  }
  const dueDate = new Date(Date.now() + TERM_DAYS[po.payment_terms] * 86400e3).toISOString().slice(0, 10);
  await client.query("UPDATE b2b_purchase_orders SET due_date = $1 WHERE id = $2", [dueDate, poId]);
  await walkMachine(client, "b2b_purchase_orders", "b2b_purchase_orders", poId, "approved");
  return getPurchaseOrder(client, orgId, poId);
}

export async function rejectPurchaseOrder(client, orgId, poId) {
  const po = await getPurchaseOrder(client, orgId, poId);
  if (po.status === "rejected") return po;
  await walkMachine(client, "b2b_purchase_orders", "b2b_purchase_orders", poId, "rejected");
  return getPurchaseOrder(client, orgId, poId);
}

export async function cancelPurchaseOrder(client, orgId, poId) {
  const po = await getPurchaseOrder(client, orgId, poId);
  if (po.status === "cancelled") return po;
  await walkMachine(client, "b2b_purchase_orders", "b2b_purchase_orders", poId, "cancelled");
  return getPurchaseOrder(client, orgId, poId);
}

// A purchase order becomes a merchant order through the same
// chain a D2C checkout uses, so there is one order book. The
// order's customer_ref names the company + PO number; no D2C
// customer row is created for the company.
export async function convertPurchaseOrderToOrder(client, orgId, poId) {
  const po = await getPurchaseOrder(client, orgId, poId);
  if (po.status !== "approved") throw b2bError("purchase_order_not_approved", `only an approved purchase order becomes an order (this one is ${po.status})`);
  const company = await getCompany(client, orgId, po.company_id);
  const currency = await getStoreCurrency(client, po.store_id);
  const { rows: [storeRow] } = await client.query("SELECT default_country FROM stores WHERE id = $1", [po.store_id]);
  const tokenHash = createHash("sha256").update(`b2b-po-${po.po_number}`).digest("hex");
  // customer_id stays NULL: a B2B cart has no D2C customer.
  const { rows: [cart] } = await client.query(
    `INSERT INTO carts (store_id, session_token_hash, currency, expires_at)
     VALUES ($1, $2, $3, now() + interval '1 day') RETURNING id`,
    [po.store_id, tokenHash, currency],
  );
  for (const line of po.lines) {
    await client.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5)", [cart.id, line.variantId, line.quantity, line.unitPriceMinor, currency]);
  }
  const quoteIds = {};
  for (const line of po.lines) {
    const { rows: [quote] } = await client.query(
      `INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until, issued_by)
       VALUES ($1, $2, $3, now() + interval '7 days', 'b2b') RETURNING id`,
      [line.variantId, line.unitPriceMinor, currency],
    );
    quoteIds[line.variantId] = quote.id;
  }
  const { rows: [checkout] } = await client.query(
    `INSERT INTO checkout_sessions (cart_id, status, total_minor, currency, expires_at)
     VALUES ($1, 'created', $2, $3, now() + interval '1 day') RETURNING id`,
    [cart.id, po.total_minor, currency],
  );
  for (const line of po.lines) {
    await client.query(
      "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)",
      [checkout.id, line.variantId, quoteIds[line.variantId], line.quantity, line.unitPriceMinor, currency],
    );
  }
  const { rows: [{ n }] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const orderNumber = `ORD-${String(n).padStart(6, "0")}`;
  // The priced quote for this checkout: the PO total is the
  // goods total — freight and tax are 0 (the company arranges its
  // own shipping; no tax rule was applied to the PO), and there is
  // no shipping rule behind it. The hash is computed with the same
  // function the pricing module uses, so verifyQuote passes and
  // confirmPaidOrder can trust the quote.
  const quoteCountry = company.billing_address?.country ?? storeRow.default_country;
  const quoteExpiresAt = new Date(Date.now() + 3600e3);
  // pg returns BIGINT as a string — the hash must be computed
  // over numbers, exactly as verifyQuote reads them back.
  const poTotalMinor = Number(po.total_minor);
  const quoteHash = hashQuoteInput({
    checkoutId: checkout.id,
    storeId: po.store_id,
    currency,
    country: quoteCountry,
    subtotalMinor: poTotalMinor,
    freightMinor: 0,
    taxMinor: 0,
    discountMinor: 0,
    totalMinor: poTotalMinor,
    shippingRuleId: null,
    taxRuleId: null,
    expiresAt: quoteExpiresAt.toISOString(),
    lines: po.lines.map((l) => ({ variant_id: l.variantId, quantity: l.quantity, unit_price_minor: l.unitPriceMinor, quote_id: quoteIds[l.variantId] })),
  });
  const { rows: [pricedQuote] } = await client.query(
    `INSERT INTO checkout_price_quotes (org_id, checkout_id, store_id, currency, country, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, shipping_rule_id, tax_rule_id, expires_at, hash)
     VALUES ($1, $2, $3, $4, $5, $6, 0, 0, 0, $7, NULL, NULL, $8, $9) RETURNING id`,
    [orgId, checkout.id, po.store_id, currency, quoteCountry, poTotalMinor, poTotalMinor, quoteExpiresAt.toISOString(), quoteHash],
  );
  // customer_id stays NULL: a B2B order has no D2C customer row.
  // freight/tax/discount are 0, matching the priced quote. The
  // order total is maintained by the sync_order_total trigger
  // from the lines.
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id)
     VALUES ($1, $2, $3, 'placed', $4, 0, 0, 0, $5) RETURNING id`,
    [po.store_id, checkout.id, orderNumber, currency, pricedQuote.id],
  );
  for (const line of po.lines) {
    await client.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)",
      [order.id, line.variantId, quoteIds[line.variantId], line.quantity, line.unitPriceMinor, currency],
    );
  }
  await client.query("UPDATE b2b_purchase_orders SET order_id = $1 WHERE id = $2", [order.id, poId]);
  await walkMachine(client, "b2b_purchase_orders", "b2b_purchase_orders", poId, "fulfilled");
  return { orderId: order.id, orderNumber };
}

// --- Sales agents ---

export async function createSalesAgent(client, orgId, { name, email }) {
  if (!name || !name.trim() || !email || !email.trim()) throw b2bError("invalid_sales_agent", "an agent needs a name and an email");
  const { rows: [row] } = await client.query(
    "INSERT INTO b2b_sales_agents (org_id, name, email) VALUES ($1, $2, $3) RETURNING *",
    [orgId, name.trim(), email.trim()],
  );
  return row;
}

export async function getSalesAgent(client, orgId, agentId) {
  const { rows: [row] } = await client.query("SELECT * FROM b2b_sales_agents WHERE id = $1", [agentId]);
  if (!row) throw b2bError("sales_agent_not_found", "no such sales agent");
  void orgId;
  return row;
}

export async function assignAgentToCompany(client, orgId, agentId, companyId) {
  await getSalesAgent(client, orgId, agentId);
  await getCompany(client, orgId, companyId);
  const { rows: [row] } = await client.query(
    "INSERT INTO b2b_agent_companies (org_id, agent_id, company_id) VALUES ($1, $2, $3) ON CONFLICT (org_id, agent_id, company_id) DO NOTHING RETURNING *",
    [orgId, agentId, companyId],
  );
  return row ?? null;
}

export async function logAgentActivity(client, orgId, agentId, companyId, { kind, notes = "" }) {
  await getSalesAgent(client, orgId, agentId);
  await getCompany(client, orgId, companyId);
  if (!["call", "visit", "email", "note"].includes(kind)) throw b2bError("invalid_agent_activity", "an activity is a call, visit, email or note");
  const { rows: [row] } = await client.query(
    "INSERT INTO b2b_agent_activities (org_id, agent_id, company_id, kind, notes) VALUES ($1, $2, $3, $4, $5) RETURNING *",
    [orgId, agentId, companyId, kind, notes],
  );
  return row;
}

export async function listSalesAgents(client, orgId, { limit = 20 } = {}) {
  const { rows } = await client.query("SELECT * FROM b2b_sales_agents ORDER BY name LIMIT $1", [limit]);
  void orgId;
  return rows;
}

export async function listAgentCompanies(client, orgId, agentId) {
  const { rows } = await client.query(
    `SELECT c.* FROM b2b_companies c JOIN b2b_agent_companies ac ON ac.company_id = c.id WHERE ac.agent_id = $1 ORDER BY c.name`,
    [agentId],
  );
  void orgId;
  return rows;
}

export async function listAgentActivities(client, orgId, agentId, { limit = 20 } = {}) {
  const { rows } = await client.query("SELECT * FROM b2b_agent_activities WHERE agent_id = $1 ORDER BY created_at DESC LIMIT $2", [agentId, limit]);
  void orgId;
  return rows;
}

// Commission from realised margin only: the order's margin must
// be complete (a captured intent + a settlement line behind it),
// the order must be a B2B order for a company this agent owns,
// and the rate is applied to the margin, never to revenue.
export async function recordCommission(client, orgId, { agentId, orderId, rateBps }) {
  await getSalesAgent(client, orgId, agentId);
  if (!Number.isInteger(rateBps) || rateBps < 0 || rateBps > 10000) throw b2bError("invalid_commission_rate", "the commission rate must be between 0 and 10000 basis points");
  const { rows: [po] } = await client.query("SELECT company_id FROM b2b_purchase_orders WHERE order_id = $1", [orderId]);
  if (!po) throw b2bError("b2b_order_not_found", "this order is not a B2B order from a purchase order");
  const { rows: [owns] } = await client.query("SELECT 1 FROM b2b_agent_companies WHERE agent_id = $1 AND company_id = $2", [agentId, po.company_id]);
  if (!owns) throw b2bError("b2b_agent_not_owner", "this agent does not own the company behind this order");
  const margin = await computeOrderMargin(client, orgId, orderId);
  if (margin.marginStatus !== "complete") throw b2bError("b2b_margin_unknown", `the order's realised margin is ${margin.marginStatus} — commission is computed from realised margin only, never from revenue`);
  const marginMinor = Number(margin.realizedMarginMinor);
  const commissionMinor = Math.floor((marginMinor * rateBps) / 10000);
  const { rows: [row] } = await client.query(
    `INSERT INTO b2b_commissions (org_id, agent_id, company_id, order_id, margin_minor, commission_minor, rate_bps)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (org_id, order_id, agent_id) DO NOTHING RETURNING *`,
    [orgId, agentId, po.company_id, orderId, marginMinor, commissionMinor, rateBps],
  );
  return row ?? null;
}

export async function listAgentCommissions(client, orgId, agentId, { limit = 20 } = {}) {
  const { rows } = await client.query("SELECT * FROM b2b_commissions WHERE agent_id = $1 ORDER BY created_at DESC LIMIT $2", [agentId, limit]);
  void orgId;
  return rows;
}

export async function markCommissionPaid(client, orgId, commissionId) {
  const { rows: [row] } = await client.query("UPDATE b2b_commissions SET status = 'paid' WHERE id = $1 RETURNING *", [commissionId]);
  if (!row) throw b2bError("commission_not_found", "no such commission");
  void orgId;
  return row;
}
