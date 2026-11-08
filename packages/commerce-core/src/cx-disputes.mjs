// @botsteam-commerce/commerce-core — Wave 0062, CX reliability:
// Supplier Disputes (Blueprint §47).
//
// Owner-managed dispute cases against a supplier: a case is opened,
// evidence is attached, a resolution is proposed, and the case is
// resolved or closed. The status machine lives in the
// `state_transitions` table (entity `cx_supplier_disputes`) and is
// enforced here before every write — the same lookup pattern
// bi-leakage.mjs uses — so an illegal move fails with a coded
// error naming the from/to statuses instead of a raw DB error.
//
// Money honesty: `resolveDispute` RECORDS the agreed amounts
// (amount_minor / currency + resolution text) and moves NO money.
// There is no ledger write, no refund, no payment here. An actual
// refund goes through the existing `issueRefund` (refunds.mjs)
// separately and is linked to the case by adding a 'refund'-type
// evidence row pointing at the refunds row.
//
// Evidence references are real: when a referenceId is given, the
// referenced row must exist (in this org) or the add fails with
// `dispute_evidence_reference_missing`. A 'note' row carries no
// reference. There is no binary evidence upload in this wave and
// no supplier-facing portal — disputes are owner-managed only.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT (the caller owns the transaction), errors are Error
// objects with a `.code` property. Money is integer minor units.

export const DISPUTE_TYPES = ["quality", "late_delivery", "wrong_item", "damaged", "missing", "billing"];
export const DISPUTE_STATUSES = ["opened", "evidence", "proposed", "resolved", "closed"];
export const DISPUTE_EVIDENCE_TYPES = ["order", "purchase", "tracking", "note", "refund"];

function disputeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateCurrency(currency) {
  if (currency === null || currency === undefined) return null;
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
    throw disputeError("invalid_currency", "currency must be a 3-letter ISO code");
  }
  return currency;
}

function validateAmount(amountMinor) {
  if (amountMinor === null || amountMinor === undefined) return null;
  if (!Number.isInteger(amountMinor) || amountMinor < 0) {
    throw disputeError("invalid_amount", "amountMinor must be an integer >= 0");
  }
  return amountMinor;
}

function normalizeDispute(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    supplierId: row.supplier_id,
    supplierPurchaseId: row.supplier_purchase_id,
    orderId: row.order_id,
    disputeType: row.dispute_type,
    status: row.status,
    amountMinor: row.amount_minor === null ? null : Number(row.amount_minor),
    currency: row.currency,
    summary: row.summary,
    resolution: row.resolution,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeEvidence(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    disputeId: row.dispute_id,
    evidenceType: row.evidence_type,
    referenceId: row.reference_id,
    note: row.note,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

async function loadDispute(client, orgId, disputeId) {
  const { rows: [dispute] } = await client.query(
    "SELECT * FROM cx_supplier_disputes WHERE id = $1 AND org_id = $2",
    [disputeId, orgId],
  );
  if (!dispute) throw disputeError("dispute_not_found", "no such supplier dispute in this org");
  return dispute;
}

// Machine enforcement via the state_transitions table: the edge
// (from -> to) must exist for entity cx_supplier_disputes, else a
// coded error naming both ends. Returns the updated row.
async function transitionDisputeRow(client, orgId, dispute, toStatus, extra = {}) {
  const { rows: [edge] } = await client.query(
    "SELECT 1 AS ok FROM state_transitions WHERE entity = 'cx_supplier_disputes' AND from_status IS NOT DISTINCT FROM $1 AND to_status = $2",
    [dispute.status, toStatus],
  );
  if (!edge) {
    throw disputeError(
      "invalid_transition",
      `supplier dispute cannot move from ${dispute.status} to ${toStatus}`,
    );
  }
  const sets = ["status = $1", "updated_at = now()"];
  const params = [toStatus];
  for (const [column, value] of Object.entries(extra)) {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  }
  params.push(dispute.id);
  const { rows: [updated] } = await client.query(
    `UPDATE cx_supplier_disputes SET ${sets.join(", ")} WHERE id = $${params.length} RETURNING *`,
    params,
  );
  return normalizeDispute(updated);
}

export async function openDispute(client, orgId, { storeId = null, supplierId, supplierPurchaseId = null, orderId = null, disputeType, amountMinor = null, currency = null, summary }) {
  if (!DISPUTE_TYPES.includes(disputeType)) {
    throw disputeError("invalid_dispute_type", `unknown dispute type: ${disputeType}`);
  }
  if (typeof summary !== "string" || summary.trim().length === 0) {
    throw disputeError("invalid_summary", "summary is required and must be non-empty");
  }
  const amount = validateAmount(amountMinor);
  const code = validateCurrency(currency);
  if (!supplierId) throw disputeError("invalid_supplier", "supplierId is required");
  const { rows: [supplier] } = await client.query(
    "SELECT id FROM suppliers WHERE id = $1 AND org_id = $2",
    [supplierId, orgId],
  );
  if (!supplier) throw disputeError("invalid_supplier", "no such supplier in this org");
  if (storeId !== null) {
    const { rows: [store] } = await client.query(
      "SELECT id FROM stores WHERE id = $1 AND org_id = $2",
      [storeId, orgId],
    );
    if (!store) throw disputeError("invalid_store", "no such store in this org");
  }
  if (supplierPurchaseId !== null) {
    const { rows: [purchase] } = await client.query(
      `SELECT sp.id FROM supplier_purchases sp JOIN suppliers s ON s.id = sp.supplier_id
        WHERE sp.id = $1 AND s.org_id = $2`,
      [supplierPurchaseId, orgId],
    );
    if (!purchase) throw disputeError("invalid_purchase", "no such supplier purchase in this org");
  }
  if (orderId !== null) {
    const { rows: [order] } = await client.query(
      `SELECT o.id FROM merchant_orders o JOIN stores s ON s.id = o.store_id
        WHERE o.id = $1 AND s.org_id = $2`,
      [orderId, orgId],
    );
    if (!order) throw disputeError("invalid_order", "no such order in this org");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO cx_supplier_disputes (org_id, store_id, supplier_id, supplier_purchase_id, order_id, dispute_type, status, amount_minor, currency, summary)
     VALUES ($1, $2, $3, $4, $5, $6, 'opened', $7, $8, $9) RETURNING *`,
    [orgId, storeId, supplierId, supplierPurchaseId, orderId, disputeType, amount, code, summary.trim()],
  );
  return normalizeDispute(row);
}

// The referenced row must exist in this org, per evidence type:
// order -> merchant_orders, purchase -> supplier_purchases,
// tracking -> tracking_events, refund -> refunds. A 'note' row
// carries no reference — a referenceId with it is refused.
async function requireEvidenceReference(client, orgId, evidenceType, referenceId) {
  if (referenceId === null || referenceId === undefined) return;
  if (evidenceType === "note") {
    throw disputeError("invalid_evidence_reference", "note evidence carries no referenceId");
  }
  let found = null;
  if (evidenceType === "order") {
    ({ rows: [found] } = await client.query(
      `SELECT o.id FROM merchant_orders o JOIN stores s ON s.id = o.store_id
        WHERE o.id = $1 AND s.org_id = $2`,
      [referenceId, orgId],
    ));
  } else if (evidenceType === "purchase") {
    ({ rows: [found] } = await client.query(
      `SELECT sp.id FROM supplier_purchases sp JOIN suppliers s ON s.id = sp.supplier_id
        WHERE sp.id = $1 AND s.org_id = $2`,
      [referenceId, orgId],
    ));
  } else if (evidenceType === "tracking") {
    ({ rows: [found] } = await client.query(
      `SELECT te.id FROM tracking_events te
         JOIN fulfillments f ON f.id = te.fulfillment_id
         JOIN merchant_orders o ON o.id = f.order_id
         JOIN stores s ON s.id = o.store_id
        WHERE te.id = $1 AND s.org_id = $2`,
      [referenceId, orgId],
    ));
  } else if (evidenceType === "refund") {
    ({ rows: [found] } = await client.query(
      `SELECT r.id FROM refunds r
         JOIN merchant_orders o ON o.id = r.order_id
         JOIN stores s ON s.id = o.store_id
        WHERE r.id = $1 AND s.org_id = $2`,
      [referenceId, orgId],
    ));
  }
  if (!found) {
    throw disputeError(
      "dispute_evidence_reference_missing",
      `no such ${evidenceType} row ${referenceId} in this org`,
    );
  }
}

export async function addDisputeEvidence(client, orgId, disputeId, { evidenceType, referenceId = null, note = "", createdBy = null }) {
  if (!DISPUTE_EVIDENCE_TYPES.includes(evidenceType)) {
    throw disputeError("invalid_evidence_type", `unknown evidence type: ${evidenceType}`);
  }
  const dispute = await loadDispute(client, orgId, disputeId);
  if (dispute.status === "resolved" || dispute.status === "closed") {
    throw disputeError(
      "invalid_transition",
      `cannot add evidence to a supplier dispute in status ${dispute.status}`,
    );
  }
  await requireEvidenceReference(client, orgId, evidenceType, referenceId);
  const { rows: [row] } = await client.query(
    `INSERT INTO cx_dispute_evidence (org_id, dispute_id, evidence_type, reference_id, note, created_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [orgId, disputeId, evidenceType, referenceId, note ?? "", createdBy],
  );
  // opened -> evidence is a machine move, via the transition
  // lookup — never a raw status UPDATE.
  let updated = normalizeDispute(dispute);
  if (dispute.status === "opened") {
    updated = await transitionDisputeRow(client, orgId, dispute, "evidence");
  }
  return { evidence: normalizeEvidence(row), dispute: updated };
}

export async function transitionDispute(client, orgId, disputeId, toStatus, { memberId = null } = {}) {
  void memberId; // The engine records the move; the admin layer writes the audit row.
  if (!DISPUTE_STATUSES.includes(toStatus)) {
    throw disputeError("invalid_status", `unknown dispute status: ${toStatus}`);
  }
  const dispute = await loadDispute(client, orgId, disputeId);
  return transitionDisputeRow(client, orgId, dispute, toStatus);
}

// evidence -> proposed, with the proposed resolution text. The
// text is required and non-empty — a proposal with nothing
// proposed is not a proposal.
export async function proposeResolution(client, orgId, disputeId, resolution, { memberId = null } = {}) {
  void memberId;
  if (typeof resolution !== "string" || resolution.trim().length === 0) {
    throw disputeError("invalid_resolution", "resolution text is required and must be non-empty");
  }
  const dispute = await loadDispute(client, orgId, disputeId);
  return transitionDisputeRow(client, orgId, dispute, "proposed", { resolution: resolution.trim() });
}

// proposed -> resolved. Records the agreed financial amounts
// (amount_minor / currency) and the resolution text on the case
// row ONLY — it moves no money, writes no ledger row, and issues
// no refund. Any actual refund goes through issueRefund
// separately and is linked by adding a 'refund'-type evidence row.
export async function resolveDispute(client, orgId, disputeId, { amountMinor = null, currency = null, resolution = null, memberId = null } = {}) {
  void memberId;
  const amount = validateAmount(amountMinor);
  const code = validateCurrency(currency);
  if (resolution !== null && resolution !== undefined && (typeof resolution !== "string" || resolution.trim().length === 0)) {
    throw disputeError("invalid_resolution", "resolution text must be non-empty when given");
  }
  const dispute = await loadDispute(client, orgId, disputeId);
  const extra = {};
  if (amount !== null) extra.amount_minor = amount;
  if (code !== null) extra.currency = code;
  if (resolution !== null && resolution !== undefined) extra.resolution = resolution.trim();
  return transitionDisputeRow(client, orgId, dispute, "resolved", extra);
}

export async function listDisputes(client, orgId, { storeId = null, supplierId = null, status = null, limit = 50 } = {}) {
  if (status !== null && !DISPUTE_STATUSES.includes(status)) {
    throw disputeError("invalid_status", `unknown dispute status: ${status}`);
  }
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId !== null) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (supplierId !== null) { params.push(supplierId); conditions.push(`supplier_id = $${params.length}`); }
  if (status !== null) { params.push(status); conditions.push(`status = $${params.length}`); }
  params.push(Math.max(1, Math.min(500, Number(limit) || 50)));
  const { rows } = await client.query(
    `SELECT * FROM cx_supplier_disputes WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeDispute);
}

export async function getDispute(client, orgId, disputeId) {
  const dispute = await loadDispute(client, orgId, disputeId);
  const { rows } = await client.query(
    "SELECT * FROM cx_dispute_evidence WHERE dispute_id = $1 AND org_id = $2 ORDER BY created_at, id",
    [disputeId, orgId],
  );
  return { ...normalizeDispute(dispute), evidence: rows.map(normalizeEvidence) };
}
