// @botsteam-commerce/commerce-core — Wave 0062, CX reliability:
// Dunning engine (Blueprint §51).
//
// Scheduled retries + customer notices for stuck payments, driven
// by findStuckPayments (P3-06). Every attempt is a
// cx_dunning_attempts row walking the machine
// NULL -> scheduled -> attempted -> succeeded / failed /
// needs_manual_review (state_transitions-checked, same pattern as
// bi-leakage.mjs). Max 3 retry attempts per order, then the order
// escalates to needs_manual_review — never an unbounded loop.
//
// The money gate is respected, never bypassed: capturing held
// funds needs a bounded-autonomy policy (ai_policies, same rule
// ai-qa.mjs enforces). Without it, the attempt is recorded as
// needs_manual_review with reason 'recovery_needs_approval' and
// no capture is attempted. Confirming an already-captured payment
// and cancelling an unpaid stale order move no money, so they run
// without the gate — exactly the split ai-qa.mjs documents.
//
// Notifications go through queueNotification (Wave 0060): QUEUED
// records only — the `test` provider records them, nothing
// actually sends. A missing customer email skips the notice and
// says so in the attempt detail, never blocks the attempt.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, errors are Error objects with a `.code` property.

import { queueNotification } from "./notifications.mjs";
import { findStuckPayments, recoverPayment } from "./payment-recovery.mjs";

export const DUNNING_ACTIONS = ["retry_capture", "notify_customer", "cancel_stale"];
export const DUNNING_STATUSES = ["scheduled", "attempted", "succeeded", "failed", "needs_manual_review"];
export const DUNNING_MAX_ATTEMPTS = 3;

function dunningError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeAttempt(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    paymentIntentId: row.payment_intent_id,
    orderId: row.order_id,
    attemptNo: Number(row.attempt_no),
    action: row.action,
    status: row.status,
    notificationId: row.notification_id,
    detail: row.detail ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Capturing held funds needs a bounded-autonomy policy — the same rule ai-qa.mjs enforces. */
export async function hasMoneyAuthority(client, orgId) {
  const { rows: [policy] } = await client.query(
    "SELECT authority_mode FROM ai_policies WHERE org_id = $1 AND is_active = true LIMIT 1",
    [orgId],
  );
  return policy?.authority_mode === "bounded_autonomy";
}

// Status machine via the state_transitions table (the same check
// bi-leakage.mjs performs). Anything outside the dunning machine
// throws a .code error.
async function transitionAttempt(client, orgId, attemptId, to) {
  const { rows: [attempt] } = await client.query(
    "SELECT id, status FROM cx_dunning_attempts WHERE id = $1 AND org_id = $2",
    [attemptId, orgId],
  );
  if (!attempt) throw dunningError("attempt_not_found", "no such dunning attempt in this org");
  const { rows: [edge] } = await client.query(
    "SELECT 1 AS ok FROM state_transitions WHERE entity = 'cx_dunning_attempts' AND from_status IS NOT DISTINCT FROM $1 AND to_status = $2",
    [attempt.status, to],
  );
  if (!edge) throw dunningError("invalid_transition", `dunning attempt cannot move from ${attempt.status} to ${to}`);
  const { rows: [updated] } = await client.query(
    "UPDATE cx_dunning_attempts SET status = $1, updated_at = now() WHERE id = $2 RETURNING *",
    [to, attemptId],
  );
  return normalizeAttempt(updated);
}

/** The machine walk, exported for the admin review action (a scheduled attempt goes attempted first). */
export async function transitionDunningAttempt(client, orgId, attemptId, to) {
  return transitionAttempt(client, orgId, attemptId, to);
}

/** Walk an attempt to a terminal state (succeeded / failed / needs_manual_review) from 'attempted'. */
export async function resolveDunningAttempt(client, orgId, attemptId, to, detail = {}) {
  const updated = await transitionAttempt(client, orgId, attemptId, to);
  if (Object.keys(detail).length > 0) {
    const { rows: [row] } = await client.query(
      "UPDATE cx_dunning_attempts SET detail = COALESCE(detail, '{}'::jsonb) || $2::jsonb, updated_at = now() WHERE id = $1 RETURNING *",
      [attemptId, JSON.stringify(detail)],
    );
    return normalizeAttempt(row);
  }
  return updated;
}

/**
 * Schedule the next dunning attempt for an order: attempt_no is
 * one past the highest existing attempt for the order, status
 * 'scheduled'. The max-3 cap lives in runDunningRetry (the
 * scheduler path); this primitive only numbers + records.
 */
export async function scheduleDunningAttempt(client, orgId, { paymentIntentId = null, orderId, action }) {
  if (!DUNNING_ACTIONS.includes(action)) {
    throw dunningError("invalid_dunning_action", `unknown dunning action: ${action}`);
  }
  if (!orderId) throw dunningError("order_required", "a dunning attempt needs an order");
  const { rows: [order] } = await client.query("SELECT id FROM merchant_orders WHERE id = $1", [orderId]);
  if (!order) throw dunningError("order_not_found", "no such order in this org");
  if (paymentIntentId) {
    const { rows: [intent] } = await client.query("SELECT id FROM payment_intents WHERE id = $1", [paymentIntentId]);
    if (!intent) throw dunningError("payment_not_found", "no such payment intent in this org");
  }
  const { rows: [max] } = await client.query(
    "SELECT COALESCE(MAX(attempt_no), 0)::int AS n FROM cx_dunning_attempts WHERE org_id = $1 AND order_id = $2",
    [orgId, orderId],
  );
  const { rows: [row] } = await client.query(
    `INSERT INTO cx_dunning_attempts (org_id, payment_intent_id, order_id, attempt_no, action, status)
     VALUES ($1, $2, $3, $4, $5, 'scheduled') RETURNING *`,
    [orgId, paymentIntentId, orderId, max.n + 1, action],
  );
  return normalizeAttempt(row);
}

/** Dunning attempts for the admin list / one order, newest first. */
export async function listDunningAttempts(client, orgId, { orderId = null, status = null, limit = 100 } = {}) {
  if (status !== null && !DUNNING_STATUSES.includes(status)) throw dunningError("invalid_status", `unknown dunning status: ${status}`);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw dunningError("invalid_limit", "limit must be an integer between 1 and 500");
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (orderId !== null) { params.push(orderId); conditions.push(`order_id = $${params.length}`); }
  if (status !== null) { params.push(status); conditions.push(`status = $${params.length}`); }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM cx_dunning_attempts WHERE ${conditions.join(" AND ")}
     ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeAttempt);
}

/** Queue the customer notice for one attempt (QUEUED only — nothing actually sends). */
async function notifyCustomer(client, orgId, attempt, { orderNumber, outcome }) {
  const { rows: [order] } = await client.query(
    `SELECT mo.customer_id, c.email FROM merchant_orders mo
      LEFT JOIN customers c ON c.id = mo.customer_id WHERE mo.id = $1`,
    [attempt.orderId],
  );
  const email = order?.email ?? null;
  if (!email) return { queued: false, reason: "no_customer_email" };
  const queued = await queueNotification(client, orgId, {
    channel: "email",
    template: "dunning_payment_retry",
    recipient: email,
    payload: {
      orderId: attempt.orderId,
      orderNumber: orderNumber ?? "",
      attemptNo: String(attempt.attemptNo),
      action: attempt.action,
      outcome,
    },
    idempotencyKey: `dunning:${attempt.orderId}:${attempt.attemptNo}`,
    provider: "test",
  });
  await client.query("UPDATE cx_dunning_attempts SET notification_id = $1 WHERE id = $2", [queued.id, attempt.id]);
  return { queued: true, notificationId: queued.id };
}

/**
 * The scheduler job body: work every stuck payment once.
 * - authorized-only: capture the hold (money — needs the
 *   bounded-autonomy policy + a provider, else needs_manual_review
 *   with reason 'recovery_needs_approval'; no capture attempted).
 * - failed: verify the retry path is open ('retry' — moves no money).
 * - captured-but-unconfirmed (amount matches): confirm it (moves no money).
 * - mismatched capture: never auto-resolved — needs_manual_review.
 * - stale quote: cancel the stale order (moves no money).
 * Max 3 retry_capture attempts per order; the 4th pass escalates
 * to needs_manual_review (one notify_customer row) and attempts
 * nothing. Every processed entry records an attempt row AND
 * queues a customer notice (QUEUED only).
 */
export async function runDunningRetry(client, orgId, { provider = null } = {}) {
  const stuck = await findStuckPayments(client, orgId);
  const moneyAuthority = await hasMoneyAuthority(client, orgId);
  const mismatchedIds = new Set(stuck.mismatched.map((m) => m.intentId));
  const work = [];
  for (const entry of stuck.authorizedOnly) {
    work.push({ ...entry, kind: "authorized", action: "retry_capture", recoveryAction: "capture", needsMoney: true });
  }
  for (const entry of stuck.failed) {
    work.push({ ...entry, kind: "failed", action: "retry_capture", recoveryAction: "retry", needsMoney: false });
  }
  for (const entry of stuck.capturedUnconfirmed) {
    if (mismatchedIds.has(entry.intentId)) continue;
    work.push({ ...entry, kind: "captured", action: "retry_capture", recoveryAction: "confirm", needsMoney: false });
  }
  for (const entry of stuck.mismatched) {
    work.push({ ...entry, kind: "mismatched", action: "notify_customer", recoveryAction: null, needsMoney: false, manual: true });
  }
  for (const entry of stuck.staleQuotes) {
    work.push({ ...entry, kind: "stale_quote", action: "cancel_stale", recoveryAction: "cancel-stale-order", needsMoney: false });
  }

  const summary = { processed: 0, succeeded: 0, failed: 0, needsManualReview: 0, skippedMaxAttempts: 0, attempts: [] };
  for (const entry of work) {
    const { rows: [counts] } = await client.query(
      `SELECT COUNT(*) FILTER (WHERE action = 'retry_capture')::int AS retries,
              COUNT(*) FILTER (WHERE status = 'needs_manual_review')::int AS manual
         FROM cx_dunning_attempts WHERE org_id = $1 AND order_id = $2`,
      [orgId, entry.orderId],
    );
    // Max 3 retries per order: escalate once, then attempt nothing.
    if (entry.action === "retry_capture" && counts.retries >= DUNNING_MAX_ATTEMPTS) {
      summary.skippedMaxAttempts += 1;
      if (counts.manual === 0) {
        const escalated = await scheduleDunningAttempt(client, orgId, { paymentIntentId: entry.intentId ?? null, orderId: entry.orderId, action: "notify_customer" });
        await transitionAttempt(client, orgId, escalated.id, "attempted");
        await resolveDunningAttempt(client, orgId, escalated.id, "needs_manual_review", { reason: "max_attempts_reached", attempts: counts.retries });
        await notifyCustomer(client, orgId, escalated, { orderNumber: entry.orderNumber, outcome: "needs_manual_review" });
        summary.needsManualReview += 1;
        summary.attempts.push({ orderId: entry.orderId, attemptNo: escalated.attemptNo, action: "notify_customer", status: "needs_manual_review", outcome: "max_attempts_reached" });
      }
      continue;
    }
    const attempt = await scheduleDunningAttempt(client, orgId, {
      paymentIntentId: entry.intentId ?? null,
      orderId: entry.orderId,
      action: entry.action,
    });
    await transitionAttempt(client, orgId, attempt.id, "attempted");
    summary.processed += 1;
    let outcome;
    let detail = {};
    if (entry.manual) {
      outcome = "needs_manual_review";
      detail = { reason: "needs_manual_review", deltaMinor: entry.deltaMinor ?? null };
    } else if (entry.needsMoney && !moneyAuthority) {
      // Money gate: record + notify, never attempt the capture.
      outcome = "needs_manual_review";
      detail = { reason: "recovery_needs_approval" };
    } else if (entry.needsMoney && !provider) {
      outcome = "needs_manual_review";
      detail = { reason: "recovery_blocked_no_provider" };
    } else {
      try {
        const recovered = await recoverPayment(client, orgId, provider, {
          providerIntentId: entry.providerIntentId,
          action: entry.recoveryAction,
          orderId: entry.orderId,
        });
        outcome = "succeeded";
        detail = { recovered: recovered.recovered ?? null };
      } catch (err) {
        if (err.code === "needs_manual_review") {
          outcome = "needs_manual_review";
          detail = { reason: "needs_manual_review", message: err.message };
        } else {
          outcome = "failed";
          detail = { error: err.code ?? "recovery_failed", message: err.message };
        }
      }
    }
    const resolved = await resolveDunningAttempt(client, orgId, attempt.id, outcome, detail);
    const notice = await notifyCustomer(client, orgId, resolved, { orderNumber: entry.orderNumber, outcome });
    if (!notice.queued) {
      await client.query(
        "UPDATE cx_dunning_attempts SET detail = COALESCE(detail, '{}'::jsonb) || $2::jsonb WHERE id = $1",
        [attempt.id, JSON.stringify({ notification: notice.reason })],
      );
    }
    if (outcome === "succeeded") summary.succeeded += 1;
    else if (outcome === "failed") summary.failed += 1;
    else summary.needsManualReview += 1;
    summary.attempts.push({ orderId: entry.orderId, attemptNo: attempt.attemptNo, action: attempt.action, status: outcome, outcome });
  }
  return summary;
}
