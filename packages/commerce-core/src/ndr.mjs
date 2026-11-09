// @botsteam-commerce/commerce-core — NDR (Non-Delivery Report)
// engine (Wave 0074, Blueprint §61).
//
// One OPEN case per fulfilment (open = status NOT IN ('rma',
// 'returned_to_origin')). SLA is 48h from opening; the owner
// gets at most max_attempts (default 3) customer contacts, then
// the case stays open for the owner — the engine never closes
// it on its own. Escalation writes an ai_alerts row (the owner
// alert surface) and stamps escalated_at; it queues NO
// notification without a real recipient address.
//
// Free-text intent guessing is forbidden: a customer reply is
// RECORDED, never auto-interpreted — the owner moves the case
// with an explicit resolve action. refused -> rma is its own
// step: resolving to 'rma' requires current status 'refused'.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, errors are Error objects with a `.code`
// property.

import { z } from "zod";
import { walkMachine } from "./ai-manager.mjs";
import { notifyCustomerForEvent, resolveCustomerContact } from "./shipments.mjs";

function ndrError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const NDR_REASONS = [
  { reason: "customer_unavailable", label: "Customer unavailable" },
  { reason: "address_issue", label: "Address issue" },
  { reason: "refused", label: "Refused delivery" },
  { reason: "cod_payment_issue", label: "COD payment issue" },
  { reason: "damaged", label: "Damaged" },
  { reason: "other", label: "Other" },
];

export const NDR_STATUSES = [
  "ndr_raised",
  "customer_contacted",
  "rescheduled",
  "address_corrected",
  "refused",
  "rma",
  "returned_to_origin",
];

export const NDR_RESOLVE_ACTIONS = ["rescheduled", "address_corrected", "refused", "rma", "returned_to_origin"];
export const NDR_TERMINAL_STATUSES = ["rma", "returned_to_origin"];
const NDR_SLA_HOURS = 48;

function normalizeCase(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    fulfillmentId: row.fulfillment_id,
    orderId: row.order_id,
    storeId: row.store_id,
    customerId: row.customer_id ?? null,
    reason: row.reason,
    status: row.status,
    attemptCount: Number(row.attempt_count),
    maxAttempts: Number(row.max_attempts),
    lastCarrierReason: row.last_carrier_reason ?? null,
    customerPhone: row.customer_phone ?? null,
    customerEmail: row.customer_email ?? null,
    resolution: row.resolution ?? null,
    slaDueAt: row.sla_due_at ?? null,
    escalatedAt: row.escalated_at ?? null,
    resolvedAt: row.resolved_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeAttempt(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    caseId: row.case_id,
    attemptNo: Number(row.attempt_no),
    direction: row.direction,
    channel: row.channel,
    template: row.template ?? null,
    status: row.status,
    carrierReason: row.carrier_reason ?? null,
    note: row.note ?? null,
    createdAt: row.created_at,
  };
}

async function writeAudit(client, orgId, caseId, action, details = {}) {
  await client.query(
    `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details)
     VALUES ($1, 'system', 'ndr-engine', 'shipment_ndr_cases', $2, $3, $4::jsonb)`,
    [orgId, caseId, action, JSON.stringify(details)],
  );
}

async function getCaseRow(client, orgId, caseId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM shipment_ndr_cases WHERE id = $1 AND org_id = $2",
    [caseId, orgId],
  );
  return row ?? null;
}

/**
 * Seed the 6 canonical NDR reasons for the org on first use
 * (idempotent: a second call inserts nothing) and return the
 * ACTIVE reasons.
 */
export async function getOrSeedNdrReasons(client, orgId) {
  for (const reason of NDR_REASONS) {
    await client.query(
      `INSERT INTO ndr_reasons (org_id, reason, label, active)
       VALUES ($1, $2, $3, true)
       ON CONFLICT (org_id, reason) DO NOTHING`,
      [orgId, reason.reason, reason.label],
    );
  }
  const { rows } = await client.query(
    "SELECT * FROM ndr_reasons WHERE org_id = $1 AND active = true ORDER BY reason",
    [orgId],
  );
  return rows.map((r) => ({ id: r.id, orgId: r.org_id, reason: r.reason, label: r.label, active: r.active }));
}

/**
 * Open (or update) the NDR case for a fulfilment. One OPEN case
 * per fulfilment: an existing open case is returned with
 * { deduped: true } instead of a second case (its
 * last_carrier_reason is updated). A new case gets sla_due_at =
 * now + 48h and max_attempts = 3. Writes an audit row.
 */
export async function openNdrCase(client, orgId, input) {
  const { fulfillmentId, reason, carrierReason } = z.object({
    fulfillmentId: z.string().uuid(),
    reason: z.string().trim().min(1).max(100),
    carrierReason: z.string().trim().max(1000).nullable().optional(),
  }).parse(input ?? {});
  await getOrSeedNdrReasons(client, orgId);
  if (!NDR_REASONS.some((r) => r.reason === reason)) {
    throw ndrError("ndr_reason_unknown", `unknown NDR reason: ${reason}`);
  }
  const { rows: [fulfillment] } = await client.query(
    `SELECT f.*, o.store_id, o.customer_id FROM fulfillments f
       JOIN merchant_orders o ON o.id = f.order_id
       JOIN stores s ON s.id = o.store_id
      WHERE f.id = $1 AND s.org_id = $2`,
    [fulfillmentId, orgId],
  );
  if (!fulfillment) throw ndrError("shipment_fulfillment_not_found", "no such fulfilment in this org");
  const { rows: [existing] } = await client.query(
    `SELECT * FROM shipment_ndr_cases
      WHERE org_id = $1 AND fulfillment_id = $2 AND status NOT IN ('rma', 'returned_to_origin')
      ORDER BY created_at DESC LIMIT 1`,
    [orgId, fulfillmentId],
  );
  if (existing) {
    const { rows: [updated] } = await client.query(
      `UPDATE shipment_ndr_cases SET last_carrier_reason = COALESCE($1, last_carrier_reason), updated_at = now()
        WHERE id = $2 RETURNING *`,
      [carrierReason ?? null, existing.id],
    );
    return { case: normalizeCase(updated), deduped: true };
  }
  const contact = await resolveCustomerContact(client, orgId, fulfillment.order_id);
  const { rows: [row] } = await client.query(
    `INSERT INTO shipment_ndr_cases
       (org_id, fulfillment_id, order_id, store_id, customer_id, reason, status,
        attempt_count, max_attempts, last_carrier_reason, customer_phone, customer_email,
        sla_due_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'ndr_raised', 0, 3, $7, $8, $9,
        now() + ($10::float * interval '1 hour'))
     RETURNING *`,
    [
      orgId, fulfillmentId, fulfillment.order_id, fulfillment.store_id,
      fulfillment.customer_id ?? contact.customerId ?? null,
      reason, carrierReason ?? null, contact.phone, contact.email, NDR_SLA_HOURS,
    ],
  );
  await writeAudit(client, orgId, row.id, "ndr_case_opened", { fulfillmentId, reason, carrierReason: carrierReason ?? null });
  return { case: normalizeCase(row), deduped: false };
}

/**
 * Contact the customer about an open NDR case. Refuses with
 * ndr_max_attempts_reached when attempt_count >= max_attempts
 * (the case stays open for the owner). Else attempt_count += 1,
 * the ndr_customer_contact message goes out via the same notify
 * path (WhatsApp first, else email), an outbound ndr_attempts
 * row is written, and the case walks to customer_contacted
 * (from ndr_raised / rescheduled / address_corrected).
 * Returns { attempt, notified }.
 */
export async function contactNdrCustomer(client, orgId, input) {
  const { caseId } = z.object({ caseId: z.string().uuid() }).parse(input ?? {});
  const caseRow = await getCaseRow(client, orgId, caseId);
  if (!caseRow) throw ndrError("ndr_case_not_found", "no such NDR case in this org");
  if (Number(caseRow.attempt_count) >= Number(caseRow.max_attempts)) {
    throw ndrError("ndr_max_attempts_reached", `NDR case ${caseId} has reached ${caseRow.max_attempts} contact attempts — the case stays open for the owner`);
  }
  const attemptNo = Number(caseRow.attempt_count) + 1;
  await client.query(
    "UPDATE shipment_ndr_cases SET attempt_count = $1, updated_at = now() WHERE id = $2",
    [attemptNo, caseId],
  );
  const { rows: [fulfillment] } = await client.query(
    `SELECT f.* FROM fulfillments f
       JOIN merchant_orders o ON o.id = f.order_id
       JOIN stores s ON s.id = o.store_id
      WHERE f.id = $1 AND s.org_id = $2`,
    [caseRow.fulfillment_id, orgId],
  );
  const { rows: [order] } = await client.query(
    `SELECT o.* FROM merchant_orders o JOIN stores s ON s.id = o.store_id
      WHERE o.id = $1 AND s.org_id = $2`,
    [caseRow.order_id, orgId],
  );
  const notified = await notifyCustomerForEvent(client, orgId, {
    fulfillment,
    order,
    eventType: "exception",
    template: "ndr_customer_contact",
    idempotencyKey: `ndr:${caseId}:contact:${attemptNo}`,
  });
  const contact = await resolveCustomerContact(client, orgId, caseRow.order_id);
  const channel = notified.channel ?? (contact.phone ? "whatsapp" : "email");
  const { rows: [attempt] } = await client.query(
    `INSERT INTO ndr_attempts (org_id, case_id, attempt_no, direction, channel, template, status, note)
     VALUES ($1, $2, $3, 'outbound', $4, 'ndr_customer_contact', $5, $6) RETURNING *`,
    [orgId, caseId, attemptNo, channel, notified.notified ? "queued" : "skipped", notified.notified ? null : (notified.reason ?? "shipment_no_contact")],
  );
  if (["ndr_raised", "rescheduled", "address_corrected"].includes(caseRow.status)) {
    await walkMachine(client, "shipment_ndr_cases", "shipment_ndr_cases", caseId, "customer_contacted");
  }
  return { attempt: normalizeAttempt(attempt), notified };
}

/**
 * Record a customer reply on an NDR case. Appends an inbound
 * ndr_attempts row with the reply text and returns
 * { recorded: true, suggested: null }: the reply is NEVER
 * auto-interpreted — the owner moves the case with an explicit
 * resolve action.
 */
export async function recordNdrCustomerReply(client, orgId, input) {
  const { caseId, channel, text } = z.object({
    caseId: z.string().uuid(),
    channel: z.enum(["whatsapp", "email", "sms"]),
    text: z.string().trim().min(1).max(5000),
  }).parse(input ?? {});
  const caseRow = await getCaseRow(client, orgId, caseId);
  if (!caseRow) throw ndrError("ndr_case_not_found", "no such NDR case in this org");
  const { rows: [{ n }] } = await client.query(
    "SELECT COUNT(*)::int AS n FROM ndr_attempts WHERE case_id = $1",
    [caseId],
  );
  // Inbound rows carry status 'sent': the customer sent the
  // reply and it arrived. The status column has no 'received'
  // value; 'sent' records that the inbound message exists.
  const { rows: [attempt] } = await client.query(
    `INSERT INTO ndr_attempts (org_id, case_id, attempt_no, direction, channel, template, status, note)
     VALUES ($1, $2, $3, 'inbound', $4, NULL, 'sent', $5) RETURNING *`,
    [orgId, caseId, n + 1, channel, text],
  );
  return { recorded: true, suggested: null, attempt: normalizeAttempt(attempt) };
}

/**
 * Resolve an NDR case with an explicit owner action. The edge
 * is validated via walkMachine (so resolving to 'rma' requires
 * current status 'refused'). Sets resolved_at on terminal
 * statuses ('rma', 'returned_to_origin'); on
 * 'returned_to_origin' also records a returned_to_origin
 * tracking event and walks the fulfilment shipped -> cancelled
 * (pending / packed cancel directly; an already-terminal
 * fulfilment is left alone and reported).
 */
export async function resolveNdrCase(client, orgId, input) {
  const { caseId, action, note } = z.object({
    caseId: z.string().uuid(),
    action: z.enum(NDR_RESOLVE_ACTIONS),
    note: z.string().trim().max(2000).nullable().optional(),
  }).parse(input ?? {});
  const caseRow = await getCaseRow(client, orgId, caseId);
  if (!caseRow) throw ndrError("ndr_case_not_found", "no such NDR case in this org");
  await walkMachine(client, "shipment_ndr_cases", "shipment_ndr_cases", caseId, action);
  const isTerminal = NDR_TERMINAL_STATUSES.includes(action);
  const { rows: [updated] } = await client.query(
    `UPDATE shipment_ndr_cases
        SET resolution = $1, resolved_at = ${isTerminal ? "now()" : "resolved_at"}, updated_at = now()
      WHERE id = $2 RETURNING *`,
    [note ?? null, caseId],
  );
  await writeAudit(client, orgId, caseId, `ndr_case_${action}`, { note: note ?? null });
  let fulfillment = null;
  let fulfillmentMoved = false;
  if (action === "returned_to_origin") {
    const { rows: [fulfillmentRow] } = await client.query(
      `SELECT f.* FROM fulfillments f
         JOIN merchant_orders o ON o.id = f.order_id
         JOIN stores s ON s.id = o.store_id
        WHERE f.id = $1 AND s.org_id = $2`,
      [caseRow.fulfillment_id, orgId],
    );
    fulfillment = fulfillmentRow ?? null;
    if (fulfillmentRow) {
      await client.query(
        `INSERT INTO tracking_events (fulfillment_id, event_type, location, occurred_at, carrier_event_id, source)
         VALUES ($1, 'returned_to_origin', NULL, now(), $2, 'manual')
         ON CONFLICT (fulfillment_id, carrier_event_id) WHERE carrier_event_id IS NOT NULL DO NOTHING`,
        [fulfillmentRow.id, `ndr:${caseId}:returned_to_origin`],
      );
      if (["pending", "packed", "shipped"].includes(fulfillmentRow.status)) {
        await walkMachine(client, "fulfillments", "fulfillments", fulfillmentRow.id, "cancelled");
        fulfillmentMoved = true;
      }
      const { rows: [refreshed] } = await client.query("SELECT * FROM fulfillments WHERE id = $1", [fulfillmentRow.id]);
      fulfillment = refreshed ?? fulfillmentRow;
    }
  }
  return { case: normalizeCase(updated), fulfillment, fulfillmentMoved };
}

/**
 * Escalate open cases past their SLA that have never been
 * escalated: write one ai_alerts row per case (that IS the
 * owner alert surface) and stamp escalated_at. No notification
 * is queued — there is no real recipient address to send to.
 * Returns { escalated: [caseIds] }.
 */
export async function runNdrEscalationScan(client, orgId, input = {}) {
  z.object({}).parse(input ?? {});
  const { rows: cases } = await client.query(
    `SELECT * FROM shipment_ndr_cases
      WHERE org_id = $1 AND status NOT IN ('rma', 'returned_to_origin')
        AND sla_due_at < now() AND escalated_at IS NULL
      ORDER BY sla_due_at ASC`,
    [orgId],
  );
  const escalated = [];
  for (const caseRow of cases) {
    await client.query("SAVEPOINT ndr_escalation_item");
    try {
      const message = `NDR case ${caseRow.id} for order ${caseRow.order_id} (reason ${caseRow.reason}) is past its 48h SLA with ${caseRow.attempt_count} contact attempt(s) and no resolution.`;
      await client.query(
        `INSERT INTO ai_alerts (org_id, trigger, severity, message)
         VALUES ($1, 'ndr_escalation', 'high', $2)`,
        [orgId, message],
      );
      await client.query(
        "UPDATE shipment_ndr_cases SET escalated_at = now(), updated_at = now() WHERE id = $1",
        [caseRow.id],
      );
      await client.query("RELEASE SAVEPOINT ndr_escalation_item");
      escalated.push(caseRow.id);
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT ndr_escalation_item");
      await client.query("RELEASE SAVEPOINT ndr_escalation_item");
      throw err;
    }
  }
  return { escalated };
}

/** One NDR case with its attempts, or null. */
export async function getNdrCase(client, orgId, caseId) {
  const parsedId = z.string().uuid().parse(caseId);
  const caseRow = await getCaseRow(client, orgId, parsedId);
  if (!caseRow) return null;
  const { rows: attempts } = await client.query(
    "SELECT * FROM ndr_attempts WHERE case_id = $1 ORDER BY created_at ASC, attempt_no ASC",
    [parsedId],
  );
  return { ...normalizeCase(caseRow), attempts: attempts.map(normalizeAttempt) };
}

/** Owner queue: newest first, filterable by status and store. */
export async function listNdrCases(client, orgId, input = {}) {
  const { status, storeId, limit } = z.object({
    status: z.enum(NDR_STATUSES).nullable().optional(),
    storeId: z.string().uuid().nullable().optional(),
    limit: z.number().int().min(1).max(500).default(100),
  }).parse(input ?? {});
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (status) { params.push(status); conditions.push(`status = $${params.length}`); }
  if (storeId) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM shipment_ndr_cases WHERE ${conditions.join(" AND ")}
     ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeCase);
}
