// @botsteam-commerce/commerce-core — Wave 0066: data-subject
// access / erasure requests (DSAR, Blueprint §26/§55).
//
// reliability_dsar_requests machine: received -> in_progress ->
// fulfilled / rejected; received -> rejected. The export JSON is
// generated on demand for the owner download (never emailed, never
// stored) — fulfillDsar stores only a summary {keys, counts,
// exportedAt} and returns the export to the caller. Erasure
// anonymizes personal fields and is recorded in the summary.
//
// Export honesty: the export is built ONLY from real rows.
// merchant_orders carries no customer_id (customer_ref is the
// B2B company + PO reference, not a customer link), so orders
// cannot be attributed to a customer and come back as an empty
// list with a note — never guessed. reliability_consent_records
// is keyed by visitor token, not by customer, so no consent row
// can be attributed either — same treatment. Both notes land in
// the stored summary.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, errors are Error objects with a `.code` property.

import { walkMachine } from "./ai-manager.mjs";

function dsarError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export const DSAR_TYPES = ["access", "erasure"];

function mapDsar(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    customerId: row.customer_id,
    requesterEmail: row.requester_email,
    type: row.type,
    status: row.status,
    summary: row.summary ?? {},
    rejectionReason: row.rejection_reason,
    fulfilledAt: row.fulfilled_at,
    createdAt: row.created_at,
  };
}

async function getDsarRow(client, orgId, dsarId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM reliability_dsar_requests WHERE id = $1 AND org_id = $2",
    [dsarId, orgId],
  );
  return row ?? null;
}

export async function getDsarRequest(client, orgId, dsarId) {
  const row = await getDsarRow(client, orgId, dsarId);
  if (!row) throw dsarError("dsar_not_found", "no such DSAR request");
  return mapDsar(row);
}

export async function listDsarRequests(client, orgId, { status, type } = {}) {
  const where = ["org_id = $1"];
  const params = [orgId];
  if (status) { params.push(status); where.push(`status = $${params.length}`); }
  if (type) { params.push(type); where.push(`type = $${params.length}`); }
  const { rows } = await client.query(
    `SELECT * FROM reliability_dsar_requests WHERE ${where.join(" AND ")} ORDER BY created_at DESC`,
    params,
  );
  return rows.map(mapDsar);
}

export async function createDsarRequest(client, orgId, { customerId, requesterEmail, type }) {
  if (!DSAR_TYPES.includes(type)) {
    throw dsarError("dsar_bad_type", `type must be one of ${DSAR_TYPES.join(", ")}`);
  }
  if (typeof requesterEmail !== "string" || !EMAIL_RE.test(requesterEmail.trim())) {
    throw dsarError("dsar_bad_email", "a valid requester email address is required");
  }
  if (customerId) {
    const { rows: [customer] } = await client.query(
      "SELECT id FROM customers WHERE id = $1 AND org_id = $2",
      [customerId, orgId],
    );
    if (!customer) throw dsarError("dsar_customer_not_found", "no such customer in this org");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO reliability_dsar_requests (org_id, customer_id, requester_email, type, status)
     VALUES ($1, $2, $3, $4, 'received') RETURNING *`,
    [orgId, customerId ?? null, requesterEmail.trim().toLowerCase(), type],
  );
  return mapDsar(row);
}

/** received -> in_progress. */
export async function startDsar(client, orgId, dsarId) {
  const row = await getDsarRow(client, orgId, dsarId);
  if (!row) throw dsarError("dsar_not_found", "no such DSAR request");
  await walkMachine(client, "reliability_dsar_requests", "reliability_dsar_requests", dsarId, "in_progress");
  return mapDsar({ ...row, status: "in_progress" });
}

/**
 * Build the export JSON from real rows only. Keys that cannot be
 * attributed to this customer (orders, consent) are empty lists
 * with an explanatory note — the note is part of the export and
 * is copied into the stored summary at fulfill time.
 */
export async function buildDsarExport(client, orgId, customerId) {
  const { rows: [customer] } = await client.query(
    "SELECT id, org_id, email, name, phone, status, created_at::text AS created_at FROM customers WHERE id = $1 AND org_id = $2",
    [customerId, orgId],
  );
  if (!customer) throw dsarError("dsar_customer_not_found", "no such customer in this org");
  const notes = [];
  // merchant_orders has no customer_id and customer_ref is the
  // B2B company + PO reference — orders cannot be attributed.
  const orders = [];
  notes.push("orders: merchant_orders carries no customer_id, so no order can be attributed to this customer — the list is empty, not missing");
  const { rows: reviews } = await client.query(
    `SELECT id, product_id, order_id, rating, title, body, status, created_at::text AS created_at
       FROM reviews WHERE org_id = $1 AND customer_id = $2 ORDER BY created_at DESC`,
    [orgId, customerId],
  );
  const { rows: accounts } = await client.query(
    `SELECT id, store_id, points_balance, lifetime_points, tier, created_at::text AS created_at
       FROM loyalty_accounts WHERE org_id = $1 AND customer_id = $2 ORDER BY created_at`,
    [orgId, customerId],
  );
  let ledger = [];
  if (accounts.length > 0) {
    const { rows } = await client.query(
      `SELECT id, loyalty_account_id, kind, points_delta, balance_after, reason, order_id, created_at::text AS created_at
         FROM loyalty_ledger WHERE org_id = $1 AND loyalty_account_id = ANY($2::uuid[]) ORDER BY created_at`,
      [orgId, accounts.map((a) => a.id)],
    );
    ledger = rows;
  }
  const { rows: credit } = await client.query(
    `SELECT id, store_id, kind, amount_minor, balance_after, reason, source, source_ref, created_at::text AS created_at
       FROM store_credit_ledger WHERE org_id = $1 AND customer_id = $2 ORDER BY created_at`,
    [orgId, customerId],
  );
  // reliability_consent_records is keyed by visitor token hash,
  // not by customer — no consent row can be attributed.
  const consent = [];
  notes.push("consent: reliability_consent_records is keyed by visitor token, not by customer, so no consent record can be attributed to this customer — the list is empty, not missing");
  return {
    customer: {
      id: customer.id,
      email: customer.email,
      name: customer.name,
      phone: customer.phone,
      status: customer.status,
      createdAt: customer.created_at,
    },
    orders,
    reviews,
    loyalty: { accounts, ledger },
    credit,
    consent,
    notes,
  };
}

/**
 * Fulfill an in-progress request: builds the export, stores only
 * the summary {keys, counts, exportedAt, notes} (+ any erasure
 * record already in the summary), walks in_progress -> fulfilled.
 * Returns {dsar, export} — the export goes to the caller for the
 * owner download, never to email or storage.
 */
export async function fulfillDsar(client, orgId, dsarId) {
  const row = await getDsarRow(client, orgId, dsarId);
  if (!row) throw dsarError("dsar_not_found", "no such DSAR request");
  if (row.status !== "in_progress") {
    throw dsarError("dsar_not_in_progress", `only an in-progress request can be fulfilled (status is ${row.status})`);
  }
  if (!row.customer_id) throw dsarError("dsar_customer_not_found", "this request has no customer to export");
  const exportJson = await buildDsarExport(client, orgId, row.customer_id);
  const summary = {
    ...(row.summary ?? {}),
    keys: ["customer", "orders", "reviews", "loyalty", "credit", "consent"],
    counts: {
      orders: exportJson.orders.length,
      reviews: exportJson.reviews.length,
      loyaltyAccounts: exportJson.loyalty.accounts.length,
      loyaltyLedger: exportJson.loyalty.ledger.length,
      creditEntries: exportJson.credit.length,
      consent: exportJson.consent.length,
    },
    exportedAt: new Date().toISOString(),
    notes: exportJson.notes,
  };
  await client.query(
    "UPDATE reliability_dsar_requests SET summary = $1::jsonb, fulfilled_at = now(), updated_at = now() WHERE id = $2",
    [JSON.stringify(summary), dsarId],
  );
  await walkMachine(client, "reliability_dsar_requests", "reliability_dsar_requests", dsarId, "fulfilled");
  const fulfilled = await getDsarRow(client, orgId, dsarId);
  return { dsar: mapDsar(fulfilled), export: exportJson };
}

/** received/in_progress -> rejected. A reason is required. */
export async function rejectDsar(client, orgId, dsarId, { reason } = {}) {
  if (typeof reason !== "string" || reason.trim().length === 0) {
    throw dsarError("dsar_reason_required", "a rejection reason is required");
  }
  const row = await getDsarRow(client, orgId, dsarId);
  if (!row) throw dsarError("dsar_not_found", "no such DSAR request");
  await walkMachine(client, "reliability_dsar_requests", "reliability_dsar_requests", dsarId, "rejected");
  await client.query(
    "UPDATE reliability_dsar_requests SET rejection_reason = $1, updated_at = now() WHERE id = $2",
    [reason.trim(), dsarId],
  );
  return mapDsar(await getDsarRow(client, orgId, dsarId));
}

/**
 * Erasure for an in-progress erasure request: anonymizes the
 * customer's personal fields (name -> NULL, phone -> NULL, email
 * -> `erased-<customer-uuid>@invalid`, which keeps the
 * UNIQUE(org, email) valid) and records what was anonymized in
 * the request summary. The customer row itself stays, so orders
 * and ledger history keep their references.
 */
export async function eraseCustomerData(client, orgId, dsarId) {
  const row = await getDsarRow(client, orgId, dsarId);
  if (!row) throw dsarError("dsar_not_found", "no such DSAR request");
  if (row.type !== "erasure") throw dsarError("dsar_not_erasure", "only an erasure request can erase customer data");
  if (row.status !== "in_progress") {
    throw dsarError("dsar_not_in_progress", `only an in-progress request can erase data (status is ${row.status})`);
  }
  if (!row.customer_id) throw dsarError("dsar_customer_not_found", "this request has no customer to erase");
  const erasedEmail = `erased-${row.customer_id}@invalid`;
  const { rows: [customer] } = await client.query(
    "UPDATE customers SET name = NULL, phone = NULL, email = $1, updated_at = now() WHERE id = $2 AND org_id = $3 RETURNING id, email",
    [erasedEmail, row.customer_id, orgId],
  );
  if (!customer) throw dsarError("dsar_customer_not_found", "no such customer in this org");
  const summary = {
    ...(row.summary ?? {}),
    anonymized: {
      customerId: row.customer_id,
      fields: ["name", "phone", "email"],
      anonymizedAt: new Date().toISOString(),
    },
  };
  await client.query(
    "UPDATE reliability_dsar_requests SET summary = $1::jsonb, updated_at = now() WHERE id = $2",
    [JSON.stringify(summary), dsarId],
  );
  return { dsar: mapDsar(await getDsarRow(client, orgId, dsarId)), customerId: row.customer_id, anonymizedFields: ["name", "phone", "email"] };
}
