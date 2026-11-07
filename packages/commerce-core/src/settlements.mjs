// @botsteam-commerce/commerce-core — P3-08 settlement import and reconciliation.
//
// Definition of done (master plan): "Captures/refunds/fees/payout report".
//
// A settlement batch is the PSP's report of what it actually paid
// out. The import stores the PSP's claim (totals + optional
// per-event lines) and reconciles it against OUR records in the same
// window, in the same currency — captured events, succeeded refunds,
// chargeback fees — in the same transaction. The result is a batch
// status (matched / variance / resolved) with per-field deltas, and
// a per-line status (matched / unmatched / unverified).
//
// The PSP's own arithmetic is validated at import: payout must equal
// captured - refunded - fees, and rangeStart must be before rangeEnd.
// A re-import of the same (org, provider, batch_id) updates the
// stored totals and re-runs the reconciliation instead of
// duplicating — our side may have moved since (a late refund), and
// the report must stay current.
//
// Two honest limits, by design (also in migration 0035):
// 1. The window is by OUR record time, while a PSP settles days
//    later — a variance can mean "timing" rather than "wrong". Ops
//    resolves it with a note; the resolution is audited.
// 2. PSP processing fees have no record on our side, so 'fee' lines
//    reconcile as 'unverified' — they do not force a variance on
//    their own, but they are shown.
//
// No ledger posting here: the capture / refund / chargeback postings
// already exist (P3-05 / P3-07); the payout is the net cash movement
// the bank statement confirms, and posting it without the sale
// journals would double-count. The settlement report is the
// deliverable; sale journals are P5-04.

import { settlementBatchSchema } from "./validation.mjs";
import { recordEventSafe } from "./funnel.mjs";

function settlementError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function audit(client, orgId, entityType, entityId, action, details, actorRef) {
  const traceId = await client.query("SELECT current_setting('app.trace_id', true) AS t");
  await client.query(
    `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details, trace_id)
     VALUES ($1, 'system', $2, $3, $4, $5, $6::jsonb, $7)`,
    [orgId, actorRef ?? null, entityType, entityId, action, JSON.stringify(details), traceId.rows[0].t || null],
  );
}

// OUR totals for a window: captured events, succeeded refunds,
// chargeback fees, and the count of captured events — the same
// window the PSP's batch covers.
export async function computeOurTotals(client, { rangeStart, rangeEnd, currency }) {
  const { rows: [captured] } = await client.query(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount_minor), 0)::int AS total
       FROM payment_events WHERE event_type = 'captured' AND currency = $1
       AND received_at >= $2 AND received_at < $3`,
    [currency, rangeStart, rangeEnd],
  );
  const { rows: [refunded] } = await client.query(
    `SELECT COALESCE(SUM(amount_minor), 0)::int AS total FROM refunds
      WHERE status = 'succeeded' AND currency = $1 AND created_at >= $2 AND created_at < $3`,
    [currency, rangeStart, rangeEnd],
  );
  const { rows: [fees] } = await client.query(
    `SELECT COALESCE(SUM(fee_minor), 0)::int AS total FROM chargebacks
      WHERE currency = $1 AND created_at >= $2 AND created_at < $3`,
    [currency, rangeStart, rangeEnd],
  );
  return {
    capturedMinor: captured.total,
    refundedMinor: refunded.total,
    feesMinor: fees.total,
    payoutMinor: captured.total - refunded.total - fees.total,
    settlementCount: captured.n,
  };
}

async function reconcileLine(client, line) {
  if (line.refType === "fee" || line.refType === "adjustment") {
    return "unverified";
  }
  if (line.refType === "capture") {
    const { rows: [event] } = await client.query(
      "SELECT amount_minor FROM payment_events WHERE event_type = 'captured' AND provider_event_id = $1",
      [line.ref],
    );
    if (!event) return "unmatched";
    return event.amount_minor === line.amountMinor ? "matched" : "unmatched";
  }
  if (line.refType === "refund") {
    const { rows: [refund] } = await client.query(
      "SELECT amount_minor, status FROM refunds WHERE provider_refund_id = $1",
      [line.ref],
    );
    if (!refund || refund.status !== "succeeded") return "unmatched";
    return refund.amount_minor === -line.amountMinor ? "matched" : "unmatched";
  }
  // chargeback_fee: the ref is the provider chargeback id.
  const { rows: [cb] } = await client.query(
    "SELECT fee_minor FROM chargebacks WHERE provider_chargeback_id = $1",
    [line.ref],
  );
  if (!cb) return "unmatched";
  return cb.fee_minor === line.feeMinor ? "matched" : "unmatched";
}

function validateBatchTotals(batch) {
  if (batch.capturedMinor - batch.refundedMinor - batch.feesMinor !== batch.payoutMinor) {
    throw settlementError(
      "invalid_settlement_batch",
      `payout ${batch.payoutMinor} does not equal captured ${batch.capturedMinor} - refunded ${batch.refundedMinor} - fees ${batch.feesMinor}`,
    );
  }
  if (new Date(batch.rangeStart) >= new Date(batch.rangeEnd)) {
    throw settlementError("invalid_settlement_range", "settlement range start must be before its end");
  }
  const lines = batch.lines ?? [];
  if (lines.length > 0) {
    const captured = lines.filter((l) => l.refType === "capture").reduce((sum, l) => sum + l.amountMinor, 0);
    const refunded = lines.filter((l) => l.refType === "refund").reduce((sum, l) => sum - l.amountMinor, 0);
    const fees = lines.reduce((sum, l) => sum + l.feeMinor, 0);
    if (captured !== batch.capturedMinor) {
      throw settlementError("invalid_settlement_batch", `capture lines sum to ${captured}, batch says ${batch.capturedMinor}`);
    }
    if (refunded !== batch.refundedMinor) {
      throw settlementError("invalid_settlement_batch", `refund lines sum to ${refunded}, batch says ${batch.refundedMinor}`);
    }
    if (fees !== batch.feesMinor) {
      throw settlementError("invalid_settlement_batch", `line fees sum to ${fees}, batch says ${batch.feesMinor}`);
    }
  }
}

async function reconcileAndStore(client, orgId, batch, batchId) {
  const ours = await computeOurTotals(client, { rangeStart: batch.rangeStart, rangeEnd: batch.rangeEnd, currency: batch.currency });
  const deltas = {
    capturedDeltaMinor: batch.capturedMinor - ours.capturedMinor,
    refundedDeltaMinor: batch.refundedMinor - ours.refundedMinor,
    feesDeltaMinor: batch.feesMinor - ours.feesMinor,
    payoutDeltaMinor: batch.payoutMinor - ours.payoutMinor,
    countDelta: batch.settlementCount - ours.settlementCount,
  };
  const lines = batch.lines ?? [];
  const lineStatuses = [];
  for (const line of lines) {
    lineStatuses.push(await reconcileLine(client, line));
  }
  const anyUnmatched = lineStatuses.includes("unmatched");
  const anyDelta = Object.values(deltas).some((d) => d !== 0);
  const status = anyDelta || anyUnmatched ? "variance" : "matched";
  await client.query(
    `UPDATE settlement_batches
        SET captured_minor = $1, refunded_minor = $2, fees_minor = $3, payout_minor = $4, settlement_count = $5,
            captured_delta_minor = $6, refunded_delta_minor = $7, fees_delta_minor = $8, payout_delta_minor = $9,
            count_delta = $10, status = $11, updated_at = now()
      WHERE id = $12`,
    [batch.capturedMinor, batch.refundedMinor, batch.feesMinor, batch.payoutMinor, batch.settlementCount,
     deltas.capturedDeltaMinor, deltas.refundedDeltaMinor, deltas.feesDeltaMinor, deltas.payoutDeltaMinor,
     deltas.countDelta, status, batchId],
  );
  await client.query("DELETE FROM settlement_lines WHERE batch_id = $1", [batchId]);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    await client.query(
      `INSERT INTO settlement_lines (batch_id, org_id, ref_type, ref, amount_minor, fee_minor, tax_minor, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [batchId, orgId, line.refType, line.ref, line.amountMinor, line.feeMinor, line.taxMinor, lineStatuses[i]],
    );
  }
  return { status, deltas, ours, lineStatuses };
}

// The single import path. Validates the batch, upserts it by
// (org, provider, batch_id), and reconciles it in the same tx.
export async function importSettlementBatch(client, orgId, rawBatch) {
  const parsed = settlementBatchSchema.safeParse(rawBatch);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw settlementError("invalid_settlement_batch", `${first.path.join(".")}: ${first.message}`);
  }
  const batch = parsed.data;
  validateBatchTotals(batch);
  const { rows: [existing] } = await client.query(
    "SELECT id, status FROM settlement_batches WHERE org_id = $1 AND provider = $2 AND batch_id = $3",
    [orgId, batch.provider, batch.batchId],
  );
  let batchId;
  let duplicate = false;
  if (existing) {
    batchId = existing.id;
    duplicate = true;
    // A resolved variance stays resolved on re-import: the operator
    // already decided it. Only the deltas are refreshed.
    if (existing.status === "resolved") {
      const ours = await computeOurTotals(client, { rangeStart: batch.rangeStart, rangeEnd: batch.rangeEnd, currency: batch.currency });
      await client.query(
        `UPDATE settlement_batches
            SET captured_delta_minor = $1, refunded_delta_minor = $2, fees_delta_minor = $3,
                payout_delta_minor = $4, count_delta = $5, updated_at = now() WHERE id = $6`,
        [batch.capturedMinor - ours.capturedMinor, batch.refundedMinor - ours.refundedMinor,
         batch.feesMinor - ours.feesMinor, batch.payoutMinor - ours.payoutMinor,
         batch.settlementCount - ours.settlementCount, batchId],
      );
      return { batchId, duplicate, status: "resolved" };
    }
  } else {
    const { rows: [created] } = await client.query(
      `INSERT INTO settlement_batches (org_id, provider, batch_id, range_start, range_end, currency,
         captured_minor, refunded_minor, fees_minor, payout_minor, settlement_count)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [orgId, batch.provider, batch.batchId, batch.rangeStart, batch.rangeEnd, batch.currency,
       batch.capturedMinor, batch.refundedMinor, batch.feesMinor, batch.payoutMinor, batch.settlementCount],
    );
    batchId = created.id;
  }
  const result = await reconcileAndStore(client, orgId, batch, batchId);
  await audit(client, orgId, "settlement_batches", batchId, duplicate ? "settlement_batch_reimported" : "settlement_batch_imported", {
    provider: batch.provider, batch_id: batch.batchId, currency: batch.currency,
    range_start: batch.rangeStart, range_end: batch.rangeEnd,
    captured_minor: batch.capturedMinor, refunded_minor: batch.refundedMinor,
    fees_minor: batch.feesMinor, payout_minor: batch.payoutMinor, status: result.status,
    deltas: result.deltas,
  }, batch.batchId);
  await recordEventSafe(client, orgId, { type: "settlement_imported", sourceEventId: `settlement:${batchId}`, occurredAt: new Date(), payload: { batchId, provider: batch.provider, batchIdExternal: batch.batchId } });
  if (result.status === "variance") {
    await recordEventSafe(client, orgId, { type: "settlement_variance", sourceEventId: `settlement_variance:${batchId}`, occurredAt: new Date(), payload: { batchId, provider: batch.provider, deltas: result.deltas } });
  }
  return { batchId, duplicate, status: result.status, deltas: result.deltas, ours: result.ours };
}

// Re-run the reconciliation for a stored batch (our side may have
// moved since the import — a late refund, a won chargeback).
export async function reconcileSettlementBatch(client, orgId, batchId) {
  const { rows: [row] } = await client.query(
    `SELECT provider, batch_id, range_start, range_end, currency, captured_minor, refunded_minor,
            fees_minor, payout_minor, settlement_count, status
       FROM settlement_batches WHERE id = $1`,
    [batchId],
  );
  if (!row) throw settlementError("settlement_not_found", "no such settlement batch");
  if (row.status === "resolved") {
    throw settlementError("settlement_resolved", "a resolved variance is not re-reconciled — it was decided by hand");
  }
  const { rows: lines } = await client.query(
    "SELECT ref_type AS \"refType\", ref, amount_minor AS \"amountMinor\", fee_minor AS \"feeMinor\", tax_minor AS \"taxMinor\" FROM settlement_lines WHERE batch_id = $1 ORDER BY created_at",
    [batchId],
  );
  const batch = {
    provider: row.provider, batchId: row.batch_id,
    rangeStart: row.range_start.toISOString(), rangeEnd: row.range_end.toISOString(),
    currency: row.currency, capturedMinor: row.captured_minor, refundedMinor: row.refunded_minor,
    feesMinor: row.fees_minor, payoutMinor: row.payout_minor, settlementCount: row.settlement_count, lines,
  };
  const result = await reconcileAndStore(client, orgId, batch, batchId);
  await audit(client, orgId, "settlement_batches", batchId, "settlement_batch_reconciled", {
    batch_id: row.batch_id, status: result.status, deltas: result.deltas,
  }, row.batch_id);
  return { batchId, status: result.status, deltas: result.deltas, ours: result.ours };
}

// Resolve a variance by hand, with a note (e.g. "settlement timing
// lag" or "PSP processing fees, expected"). Audited; a resolved batch
// is never re-reconciled automatically.
export async function resolveSettlementVariance(client, orgId, { batchId, note }) {
  if (typeof note !== "string" || note.trim().length === 0) {
    throw settlementError("invalid_resolution_note", "resolving a variance needs a note explaining why");
  }
  const { rows: [row] } = await client.query(
    "SELECT id, batch_id, status FROM settlement_batches WHERE id = $1 FOR UPDATE",
    [batchId],
  );
  if (!row) throw settlementError("settlement_not_found", "no such settlement batch");
  if (row.status !== "variance") {
    throw settlementError("settlement_not_variance", `only a variance can be resolved (this batch is ${row.status})`);
  }
  await client.query(
    "UPDATE settlement_batches SET status = 'resolved', resolution_note = $1, updated_at = now() WHERE id = $2",
    [note.trim(), batchId],
  );
  await audit(client, orgId, "settlement_batches", batchId, "settlement_variance_resolved", {
    batch_id: row.batch_id, resolution_note: note.trim(),
  }, row.batch_id);
  await recordEventSafe(client, orgId, { type: "settlement_resolved", sourceEventId: `settlement_resolved:${batchId}`, occurredAt: new Date(), payload: { batchId, note } });
  return { batchId, status: "resolved" };
}

export async function listSettlementBatches(client, orgId) {
  const { rows } = await client.query(
    `SELECT id, provider, batch_id, range_start, range_end, currency,
            captured_minor, refunded_minor, fees_minor, payout_minor, settlement_count,
            captured_delta_minor, refunded_delta_minor, fees_delta_minor, payout_delta_minor,
            count_delta, status, resolution_note, created_at
       FROM settlement_batches ORDER BY created_at DESC LIMIT 100`,
  );
  return rows;
}

export async function listSettlementLines(client, batchId) {
  const { rows } = await client.query(
    `SELECT id, ref_type, ref, amount_minor, fee_minor, tax_minor, status, created_at
       FROM settlement_lines WHERE batch_id = $1 ORDER BY created_at`,
    [batchId],
  );
  return rows;
}
