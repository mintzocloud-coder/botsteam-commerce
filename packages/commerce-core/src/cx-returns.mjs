// @botsteam-commerce/commerce-core — Wave 0062, CX reliability:
// Returns workflow (Blueprint §45/§47).
//
// The reason taxonomy (cx_return_reasons) is owner-manageable and
// seeded with the 8 canonical reasons on first use. A return
// request carries an RMA number minted from cx_rma_number_seq
// (RMA-000001, globally unique) and an optional per-line breakdown
// (return_request_lines) — a whole-order return has no lines.
//
// Status machine (state_transitions, entity 'return_requests',
// enforced here AND by the DB trigger enforce_state_transition):
//   NULL -> requested, requested -> approved / rejected / cancelled,
//   approved -> received / cancelled, received -> completed.
// transitionReturn looks the edge up in state_transitions (the
// bi-leakage.mjs pattern) instead of hard-coding the graph.
//
// Money: this engine records nothing about money. Refunds for a
// return go through the existing issueRefund (refunds.mjs), which
// takes returnRequestId. Receiving a return does NOT change stock:
// there is no label provider and no restock automation in this
// wave — that is stated, not silently assumed.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT (the caller's transaction); partial isolation via
// SAVEPOINTs; errors are Error objects with a `.code` property.

export const RETURN_REASONS = [
  { reasonKey: "defective", label: "Defective", sortOrder: 1 },
  { reasonKey: "wrong_item", label: "Wrong item", sortOrder: 2 },
  { reasonKey: "size_fit", label: "Size / fit", sortOrder: 3 },
  { reasonKey: "not_as_described", label: "Not as described", sortOrder: 4 },
  { reasonKey: "late_delivery", label: "Late delivery", sortOrder: 5 },
  { reasonKey: "changed_mind", label: "Changed my mind", sortOrder: 6 },
  { reasonKey: "damaged_in_transit", label: "Damaged in transit", sortOrder: 7 },
  { reasonKey: "other", label: "Other", sortOrder: 8 },
];

export const RETURN_STATUSES = ["requested", "approved", "rejected", "received", "completed", "cancelled"];

const REASON_KEY_RE = /^[a-z][a-z0-9_]{0,49}$/;

function cxError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateReasonKey(reasonKey) {
  if (typeof reasonKey !== "string" || !REASON_KEY_RE.test(reasonKey)) {
    throw cxError("invalid_return_reason", "reasonKey must be lowercase snake_case (a-z, 0-9, _), starting with a letter");
  }
  return reasonKey;
}

function normalizeReason(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    reasonKey: row.reason_key,
    label: row.label,
    enabled: row.enabled,
    sortOrder: Number(row.sort_order),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeReturn(row) {
  if (!row) return row;
  return {
    id: row.id,
    orderId: row.order_id,
    orderNumber: row.order_number ?? null,
    storeId: row.store_id ?? null,
    customerId: row.customer_id ?? null,
    customerEmail: row.customer_email ?? null,
    customerName: row.customer_name ?? null,
    reason: row.reason,
    reasonKey: row.reason_key ?? null,
    rmaNumber: row.rma_number ?? null,
    status: row.status,
    requestedBy: row.requested_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Mint the next RMA number: RMA- + sequence, zero-padded to 6 digits. */
export async function mintRmaNumber(client) {
  const { rows: [row] } = await client.query("SELECT nextval('cx_rma_number_seq')::int AS n");
  return `RMA-${String(row.n).padStart(6, "0")}`;
}

/**
 * Seed the 8 canonical reasons for the org on first use (idempotent:
 * a second call inserts nothing) and return the ENABLED reasons in
 * sort order.
 */
export async function getOrSeedReturnReasons(client, orgId) {
  for (const reason of RETURN_REASONS) {
    await client.query(
      `INSERT INTO cx_return_reasons (org_id, reason_key, label, enabled, sort_order)
       VALUES ($1, $2, $3, true, $4)
       ON CONFLICT (org_id, reason_key) DO NOTHING`,
      [orgId, reason.reasonKey, reason.label, reason.sortOrder],
    );
  }
  const { rows } = await client.query(
    "SELECT * FROM cx_return_reasons WHERE org_id = $1 AND enabled = true ORDER BY sort_order, reason_key",
    [orgId],
  );
  return rows.map(normalizeReason);
}

/** All taxonomy rows for the org, in sort order (disabled included, so owners can re-enable them). */
export async function listReturnReasons(client, orgId, { enabledOnly = false } = {}) {
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (enabledOnly) conditions.push("enabled = true");
  const { rows } = await client.query(
    `SELECT * FROM cx_return_reasons WHERE ${conditions.join(" AND ")} ORDER BY sort_order, reason_key`,
    params,
  );
  return rows.map(normalizeReason);
}

/** Add one owner-defined reason. A duplicate key is a coded error (behind a SAVEPOINT, so the caller's tx survives). */
export async function addReturnReason(client, orgId, { reasonKey, label }) {
  validateReasonKey(reasonKey);
  const cleanLabel = (label ?? "").trim();
  if (cleanLabel.length < 1 || cleanLabel.length > 200) {
    throw cxError("invalid_return_reason", "a reason label is required (up to 200 characters)");
  }
  const { rows: [existing] } = await client.query(
    "SELECT id FROM cx_return_reasons WHERE org_id = $1 AND reason_key = $2",
    [orgId, reasonKey],
  );
  if (existing) throw cxError("return_reason_exists", `a return reason with key '${reasonKey}' already exists in this org`);
  await client.query("SAVEPOINT cx_add_return_reason");
  try {
    const { rows: [row] } = await client.query(
      `INSERT INTO cx_return_reasons (org_id, reason_key, label, enabled, sort_order)
       VALUES ($1, $2, $3, true, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM cx_return_reasons WHERE org_id = $1))
       RETURNING *`,
      [orgId, reasonKey, cleanLabel],
    );
    await client.query("RELEASE SAVEPOINT cx_add_return_reason");
    return normalizeReason(row);
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT cx_add_return_reason");
    await client.query("RELEASE SAVEPOINT cx_add_return_reason");
    if (err.code === "23505") throw cxError("return_reason_exists", `a return reason with key '${reasonKey}' already exists in this org`);
    throw err;
  }
}

/** Enable / disable one reason. An unknown key is a coded error. */
export async function setReturnReasonEnabled(client, orgId, reasonKey, enabled) {
  validateReasonKey(reasonKey);
  if (typeof enabled !== "boolean") throw cxError("invalid_return_reason", "enabled must be a boolean");
  const { rows: [row] } = await client.query(
    "UPDATE cx_return_reasons SET enabled = $1, updated_at = now() WHERE org_id = $2 AND reason_key = $3 RETURNING *",
    [enabled, orgId, reasonKey],
  );
  if (!row) throw cxError("return_reason_not_found", `no return reason with key '${reasonKey}' in this org`);
  return normalizeReason(row);
}

/** True iff the reason key exists (any enabled state) in this org's taxonomy. */
export async function isKnownReturnReason(client, orgId, reasonKey) {
  const { rows: [row] } = await client.query(
    "SELECT 1 AS ok FROM cx_return_reasons WHERE org_id = $1 AND reason_key = $2",
    [orgId, reasonKey],
  );
  return Boolean(row);
}

/**
 * Create a return request for an order (the engine half of
 * requestReturn in the storefront's account.mjs — same rules, with
 * an orgId so the taxonomy + lines can be written).
 *
 * options: { reasonKey, lines: [{ merchantOrderLineId, quantity, reasonKey }] }.
 * - reasonKey (when given) must exist in the org's taxonomy, else
 *   `return_reason_unknown`. A reasonKey that exists but is disabled
 *   is still accepted here: the customer chose it before it was
 *   disabled, and refusing a return on a taxonomy edit would be
 *   wrong — the admin queue shows the key either way.
 * - each line must belong to the order and quantity must be a
 *   positive integer <= the ordered quantity, else
 *   `return_line_invalid` / `return_quantity_exceeds_ordered`.
 * - a second OPEN return (requested / approved) is refused with
 *   `return_already_open`.
 * - the RMA number is minted from cx_rma_number_seq.
 * Free-text `reason` stays required for backwards compatibility.
 */
export async function createReturnRequest(client, orgId, orderId, reason, { reasonKey = null, lines = null } = {}) {
  const cleanReason = (reason ?? "").trim();
  if (cleanReason.length < 1 || cleanReason.length > 1000) {
    throw cxError("invalid_return_reason", "A reason is required (up to 1000 characters).");
  }
  // Seed-on-first-use: a customer can be the first to use the
  // taxonomy (no admin visit yet), so seed here before validating
  // the key — otherwise every reasoned return would fail until an
  // owner opened the reasons page.
  await getOrSeedReturnReasons(client, orgId);
  if (reasonKey !== null) {
    validateReasonKey(reasonKey);
    if (!(await isKnownReturnReason(client, orgId, reasonKey))) {
      throw cxError("return_reason_unknown", `unknown return reason: ${reasonKey}`);
    }
  }
  const { rows: [order] } = await client.query(
    `SELECT o.id, o.store_id FROM merchant_orders o
       JOIN stores s ON s.id = o.store_id
      WHERE o.id = $1 AND s.org_id = $2`,
    [orderId, orgId],
  );
  if (!order) throw cxError("order_not_found", "order not found");
  const { rows: [open] } = await client.query(
    "SELECT id FROM return_requests WHERE order_id = $1 AND status IN ('requested', 'approved')",
    [orderId],
  );
  if (open) throw cxError("return_already_open", "A return is already open for this order.");

  // Validate lines BEFORE minting the RMA / inserting anything, so
  // a refused line never burns a sequence value or a request row.
  let validatedLines = [];
  if (lines !== null && lines !== undefined) {
    if (!Array.isArray(lines) || lines.length === 0) {
      throw cxError("return_line_invalid", "lines must be a non-empty array when given");
    }
    const seen = new Set();
    for (const line of lines) {
      const lineId = line?.merchantOrderLineId;
      const quantity = line?.quantity;
      if (!lineId || typeof lineId !== "string") throw cxError("return_line_invalid", "each return line needs a merchantOrderLineId");
      if (seen.has(lineId)) throw cxError("return_line_invalid", "a merchant order line can appear only once in a return");
      seen.add(lineId);
      if (!Number.isInteger(quantity) || quantity <= 0) {
        throw cxError("return_line_invalid", "each return line quantity must be a positive integer");
      }
      const lineReasonKey = line.reasonKey ?? null;
      if (lineReasonKey !== null) {
        validateReasonKey(lineReasonKey);
        if (!(await isKnownReturnReason(client, orgId, lineReasonKey))) {
          throw cxError("return_reason_unknown", `unknown return reason: ${lineReasonKey}`);
        }
      }
      const { rows: [ordered] } = await client.query(
        "SELECT id, quantity FROM merchant_order_lines WHERE id = $1 AND order_id = $2",
        [lineId, orderId],
      );
      if (!ordered) throw cxError("return_line_invalid", "a return line does not belong to this order");
      if (quantity > Number(ordered.quantity)) {
        throw cxError("return_quantity_exceeds_ordered", `return quantity ${quantity} exceeds the ordered quantity ${ordered.quantity} for this line`);
      }
      validatedLines.push({ merchantOrderLineId: lineId, quantity, reasonKey: lineReasonKey });
    }
  }

  const rmaNumber = await mintRmaNumber(client);
  const { rows: [request] } = await client.query(
    `INSERT INTO return_requests (order_id, reason, reason_key, rma_number, requested_by)
     VALUES ($1, $2, $3, $4, 'customer') RETURNING id, order_id, reason, reason_key, rma_number, status, requested_by, created_at, updated_at`,
    [orderId, cleanReason, reasonKey, rmaNumber],
  );
  for (const line of validatedLines) {
    await client.query(
      `INSERT INTO return_request_lines (org_id, return_request_id, merchant_order_line_id, quantity, reason_key)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, request.id, line.merchantOrderLineId, line.quantity, line.reasonKey],
    );
  }
  return {
    ...normalizeReturn(request),
    orderNumber: null,
    storeId: order.store_id,
    lines: validatedLines,
  };
}

// --- Status machine ---

// Move a return to a new status, enforcing the machine by looking
// the edge up in state_transitions (entity 'return_requests') — the
// same check transitionLeak in bi-leakage.mjs performs. An edge
// that is not in the table throws a coded error naming the
// from/to states; the DB trigger enforces the same graph as a
// backstop. `memberId` is recorded in the audit trail by the
// caller (admin pages); the engine itself only moves the row.
export async function transitionReturn(client, orgId, returnRequestId, toStatus, { memberId = null } = {}) {
  if (!RETURN_STATUSES.includes(toStatus)) {
    throw cxError("invalid_return_status", `unknown return status: ${toStatus}`);
  }
  const { rows: [current] } = await client.query(
    `SELECT rr.id, rr.status FROM return_requests rr
       JOIN merchant_orders o ON o.id = rr.order_id
       JOIN stores s ON s.id = o.store_id
      WHERE rr.id = $1 AND s.org_id = $2`,
    [returnRequestId, orgId],
  );
  if (!current) throw cxError("return_not_found", "no such return request in this org");
  const { rows: [edge] } = await client.query(
    "SELECT 1 AS ok FROM state_transitions WHERE entity = 'return_requests' AND from_status IS NOT DISTINCT FROM $1 AND to_status = $2",
    [current.status, toStatus],
  );
  if (!edge) {
    throw cxError("invalid_transition", `return request cannot move from ${current.status} to ${toStatus}`);
  }
  const { rows: [updated] } = await client.query(
    "UPDATE return_requests SET status = $1, updated_at = now() WHERE id = $2 RETURNING *",
    [toStatus, returnRequestId],
  );
  return normalizeReturn({ ...updated, order_number: null, store_id: null, customer_id: null, customer_email: null, customer_name: null });
}

export async function approveReturn(client, orgId, returnRequestId, opts = {}) {
  return transitionReturn(client, orgId, returnRequestId, "approved", opts);
}
export async function rejectReturn(client, orgId, returnRequestId, opts = {}) {
  return transitionReturn(client, orgId, returnRequestId, "rejected", opts);
}
export async function cancelReturn(client, orgId, returnRequestId, opts = {}) {
  return transitionReturn(client, orgId, returnRequestId, "cancelled", opts);
}
export async function receiveReturn(client, orgId, returnRequestId, opts = {}) {
  return transitionReturn(client, orgId, returnRequestId, "received", opts);
}
export async function completeReturn(client, orgId, returnRequestId, opts = {}) {
  return transitionReturn(client, orgId, returnRequestId, "completed", opts);
}

/** One return with its order + customer + per-line breakdown, or null. */
export async function getReturn(client, orgId, returnRequestId) {
  const { rows: [row] } = await client.query(
    `SELECT rr.*, o.order_number, o.store_id, o.customer_id, c.email AS customer_email, c.name AS customer_name
       FROM return_requests rr
       JOIN merchant_orders o ON o.id = rr.order_id
       JOIN stores s ON s.id = o.store_id
       LEFT JOIN customers c ON c.id = o.customer_id
      WHERE rr.id = $1 AND s.org_id = $2`,
    [returnRequestId, orgId],
  );
  if (!row) return null;
  const { rows: lines } = await client.query(
    `SELECT rrl.id, rrl.merchant_order_line_id, rrl.quantity, rrl.reason_key,
            mol.quantity AS ordered_quantity, mol.unit_price_minor, mol.currency,
            v.sku, p.name AS product_name
       FROM return_request_lines rrl
       JOIN merchant_order_lines mol ON mol.id = rrl.merchant_order_line_id
       JOIN product_variants v ON v.id = mol.variant_id
       JOIN products p ON p.id = v.product_id
      WHERE rrl.return_request_id = $1 ORDER BY rrl.created_at ASC`,
    [returnRequestId],
  );
  const { rows: refunds } = await client.query(
    "SELECT id, amount_minor, currency, status, created_at FROM refunds WHERE return_request_id = $1 ORDER BY created_at ASC",
    [returnRequestId],
  );
  return { ...normalizeReturn(row), lines, refunds };
}

/** Owner queue: newest first, with order + customer info joined. */
export async function listReturns(client, orgId, { storeId = null, status = null, limit = 100 } = {}) {
  if (status !== null && !RETURN_STATUSES.includes(status)) {
    throw cxError("invalid_return_status", `unknown return status: ${status}`);
  }
  const conditions = ["s.org_id = $1"];
  const params = [orgId];
  if (storeId !== null) { params.push(storeId); conditions.push("o.store_id = $" + params.length); }
  if (status !== null) { params.push(status); conditions.push("rr.status = $" + params.length); }
  params.push(Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100);
  const { rows } = await client.query(
    `SELECT rr.*, o.order_number, o.store_id, o.customer_id, c.email AS customer_email, c.name AS customer_name
       FROM return_requests rr
       JOIN merchant_orders o ON o.id = rr.order_id
       JOIN stores s ON s.id = o.store_id
       LEFT JOIN customers c ON c.id = o.customer_id
      WHERE ${conditions.join(" AND ")}
      ORDER BY rr.created_at DESC, rr.id DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeReturn);
}

/** The signed-in customer's own returns for one store (the /returns page). */
export async function listCustomerReturns(client, storeId, customerId, { limit = 100 } = {}) {
  const { rows } = await client.query(
    `SELECT rr.*, o.order_number, o.store_id, o.customer_id
       FROM return_requests rr
       JOIN merchant_orders o ON o.id = rr.order_id
      WHERE o.store_id = $1 AND o.customer_id = $2
      ORDER BY rr.created_at DESC, rr.id DESC LIMIT $3`,
    [storeId, customerId, Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100],
  );
  return rows.map((r) => normalizeReturn({ ...r, customer_email: null, customer_name: null }));
}

function validateDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    throw cxError("invalid_date", "date must be a YYYY-MM-DD calendar date");
  }
  return date;
}

/**
 * Per-reason return rates from REAL return rows only, in the
 * window [from, to] (inclusive, by created_at date in the test-DB
 * timezone). Returns { total, from, to, rates: [{ reasonKey,
 * label, count, share }] } where share is count / total (0 when
 * there are no returns at all). Every taxonomy reason appears,
 * even with count 0. A reason_key that is NULL on the request, or
 * not in this org's taxonomy, is grouped as `unrecorded` — its
 * count is stated, never hidden.
 */
export async function getReturnRates(client, orgId, { storeId = null, from = null, to = null } = {}) {
  if (from !== null) validateDate(from);
  if (to !== null) validateDate(to);
  const reasons = await listReturnReasons(client, orgId);
  const knownKeys = new Set(reasons.map((r) => r.reasonKey));
  // Bucket on the date part of created_at in the DB timezone
  // (created_at::text, per the repo convention for date bucketing).
  const conditions = ["s.org_id = $1"];
  const params = [orgId];
  if (storeId !== null) { params.push(storeId); conditions.push("o.store_id = $" + params.length); }
  if (from !== null) { params.push(from); conditions.push("(rr.created_at::text)::date >= $" + params.length + "::date"); }
  if (to !== null) { params.push(to); conditions.push("(rr.created_at::text)::date <= $" + params.length + "::date"); }
  const { rows } = await client.query(
    `SELECT rr.reason_key, COUNT(*)::int AS n
       FROM return_requests rr
       JOIN merchant_orders o ON o.id = rr.order_id
       JOIN stores s ON s.id = o.store_id
      WHERE ${conditions.join(" AND ")}
      GROUP BY rr.reason_key`,
    params,
  );
  const counts = new Map();
  let total = 0;
  let unrecorded = 0;
  for (const row of rows) {
    total += row.n;
    if (row.reason_key === null || !knownKeys.has(row.reason_key)) unrecorded += row.n;
    else counts.set(row.reason_key, row.n);
  }
  const rates = reasons.map((r) => ({
    reasonKey: r.reasonKey,
    label: r.label,
    count: counts.get(r.reasonKey) ?? 0,
    share: total === 0 ? 0 : (counts.get(r.reasonKey) ?? 0) / total,
  }));
  rates.push({ reasonKey: "unrecorded", label: "Unrecorded", count: unrecorded, share: total === 0 ? 0 : unrecorded / total });
  return { total, from, to, rates };
}
