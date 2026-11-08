// @botsteam-commerce/commerce-core — SaaS subscription billing
// (Wave 0064, Blueprint §44/§53).
//
// Merchant billing for white-label tenants: quota enforcement on
// the three creation paths (stores, products via import, orders),
// tenant suspension enforcement, daily usage metering,
// subscriptions (trial -> active / past_due / cancelled), invoices
// (draft -> issued -> paid / overdue / voided) and KYC cases.
//
// Money is always integer minor units. Provider is ALWAYS 'test':
// no real charge is ever attempted anywhere in this module —
// recordInvoicePaid only records a payment the owner explicitly
// confirmed with a test-provider reference (vault:// or test_...),
// and the trial-expiry job only ever creates a DRAFT invoice.
// Module functions never BEGIN/COMMIT — the caller owns the
// transaction. Errors are Error objects with a `.code` property.
//
// Billing-events hook note: p2_billing_events.event was CHECK-bound
// in migration 0057 to the five original events, but migration 0064
// (integration fix, still unpushed when written) widened the CHECK
// to admit the subscription/invoice lifecycle events, and p2.mjs
// P2_BILLING_EVENTS lists them too — so this module records a hook
// row for every lifecycle transition (subscription_created /
// activated / past_due / cancelled, trial_expired, invoice_created /
// issued / paid) via recordBillingEvent, plus 'limit_hit' on quota
// refusal. The billing record itself (saas_subscriptions /
// saas_invoices) stays authoritative; the paid-confirmation
// reference is also kept in the audit_events row recordInvoicePaid
// writes.

import { walkMachine } from "./ai-manager.mjs";
import { checkTenantLimit, recordBillingEvent, P2_TENANT_PLANS } from "./p2.mjs";

export const SAAS_PROVIDER = "test";
// NOTE: no top-level use of P2_TENANT_PLANS here. saas-billing
// <-> p2 <-> multi-store form an import cycle (the quota gate is
// wired into provisionTenant / acceptNiche), so a top-level
// Object.keys(P2_TENANT_PLANS) throws a TDZ ReferenceError
// whenever p2 is entered first (scheduler.test proved it). The
// plan list is read lazily inside createSaasSubscription instead,
// when every module body has run.
const VAULT_PREFIX = "vault://";

function saasError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isKnownInt(v) {
  return typeof v === "number" && Number.isInteger(v);
}

function isVaultRef(v) {
  return typeof v === "string" && v.startsWith(VAULT_PREFIX);
}

function isTestProviderRef(v) {
  return typeof v === "string" && (v.startsWith(VAULT_PREFIX) || v.startsWith("test_") || v.startsWith("test://"));
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const todayStr = (d = new Date()) => d.toISOString().slice(0, 10);
const addDaysStr = (d, n) => {
  const t = new Date(d.getTime() + n * 24 * 60 * 60 * 1000);
  return t.toISOString().slice(0, 10);
};
const addDays = (d, n) => new Date(d.getTime() + n * 24 * 60 * 60 * 1000);

async function getTenantRow(client, orgId) {
  const { rows: [row] } = await client.query("SELECT * FROM p2_tenants WHERE org_id = $1", [orgId]);
  return row ?? null;
}

async function getLimitsRow(client, orgId) {
  const { rows: [row] } = await client.query("SELECT * FROM p2_tenant_limits WHERE org_id = $1", [orgId]);
  return row ?? null;
}

async function getRow(client, table, orgId, id, label) {
  const { rows: [row] } = await client.query(`SELECT * FROM ${table} WHERE id = $1`, [id]);
  if (!row || row.org_id !== orgId) throw saasError(`${label}_not_found`, `no such ${label.replace(/_/g, " ")}`);
  return row;
}

async function refreshRow(client, table, id) {
  const { rows: [row] } = await client.query(`SELECT * FROM ${table} WHERE id = $1`, [id]);
  return row;
}

// --- Quota enforcement ---------------------------------------------------

/**
 * Refuse a creation that would breach a tenant limit. `additional`
 * is how many items the caller is about to add (default 1: a
 * single store / product / order). A non-tenant org — no
 * p2_tenant_limits row — is never enforced and returns
 * { enforced: false, reason: "not_a_tenant" }. An over-quota
 * tenant throws `tenant_limit_exceeded` (current + limit in the
 * message) and a `limit_hit` billing hook is recorded best-effort
 * first (a hook failure never masks the refusal).
 */
export async function enforceTenantLimit(client, orgId, kind, { additional = 1 } = {}) {
  const limits = await getLimitsRow(client, orgId);
  if (!limits) return { enforced: false, reason: "not_a_tenant" };
  const check = await checkTenantLimit(client, orgId, { kind });
  if (!isKnownInt(additional) || additional < 0) {
    throw saasError("saas_bad_additional", "additional must be an integer >= 0");
  }
  if (check.current + additional > check.limit) {
    try {
      await recordBillingEvent(client, orgId, {
        tenantId: limits.tenant_id,
        event: "limit_hit",
        payload: { kind, current: check.current, additional, limit: check.limit },
      });
    } catch {
      // The hook is a log, never the gate: a hook failure must not
      // mask the refusal, and the caller's rollback drops it anyway.
    }
    throw saasError(
      "tenant_limit_exceeded",
      `tenant limit exceeded for ${kind}: current ${check.current} + ${additional} over limit ${check.limit}`,
    );
  }
  return {
    enforced: true,
    kind,
    current: check.current,
    additional,
    limit: check.limit,
    remaining: check.limit - check.current - additional,
  };
}

// --- Suspension enforcement ----------------------------------------------

/**
 * Refuse work for a suspended / cancelled tenant. A non-tenant org
 * (no p2_tenants row) passes untouched: { enforced: false }. An
 * active tenant returns { enforced: true, status, tenantId }.
 * Callers (storefront request path, admin entry, API auth) wire
 * this in at integration; this helper only decides.
 */
export async function assertTenantActive(client, orgId) {
  const tenant = await getTenantRow(client, orgId);
  if (!tenant) return { enforced: false };
  if (tenant.status === "suspended") {
    throw saasError("tenant_suspended", `tenant ${tenant.slug} is suspended`);
  }
  if (tenant.status === "cancelled") {
    throw saasError("tenant_cancelled", `tenant ${tenant.slug} is cancelled`);
  }
  return { enforced: true, status: tenant.status, tenantId: tenant.id };
}

// --- Metering ------------------------------------------------------------

/**
 * Upsert one saas_usage_daily row for the org + date with live
 * counts: stores / products / non-cancelled orders this month
 * (the checkTenantLimit counters) and api_calls summed from
 * api_key_usage_daily for that date (read-only here — the
 * API-keys side owns that table). Skips non-tenants with
 * { enforced: false }.
 */
export async function recordUsageRollup(client, orgId, { date = todayStr() } = {}) {
  if (typeof date !== "string" || !DATE_RE.test(date)) {
    throw saasError("saas_bad_date", "date must be YYYY-MM-DD");
  }
  const tenant = await getTenantRow(client, orgId);
  if (!tenant) return { enforced: false, reason: "not_a_tenant" };
  const limits = await getLimitsRow(client, orgId);
  if (!limits) return { enforced: false, reason: "tenant_limits_missing" };
  const stores = await checkTenantLimit(client, orgId, { kind: "stores" });
  const products = await checkTenantLimit(client, orgId, { kind: "products" });
  const orders = await checkTenantLimit(client, orgId, { kind: "orders_month" });
  const { rows: [{ n: apiCalls }] } = await client.query(
    "SELECT COALESCE(SUM(calls), 0)::int AS n FROM api_key_usage_daily WHERE org_id = $1 AND usage_date = $2",
    [orgId, date],
  );
  const { rows: [row] } = await client.query(
    `INSERT INTO saas_usage_daily (org_id, tenant_id, usage_date, stores_count, products_count, orders_count, api_calls)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (org_id, tenant_id, usage_date) DO UPDATE
       SET stores_count = EXCLUDED.stores_count, products_count = EXCLUDED.products_count,
           orders_count = EXCLUDED.orders_count, api_calls = EXCLUDED.api_calls, updated_at = now()
     RETURNING *`,
    [orgId, tenant.id, date, stores.current, products.current, orders.current, apiCalls],
  );
  return row;
}

export async function listUsageDaily(client, orgId, { from = null, to = null } = {}) {
  const params = [orgId];
  let sql = "SELECT * FROM saas_usage_daily WHERE org_id = $1";
  if (from) {
    if (!DATE_RE.test(from)) throw saasError("saas_bad_date", "from must be YYYY-MM-DD");
    params.push(from);
    sql += ` AND usage_date >= $${params.length}`;
  }
  if (to) {
    if (!DATE_RE.test(to)) throw saasError("saas_bad_date", "to must be YYYY-MM-DD");
    params.push(to);
    sql += ` AND usage_date <= $${params.length}`;
  }
  sql += " ORDER BY usage_date ASC";
  const { rows } = await client.query(sql, params);
  return rows;
}

// --- Subscriptions -------------------------------------------------------

/**
 * Create a merchant subscription. trialDays > 0 -> trialing with
 * trial_ends_at; trialDays 0 -> active, but ONLY when a
 * provider_ref is supplied — without one this refuses with
 * `subscription_needs_payment_method`. Provider is always 'test'
 * (DB CHECK); provider_ref must be vault:// or NULL. The signup
 * builder calls this exact signature.
 */
export async function createSaasSubscription(client, orgId, { tenantId, plan, trialDays = 0, priceMinor, currency = "USD", providerRef = null } = {}) {
  const plans = Object.keys(P2_TENANT_PLANS);
  if (!plans.includes(plan)) {
    throw saasError("saas_bad_plan", `plan must be one of ${plans.join(", ")}`);
  }
  const tenant = await getRow(client, "p2_tenants", orgId, tenantId, "tenant");
  if (!isKnownInt(trialDays) || trialDays < 0) {
    throw saasError("saas_bad_trial_days", "trialDays must be an integer >= 0");
  }
  if (!isKnownInt(priceMinor) || priceMinor < 0) {
    throw saasError("saas_bad_price", "priceMinor must be an integer >= 0");
  }
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
    throw saasError("saas_bad_currency", "currency must be a 3-letter code");
  }
  if (providerRef !== null && !isVaultRef(providerRef)) {
    throw saasError("subscription_bad_provider_ref", "provider_ref must be a vault:// reference or NULL");
  }
  if (trialDays === 0 && !providerRef) {
    throw saasError("subscription_needs_payment_method", "a subscription with no trial needs a payment method (provider_ref) to activate");
  }
  const now = new Date();
  const trialEndsAt = trialDays > 0 ? addDays(now, trialDays) : null;
  const periodEnd = trialDays > 0 ? trialEndsAt : addDays(now, 30);
  // The machine has no NULL -> active edge, so every row is born
  // trialing and the no-trial case walks trialing -> active below.
  const { rows: [row] } = await client.query(
    `INSERT INTO saas_subscriptions (org_id, tenant_id, plan, status, price_minor, currency,
       trial_ends_at, current_period_start, current_period_end, provider, provider_ref)
     VALUES ($1, $2, $3, 'trialing', $4, $5, $6, $7, $8, 'test', $9) RETURNING *`,
    [orgId, tenant.id, plan, priceMinor, currency, trialEndsAt?.toISOString() ?? null, now.toISOString(), periodEnd.toISOString(), providerRef],
  );
  if (trialDays === 0) {
    await walkMachine(client, "saas_subscriptions", "saas_subscriptions", row.id, "active");
    await recordBillingEvent(client, orgId, {
      tenantId: tenant.id,
      event: "subscription_created",
      payload: { subscriptionId: row.id, plan, trialDays, priceMinor },
    });
    await recordBillingEvent(client, orgId, {
      tenantId: tenant.id,
      event: "subscription_activated",
      payload: { subscriptionId: row.id, plan },
    });
    return { ...(await refreshRow(client, "saas_subscriptions", row.id)), status: "active" };
  }
  await recordBillingEvent(client, orgId, {
    tenantId: tenant.id,
    event: "subscription_created",
    payload: { subscriptionId: row.id, plan, trialDays, priceMinor },
  });
  return row;
}

export async function activateSubscription(client, orgId, { subscriptionId } = {}) {
  const row = await getRow(client, "saas_subscriptions", orgId, subscriptionId, "subscription");
  await walkMachine(client, "saas_subscriptions", "saas_subscriptions", row.id, "active");
  const now = new Date();
  await client.query(
    "UPDATE saas_subscriptions SET current_period_start = $1, current_period_end = $2, updated_at = now() WHERE id = $3",
    [now.toISOString(), addDays(now, 30).toISOString(), row.id],
  );
  await recordBillingEvent(client, orgId, {
    tenantId: row.tenant_id,
    event: "subscription_activated",
    payload: { subscriptionId: row.id, plan: row.plan },
  });
  return { ...(await refreshRow(client, "saas_subscriptions", row.id)), status: "active" };
}

export async function markPastDue(client, orgId, { subscriptionId } = {}) {
  const row = await getRow(client, "saas_subscriptions", orgId, subscriptionId, "subscription");
  await walkMachine(client, "saas_subscriptions", "saas_subscriptions", row.id, "past_due");
  await recordBillingEvent(client, orgId, {
    tenantId: row.tenant_id,
    event: "subscription_past_due",
    payload: { subscriptionId: row.id, plan: row.plan },
  });
  return { ...(await refreshRow(client, "saas_subscriptions", row.id)), status: "past_due" };
}

export async function cancelSaasSubscription(client, orgId, { subscriptionId, reason = null } = {}) {
  const row = await getRow(client, "saas_subscriptions", orgId, subscriptionId, "subscription");
  await walkMachine(client, "saas_subscriptions", "saas_subscriptions", row.id, "cancelled");
  await client.query("UPDATE saas_subscriptions SET cancelled_at = now(), updated_at = now() WHERE id = $1", [row.id]);
  await recordBillingEvent(client, orgId, {
    tenantId: row.tenant_id,
    event: "subscription_cancelled",
    payload: { subscriptionId: row.id, plan: row.plan, reason },
  });
  const cancelled = await refreshRow(client, "saas_subscriptions", row.id);
  return { ...cancelled, status: "cancelled", reason };
}

export async function getSaasSubscription(client, orgId, subscriptionId) {
  return getRow(client, "saas_subscriptions", orgId, subscriptionId, "subscription");
}

export async function listSubscriptions(client, orgId, { tenantId = null, status = null } = {}) {
  const params = [orgId];
  let sql = "SELECT * FROM saas_subscriptions WHERE org_id = $1";
  if (tenantId) {
    params.push(tenantId);
    sql += ` AND tenant_id = $${params.length}`;
  }
  if (status) {
    params.push(status);
    sql += ` AND status = $${params.length}`;
  }
  sql += " ORDER BY created_at DESC";
  const { rows } = await client.query(sql, params);
  return rows;
}

// --- Invoices ------------------------------------------------------------

/**
 * Create a merchant invoice (draft; number auto from
 * saas_invoice_number_seq). No charge is ever attempted here.
 */
export async function createInvoice(client, orgId, { tenantId, subscriptionId = null, amountMinor, currency = "USD", periodStart = null, periodEnd = null, dueAt = null } = {}) {
  const tenant = await getRow(client, "p2_tenants", orgId, tenantId, "tenant");
  let subscription = null;
  if (subscriptionId) {
    subscription = await getRow(client, "saas_subscriptions", orgId, subscriptionId, "subscription");
    if (subscription.tenant_id !== tenant.id) {
      throw saasError("saas_invoice_tenant_mismatch", "the subscription belongs to another tenant");
    }
  }
  if (!isKnownInt(amountMinor) || amountMinor < 0) {
    throw saasError("saas_bad_amount", "amountMinor must be an integer >= 0");
  }
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
    throw saasError("saas_bad_currency", "currency must be a 3-letter code");
  }
  for (const [label, value] of [["periodStart", periodStart], ["periodEnd", periodEnd]]) {
    if (value !== null && !(typeof value === "string" && DATE_RE.test(value)) && !(value instanceof Date)) {
      throw saasError("saas_bad_period", `${label} must be YYYY-MM-DD or a Date`);
    }
  }
  if (periodStart && periodEnd && String(periodEnd) < String(periodStart)) {
    throw saasError("saas_bad_period", "periodEnd must be on or after periodStart");
  }
  const norm = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v);
  const { rows: [row] } = await client.query(
    `INSERT INTO saas_invoices (org_id, tenant_id, subscription_id, amount_minor, currency, status,
       period_start, period_end, due_at)
     VALUES ($1, $2, $3, $4, $5, 'draft', $6, $7, $8) RETURNING *`,
    [orgId, tenant.id, subscription?.id ?? null, amountMinor, currency, norm(periodStart), norm(periodEnd), dueAt ? new Date(dueAt).toISOString() : null],
  );
  await recordBillingEvent(client, orgId, {
    tenantId: tenant.id,
    event: "invoice_created",
    payload: { invoiceId: row.id, number: row.number, amountMinor, subscriptionId: subscription?.id ?? null },
  });
  return row;
}

export async function issueInvoice(client, orgId, { invoiceId } = {}) {
  const row = await getRow(client, "saas_invoices", orgId, invoiceId, "invoice");
  await walkMachine(client, "saas_invoices", "saas_invoices", row.id, "issued");
  await recordBillingEvent(client, orgId, {
    tenantId: row.tenant_id,
    event: "invoice_issued",
    payload: { invoiceId: row.id, number: row.number, amountMinor: Number(row.amount_minor) },
  });
  return { ...(await refreshRow(client, "saas_invoices", row.id)), status: "issued" };
}

/**
 * Record an invoice as paid — ONLY on explicit owner confirmation
 * with a test-provider reference (vault:// or test_...). There is
 * no charge attempt on any path: this function marks paid, stamps
 * paid_at, and writes an audit_events row carrying the reference.
 * A draft invoice cannot be paid (issue it first); an overdue one
 * can.
 */
export async function recordInvoicePaid(client, orgId, { invoiceId, paidAt = null, providerRef, confirmedBy = null } = {}) {
  if (!isTestProviderRef(providerRef)) {
    throw saasError(
      "invoice_paid_needs_provider_ref",
      "an invoice is marked paid only on explicit owner confirmation with a test-provider reference (vault:// or test_...) — no charge is attempted",
    );
  }
  const row = await getRow(client, "saas_invoices", orgId, invoiceId, "invoice");
  await walkMachine(client, "saas_invoices", "saas_invoices", row.id, "paid");
  const paid = paidAt ? new Date(paidAt) : new Date();
  await client.query("UPDATE saas_invoices SET paid_at = $1, updated_at = now() WHERE id = $2", [paid.toISOString(), row.id]);
  await recordBillingEvent(client, orgId, {
    tenantId: row.tenant_id,
    event: "invoice_paid",
    payload: { invoiceId: row.id, number: row.number, amountMinor: Number(row.amount_minor) },
  });
  await client.query(
    `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details)
     VALUES ($1, 'owner', $2, 'saas_invoices', $3, 'saas_invoice_paid', $4::jsonb)`,
    [orgId, confirmedBy ?? "owner", row.id, JSON.stringify({ providerRef, paidAt: paid.toISOString() })],
  );
  return { ...(await refreshRow(client, "saas_invoices", row.id)), status: "paid" };
}

export async function getInvoice(client, orgId, invoiceId) {
  return getRow(client, "saas_invoices", orgId, invoiceId, "invoice");
}

export async function listInvoices(client, orgId, { tenantId = null, subscriptionId = null, status = null, limit = 20 } = {}) {
  const params = [orgId];
  let sql = "SELECT * FROM saas_invoices WHERE org_id = $1";
  if (tenantId) {
    params.push(tenantId);
    sql += ` AND tenant_id = $${params.length}`;
  }
  if (subscriptionId) {
    params.push(subscriptionId);
    sql += ` AND subscription_id = $${params.length}`;
  }
  if (status) {
    params.push(status);
    sql += ` AND status = $${params.length}`;
  }
  sql += " ORDER BY created_at DESC";
  params.push(limit);
  sql += ` LIMIT $${params.length}`;
  const { rows } = await client.query(sql, params);
  return rows;
}

// --- KYC -----------------------------------------------------------------

/**
 * Open a merchant KYC case. taxIdRef and every documentRefs entry
 * must be vault:// references — plaintext is refused with
 * `kyc_ref_must_be_vault`. No document content is ever stored.
 * The signup builder calls this exact signature.
 */
export async function createKycCase(client, orgId, { tenantId = null, businessName, country, taxIdRef = null, documentRefs = [] } = {}) {
  if (typeof businessName !== "string" || businessName.trim().length < 1 || businessName.trim().length > 200) {
    throw saasError("saas_bad_business_name", "businessName must be 1-200 characters");
  }
  if (typeof country !== "string" || !/^[A-Z]{2}$/.test(country)) {
    throw saasError("saas_bad_country", "country must be a 2-letter code");
  }
  if (taxIdRef !== null && !isVaultRef(taxIdRef)) {
    throw saasError("kyc_ref_must_be_vault", "taxIdRef must be a vault:// reference, never plaintext");
  }
  if (!Array.isArray(documentRefs) || documentRefs.some((r) => !isVaultRef(r))) {
    throw saasError("kyc_ref_must_be_vault", "every documentRefs entry must be a vault:// reference, never plaintext");
  }
  let tenant = null;
  if (tenantId) tenant = await getRow(client, "p2_tenants", orgId, tenantId, "tenant");
  const { rows: [row] } = await client.query(
    `INSERT INTO saas_kyc_cases (org_id, tenant_id, business_name, country, tax_id_ref, document_refs, status)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'pending') RETURNING *`,
    [orgId, tenant?.id ?? null, businessName.trim(), country, taxIdRef, JSON.stringify(documentRefs)],
  );
  return row;
}

export async function requestMoreInfo(client, orgId, { kycCaseId, reviewedBy = null, reviewNote = null } = {}) {
  const row = await getRow(client, "saas_kyc_cases", orgId, kycCaseId, "kyc_case");
  await walkMachine(client, "saas_kyc_cases", "saas_kyc_cases", row.id, "more_info");
  await client.query("UPDATE saas_kyc_cases SET reviewed_by = $1, review_note = $2, updated_at = now() WHERE id = $3", [reviewedBy, reviewNote, row.id]);
  return { ...(await refreshRow(client, "saas_kyc_cases", row.id)), status: "more_info" };
}

async function reviewKyc(client, orgId, { kycCaseId, to, reviewedBy = null, reviewNote = null }) {
  const row = await getRow(client, "saas_kyc_cases", orgId, kycCaseId, "kyc_case");
  // A case in more_info comes back through pending first (the
  // machine has more_info -> pending and pending -> approved /
  // rejected, but no direct more_info -> approved edge).
  if (row.status === "more_info") {
    await walkMachine(client, "saas_kyc_cases", "saas_kyc_cases", row.id, "pending");
  }
  await walkMachine(client, "saas_kyc_cases", "saas_kyc_cases", row.id, to);
  await client.query("UPDATE saas_kyc_cases SET reviewed_by = $1, review_note = $2, updated_at = now() WHERE id = $3", [reviewedBy, reviewNote, row.id]);
  return { ...(await refreshRow(client, "saas_kyc_cases", row.id)), status: to };
}

export async function approveKyc(client, orgId, { kycCaseId, reviewedBy = null, reviewNote = null } = {}) {
  return reviewKyc(client, orgId, { kycCaseId, to: "approved", reviewedBy, reviewNote });
}

export async function rejectKyc(client, orgId, { kycCaseId, reviewedBy = null, reviewNote = null } = {}) {
  return reviewKyc(client, orgId, { kycCaseId, to: "rejected", reviewedBy, reviewNote });
}

export async function getKycCase(client, orgId, kycCaseId) {
  return getRow(client, "saas_kyc_cases", orgId, kycCaseId, "kyc_case");
}

// --- Scheduler job functions ---------------------------------------------

/**
 * Daily metering rollup for every tenant of the org (today unless
 * { date } is given). One bad tenant never fails the whole job:
 * its failure is recorded in the outcome.
 */
export async function runUsageMeteringRollup(client, orgId, { date = todayStr() } = {}) {
  const { rows: tenants } = await client.query("SELECT id FROM p2_tenants WHERE org_id = $1 ORDER BY created_at", [orgId]);
  const results = [];
  for (const tenant of tenants) {
    try {
      const usage = await recordUsageRollup(client, orgId, { date });
      if (usage.enforced === false) {
        results.push({ tenantId: tenant.id, ok: false, error: usage.reason ?? "not_a_tenant" });
      } else {
        results.push({
          tenantId: tenant.id,
          ok: true,
          usageDate: usage.usage_date instanceof Date ? usage.usage_date.toISOString().slice(0, 10) : usage.usage_date,
          stores: usage.stores_count,
          products: usage.products_count,
          orders: usage.orders_count,
          apiCalls: usage.api_calls,
        });
      }
    } catch (err) {
      results.push({ tenantId: tenant.id, ok: false, error: err.message, code: err.code ?? null });
    }
  }
  return { tenants: tenants.length, results };
}

/**
 * Trial expiry: every trialing subscription whose trial_ends_at
 * has passed. With a provider_ref it activates and gets its first
 * invoice (DRAFT, test provider, amount = the plan price — no
 * charge attempt ever). Without one it cancels with the reason
 * `trial_lapsed_no_payment_method`. One bad row never fails the
 * whole job: its failure is recorded in the outcome.
 */
export async function runSaasTrialExpiry(client, orgId, { now = new Date() } = {}) {
  const { rows: due } = await client.query(
    "SELECT * FROM saas_subscriptions WHERE org_id = $1 AND status = 'trialing' AND trial_ends_at <= $2 ORDER BY trial_ends_at",
    [orgId, now.toISOString()],
  );
  const activated = [];
  const cancelled = [];
  const failed = [];
  for (const sub of due) {
    try {
      if (sub.provider_ref) {
        await activateSubscription(client, orgId, { subscriptionId: sub.id });
        const invoice = await createInvoice(client, orgId, {
          tenantId: sub.tenant_id,
          subscriptionId: sub.id,
          amountMinor: Number(sub.price_minor),
          currency: sub.currency,
          periodStart: todayStr(now),
          periodEnd: addDaysStr(now, 30),
          dueAt: addDays(now, 7).toISOString(),
        });
        activated.push({ subscriptionId: sub.id, invoiceId: invoice.id, invoiceNumber: invoice.number });
      } else {
        await cancelSaasSubscription(client, orgId, { subscriptionId: sub.id, reason: "trial_lapsed_no_payment_method" });
        await recordBillingEvent(client, orgId, {
          tenantId: sub.tenant_id,
          event: "trial_expired",
          payload: { subscriptionId: sub.id, reason: "trial_lapsed_no_payment_method" },
        });
        cancelled.push({ subscriptionId: sub.id, reason: "trial_lapsed_no_payment_method" });
      }
    } catch (err) {
      failed.push({ subscriptionId: sub.id, error: err.message, code: err.code ?? null });
    }
  }
  return { processed: due.length, activated, cancelled, failed };
}
