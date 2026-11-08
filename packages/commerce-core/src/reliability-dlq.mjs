// @botsteam-commerce/commerce-core — Wave 0066, Reliability + Security + Docs:
// Outbox relay + dead-letter queue (Blueprint §26).
//
// relayOutbox claims due pending outbox rows via
// claim_outbox_messages(10) and delivers each one through a
// caller-provided `deliver` function. There is no built-in
// deliverer: without one the relay throws
// `outbox_relay_no_deliverer` before claiming anything — nothing
// is marked delivered and no consumer is invented.
//
// Per-row outcome (the outbox machine in migration 0005 is
// enforced by the DB trigger, so the relay walks it one legal
// edge at a time):
//   * deliver succeeds -> sending -> sent.
//   * deliver fails -> sending -> failed, last_error set,
//     next_attempt_at = now + 2^attempts minutes (capped at 60),
//     then failed -> pending for a retryable failure:
//     claim_outbox_messages only ever claims 'pending' rows, so
//     the backoff (not the status) is what paces the retry.
//     claim_outbox_messages already increments attempts when it
//     claims, so that increment IS the attempt count — the relay
//     does not increment again, or a row would die after 3
//     deliveries instead of maxAttempts.
//   * attempts >= maxAttempts -> failed -> dead, plus an upserted
//     reliability_dlq_messages row (deduped on
//     (org, outbox_message_id)); a redriven row that fails again
//     updates the SAME DLQ row back to dead (redriven -> dead),
//     never a duplicate.
//
// DLQ machine (reliability_dlq_messages): dead -> redriven /
// discarded; redriven -> dead.
//
// redriveDlq re-issues the outbox row as pending (attempts kept)
// and marks the DLQ row redriven. One frozen-schema fact shapes
// the implementation: migration 0005 gives 'dead' NO outgoing
// outbox edge, so a direct UPDATE dead -> pending is rejected by
// the DB trigger ('illegal status transition dead -> pending').
// The redrive therefore deletes the dead outbox row and inserts
// a fresh pending row with the SAME id, idempotency key,
// attempts, last_error and created_at (NULL -> pending is a
// legal initial status), then re-records the DLQ row with the
// same id as redriven. Everything runs inside the caller's
// transaction, so it is atomic and observably identical to a
// status reset — but if a future migration adds the
// ('outbox_messages', 'dead', 'pending') edge, this should be
// simplified to a plain UPDATE.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT (the caller owns the transaction), errors are Error
// objects with a `.code` property.

import { walkMachine } from "./ai-manager.mjs";

export const OUTBOX_RELAY_CLAIM_LIMIT = 10;
export const OUTBOX_DEFAULT_MAX_ATTEMPTS = 5;
export const OUTBOX_MAX_BACKOFF_MINUTES = 60;

function dlqError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function mapDlqRow(row) {
  return {
    id: row.id,
    orgId: row.org_id,
    outboxMessageId: row.outbox_message_id,
    destination: row.destination,
    eventType: row.event_type,
    failureReason: row.failure_reason,
    attempts: row.attempts,
    status: row.status,
    redrivenAt: row.redriven_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function backoffMinutes(attempts) {
  return Math.min(2 ** attempts, OUTBOX_MAX_BACKOFF_MINUTES);
}

function errorReason(err) {
  const message = err instanceof Error ? err.message : String(err ?? "");
  const reason = (message || "delivery_failed").slice(0, 1000);
  return reason.length > 0 ? reason : "delivery_failed";
}

async function upsertDlqRow(client, orgId, outboxRow, reason) {
  const { rows } = await client.query(
    `INSERT INTO reliability_dlq_messages (org_id, outbox_message_id, destination, event_type, failure_reason, attempts, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'dead')
     ON CONFLICT (org_id, outbox_message_id) DO UPDATE
       SET status = 'dead', failure_reason = EXCLUDED.failure_reason,
           attempts = EXCLUDED.attempts, updated_at = now()
       WHERE reliability_dlq_messages.status IN ('dead', 'redriven')
     RETURNING *`,
    [orgId, outboxRow.id, outboxRow.destination, outboxRow.event_type, reason, outboxRow.attempts],
  );
  return rows[0] ? mapDlqRow(rows[0]) : null;
}

/**
 * Relay due pending outbox rows for the org through `deliver`.
 * `deliver` is `async ({ id, destination, eventType, payload }) => void`.
 * Returns `{ claimed, sent, failed, dead }` counts.
 */
export async function relayOutbox(client, orgId, { deliver, maxAttempts = OUTBOX_DEFAULT_MAX_ATTEMPTS } = {}) {
  if (typeof deliver !== "function") {
    throw dlqError(
      "outbox_relay_no_deliverer",
      "relayOutbox needs a deliver function — refusing to mark anything delivered without one",
    );
  }
  const { rows: claimed } = await client.query(
    `SELECT * FROM claim_outbox_messages(${OUTBOX_RELAY_CLAIM_LIMIT})`,
  );
  // claim_outbox_messages has no org argument; RLS (app.org_id, set
  // by the caller's asOrg) scopes it, and this filter is the
  // second line of defence — never deliver another org's rows.
  const due = claimed.filter((row) => row.org_id === orgId);
  let sent = 0;
  let failed = 0;
  let dead = 0;
  for (const row of due) {
    try {
      await deliver({
        id: row.id,
        destination: row.destination,
        eventType: row.event_type,
        payload: row.payload ?? null,
      });
      await client.query(
        "UPDATE outbox_messages SET status = 'sent', updated_at = now() WHERE id = $1 AND org_id = $2",
        [row.id, orgId],
      );
      sent += 1;
    } catch (err) {
      const reason = errorReason(err);
      // row.attempts already includes this attempt: the claim
      // incremented it. The backoff is 2^attempts minutes, capped.
      const attempts = row.attempts;
      const nextAttemptAt = new Date(Date.now() + backoffMinutes(attempts) * 60000);
      // sending -> failed (last_error + backoff recorded), then
      // failed -> pending for a retryable failure: claim_outbox_messages
      // only ever claims 'pending' rows, so a row left in 'failed'
      // would never be retried and could never reach dead. The
      // backoff is what paces the retry, not the status.
      await client.query(
        `UPDATE outbox_messages
         SET status = 'failed', last_error = $2, next_attempt_at = $3, updated_at = now()
         WHERE id = $1 AND org_id = $4`,
        [row.id, reason, nextAttemptAt, orgId],
      );
      failed += 1;
      if (attempts >= maxAttempts) {
        // failed -> dead, plus the DLQ row.
        await client.query(
          "UPDATE outbox_messages SET status = 'dead', updated_at = now() WHERE id = $1 AND org_id = $2",
          [row.id, orgId],
        );
        await upsertDlqRow(client, orgId, row, reason);
        dead += 1;
      } else {
        await client.query(
          "UPDATE outbox_messages SET status = 'pending', updated_at = now() WHERE id = $1 AND org_id = $2",
          [row.id, orgId],
        );
      }
    }
  }
  return { claimed: due.length, sent, failed, dead };
}

/** Dead-letter rows for the org, newest first; optionally filtered by status. */
export async function listDlq(client, orgId, { status = null, limit = 50 } = {}) {
  const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const { rows } = status
    ? await client.query(
        `SELECT * FROM reliability_dlq_messages WHERE org_id = $1 AND status = $2 ORDER BY created_at DESC LIMIT $3`,
        [orgId, status, n],
      )
    : await client.query(
        `SELECT * FROM reliability_dlq_messages WHERE org_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [orgId, n],
      );
  return rows.map(mapDlqRow);
}

/** One DLQ row, or an error with code `reliability_dlq_not_found`. */
export async function getDlq(client, orgId, dlqId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM reliability_dlq_messages WHERE id = $1 AND org_id = $2",
    [dlqId, orgId],
  );
  if (!row) throw dlqError("reliability_dlq_not_found", "no such dead-letter message in this org");
  return mapDlqRow(row);
}

/**
 * Redrive a dead DLQ row: the DLQ row becomes redriven
 * (redriven_at = now) and its outbox row goes back to pending
 * with attempts kept, so the next relay claims it again.
 * See the header note for why the outbox reset is a
 * delete + same-id re-insert rather than an UPDATE.
 */
export async function redriveDlq(client, orgId, dlqId) {
  const dlq = await getDlq(client, orgId, dlqId);
  if (dlq.status !== "dead") {
    throw dlqError(
      "reliability_dlq_not_dead",
      `only a dead dead-letter message can be redriven (this one is ${dlq.status})`,
    );
  }
  const { rows: [outbox] } = await client.query(
    "SELECT * FROM outbox_messages WHERE id = $1 AND org_id = $2",
    [dlq.outboxMessageId, orgId],
  );
  if (!outbox) throw dlqError("reliability_dlq_outbox_not_found", "the dead-letter message has no outbox row");
  if (outbox.status === "pending") {
    // Already pending (redriven by another path): just mark redriven.
    await walkMachine(client, "reliability_dlq_messages", "reliability_dlq_messages", dlq.id, "redriven");
    await client.query(
      "UPDATE reliability_dlq_messages SET redriven_at = now(), updated_at = now() WHERE id = $1",
      [dlq.id],
    );
    return getDlq(client, orgId, dlq.id);
  }
  if (outbox.status !== "dead") {
    throw dlqError(
      "reliability_dlq_outbox_not_dead",
      `cannot redrive: the outbox row is ${outbox.status}, not dead`,
    );
  }
  // Delete cascades the DLQ row (FK ON DELETE CASCADE); both rows
  // are re-created below with the same ids inside this transaction.
  await client.query("DELETE FROM outbox_messages WHERE id = $1 AND org_id = $2", [outbox.id, orgId]);
  await client.query(
    `INSERT INTO outbox_messages
       (id, org_id, destination, event_type, payload, idempotency_key, status, attempts, last_error, next_attempt_at, created_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'pending', $7, $8, NULL, $9)`,
    [
      outbox.id,
      orgId,
      outbox.destination,
      outbox.event_type,
      outbox.payload === null ? null : JSON.stringify(outbox.payload),
      outbox.idempotency_key,
      outbox.attempts,
      outbox.last_error,
      outbox.created_at,
    ],
  );
  await client.query(
    `INSERT INTO reliability_dlq_messages
       (id, org_id, outbox_message_id, destination, event_type, failure_reason, attempts, status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'dead', $8)`,
    [
      dlq.id,
      orgId,
      dlq.outboxMessageId,
      dlq.destination,
      dlq.eventType,
      dlq.failureReason,
      dlq.attempts,
      dlq.createdAt,
    ],
  );
  await walkMachine(client, "reliability_dlq_messages", "reliability_dlq_messages", dlq.id, "redriven");
  await client.query(
    "UPDATE reliability_dlq_messages SET redriven_at = now(), updated_at = now() WHERE id = $1",
    [dlq.id],
  );
  return getDlq(client, orgId, dlq.id);
}

/**
 * Discard a dead DLQ row: it stays visible as discarded, and its
 * outbox row stays dead (nothing is retried, nothing is deleted).
 */
export async function discardDlq(client, orgId, dlqId) {
  const dlq = await getDlq(client, orgId, dlqId);
  if (dlq.status !== "dead") {
    throw dlqError(
      "reliability_dlq_not_dead",
      `only a dead dead-letter message can be discarded (this one is ${dlq.status})`,
    );
  }
  await walkMachine(client, "reliability_dlq_messages", "reliability_dlq_messages", dlq.id, "discarded");
  return getDlq(client, orgId, dlq.id);
}
