// @botsteam-commerce/commerce-core — Shipment Tracking engine
// (Wave 0074, Blueprint §61).
//
// Shipment IS the fulfilment row (no duplicate shipments table):
// fulfillments (0004) carries status / tracking_number / carrier
// / shipped_at / delivered_at, and tracking_events (0004) is the
// append-only carrier journey with a CLOSED event vocabulary.
// The coarse fulfilment status is DERIVED from events.
//
// - recordTrackingId sets the tracking number + carrier, walks
//   pending -> packed, and queues the FIRST customer message
//   (template tracking_id_shared).
// - recordTrackingEvent is idempotent on (fulfillment_id,
//   carrier_event_id), derives the fulfilment status, opens an
//   NDR case on exception + ndrReason, and queues the
//   per-transition customer message. It NEVER invents an event,
//   a delivery, or a customer contact.
// - notifyCustomerForEvent: WhatsApp first (opted-in phone
//   only), else email via queueNotification (provider test), else
//   { notified: false, reason: 'shipment_no_contact' } — never
//   throws, never invents a contact. A message QUEUED is never
//   claimed as delivered.
// - The 'test' carrier is a deterministic scripted poll:
//   label_created -> picked_up -> in_transit -> out_for_delivery
//   -> delivered, one step per call. Real poll carriers without
//   a configured row are SKIPPED, never failed.
// - Webhook intake is fail-closed at the engine level: source
//   'webhook' requires a configured carrier row, else
//   shipment_carrier_not_configured. (HMAC intake itself is
//   Builder 2's API surface.)
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, errors are Error objects with a `.code`
// property.

import { createHash } from "node:crypto";
import { z } from "zod";
import { walkMachine } from "./ai-manager.mjs";
import { queueNotification } from "./notifications.mjs";
import { sendWhatsApp, WHATSAPP_TEMPLATES } from "./whatsapp.mjs";

function shipmentError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const TRACKING_EVENT_TYPES = [
  "label_created",
  "picked_up",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "exception",
  "returned_to_origin",
  "lost",
];

export const TRACKING_SOURCES = ["manual", "webhook", "poll", "test"];

/**
 * Event -> customer template. returned_to_origin and lost have
 * no dedicated template in the registry, so both map to
 * tracking_exception: the customer is told something went wrong
 * with the shipment, never left guessing.
 */
export const TRACKING_EVENT_TEMPLATES = {
  label_created: "tracking_id_shared",
  picked_up: "tracking_picked_up",
  in_transit: "tracking_in_transit",
  out_for_delivery: "tracking_out_for_delivery",
  delivered: "tracking_delivered",
  exception: "tracking_exception",
  returned_to_origin: "tracking_exception",
  lost: "tracking_exception",
};

const TERMINAL_FULFILMENT_STATUSES = ["delivered", "cancelled", "failed"];

const EVENT_TARGET_STATUS = {
  label_created: "shipped",
  picked_up: "shipped",
  in_transit: "shipped",
  out_for_delivery: "shipped",
  delivered: "delivered",
  exception: null,
  returned_to_origin: "cancelled",
  lost: "failed",
};

const TEST_CARRIER_SCRIPT = ["label_created", "picked_up", "in_transit", "out_for_delivery", "delivered"];

const SENSITIVE_KEY_RE = /(secret|password|passwd|token|api[_-]?key|auth|private[_-]?key|credential)/i;

function assertNoPlaintextSecret(value, path = "") {
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      assertNoPlaintextSecret(child, path ? `${path}.${key}` : key);
    }
    return;
  }
  if (typeof value !== "string") return;
  const leafKey = path.split(".").pop() ?? "";
  if (SENSITIVE_KEY_RE.test(leafKey) && !value.startsWith("vault://")) {
    throw shipmentError(
      "shipment_plaintext_secret_refused",
      `${path} must be a vault:// ref — a plaintext credential is never stored`,
    );
  }
  if (/^sk-[A-Za-z0-9]{8,}/.test(value) || /^Bearer\s+\S+/.test(value)) {
    throw shipmentError(
      "shipment_plaintext_secret_refused",
      `${path || "value"} looks like a plaintext credential — store a vault:// ref instead`,
    );
  }
}

function normalizeFulfillment(row) {
  if (!row) return row;
  return {
    id: row.id,
    orderId: row.order_id,
    supplierPurchaseId: row.supplier_purchase_id ?? null,
    status: row.status,
    trackingNumber: row.tracking_number ?? null,
    carrier: row.carrier ?? null,
    shippedAt: row.shipped_at ?? null,
    deliveredAt: row.delivered_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeCarrier(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    code: row.code,
    name: row.name,
    kind: row.kind,
    status: row.status,
    config: row.config ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeTrackingEvent(row) {
  if (!row) return row;
  return {
    id: row.id,
    fulfillmentId: row.fulfillment_id,
    eventType: row.event_type,
    location: row.location ?? null,
    occurredAt: row.occurred_at,
    carrierEventId: row.carrier_event_id ?? null,
    source: row.source ?? null,
    payloadHash: row.payload_hash ?? null,
    createdAt: row.created_at,
  };
}

async function getFulfillment(client, orgId, fulfillmentId) {
  const { rows: [row] } = await client.query(
    `SELECT f.* FROM fulfillments f
       JOIN merchant_orders o ON o.id = f.order_id
       JOIN stores s ON s.id = o.store_id
      WHERE f.id = $1 AND s.org_id = $2`,
    [fulfillmentId, orgId],
  );
  return row ?? null;
}

async function getOrder(client, orgId, orderId) {
  const { rows: [row] } = await client.query(
    `SELECT o.* FROM merchant_orders o
       JOIN stores s ON s.id = o.store_id
      WHERE o.id = $1 AND s.org_id = $2`,
    [orderId, orgId],
  );
  return row ?? null;
}

/**
 * Walk a fulfilment to `target` through the legal chain
 * (pending -> packed -> shipped -> delivered, with cancelled /
 * failed reachable from pending / packed / shipped). A fulfilment
 * already in a terminal state never moves again — the caller
 * records the event but moves no status. Returns { moved }.
 */
async function walkFulfillmentTo(client, fulfillmentId, current, target) {
  if (current === target) return { moved: false };
  if (TERMINAL_FULFILMENT_STATUSES.includes(current)) return { moved: false };
  const chain = [];
  if (target === "shipped") {
    if (current === "pending") chain.push("packed", "shipped");
    else if (current === "packed") chain.push("shipped");
    else return { moved: false };
  } else if (target === "delivered") {
    if (current === "pending") chain.push("packed", "shipped", "delivered");
    else if (current === "packed") chain.push("shipped", "delivered");
    else if (current === "shipped") chain.push("delivered");
    else return { moved: false };
  } else if (target === "cancelled" || target === "failed") {
    if (["pending", "packed", "shipped"].includes(current)) chain.push(target);
    else return { moved: false };
  } else {
    return { moved: false };
  }
  for (const step of chain) {
    await walkMachine(client, "fulfillments", "fulfillments", fulfillmentId, step);
  }
  if (target === "shipped") {
    await client.query(
      "UPDATE fulfillments SET shipped_at = COALESCE(shipped_at, now()) WHERE id = $1",
      [fulfillmentId],
    );
  }
  if (target === "delivered") {
    await client.query(
      "UPDATE fulfillments SET delivered_at = COALESCE(delivered_at, now()) WHERE id = $1",
      [fulfillmentId],
    );
  }
  return { moved: true };
}

/**
 * The opted-in phone for a customer in a store, or null. The
 * wa_optins row is authoritative: customers.phone alone never
 * authorises a send. (whatsapp.mjs keeps its own lookup
 * private, so this reads the same predicate — status =
 * 'opted_in' on the wa_optins row — directly.)
 */
async function optedInPhoneForCustomer(client, orgId, storeId, customerId) {
  const { rows: [row] } = await client.query(
    `SELECT phone FROM wa_optins
      WHERE org_id = $1 AND store_id = $2 AND customer_id = $3 AND status = 'opted_in'
      ORDER BY created_at DESC LIMIT 1`,
    [orgId, storeId, customerId],
  );
  return row?.phone ?? null;
}

/**
 * Resolve the customer contact for an order: { customerId,
 * email, phone|null }. Phone is the opted-in WhatsApp phone
 * only — never guessed, never taken from an unverified source.
 */
export async function resolveCustomerContact(client, orgId, orderId) {
  const parsedOrderId = z.string().uuid().parse(orderId);
  const order = await getOrder(client, orgId, parsedOrderId);
  if (!order) throw shipmentError("shipment_order_not_found", "no such order in this org");
  if (!order.customer_id) return { customerId: null, email: null, phone: null };
  const { rows: [customer] } = await client.query(
    "SELECT id, email FROM customers WHERE id = $1 AND org_id = $2",
    [order.customer_id, orgId],
  );
  if (!customer) return { customerId: order.customer_id, email: null, phone: null };
  const phone = await optedInPhoneForCustomer(client, orgId, order.store_id, customer.id);
  return { customerId: customer.id, email: customer.email ?? null, phone };
}

function trackingIdempotencyKey({ fulfillmentId, eventType, carrierEventId, occurredAt }) {
  const tail = carrierEventId ?? (occurredAt ? new Date(occurredAt).toISOString() : "no-time");
  const key = `track:${fulfillmentId}:${eventType}:${tail}`;
  if (key.length <= 200) return key;
  const digest = createHash("sha256").update(tail).digest("hex").slice(0, 16);
  return `track:${fulfillmentId}:${eventType}:${digest}`;
}

/**
 * Notify the customer about a tracking transition. WhatsApp
 * first (opted-in phone only) via sendWhatsApp, else email via
 * queueNotification (provider test), else { notified: false,
 * reason: 'shipment_no_contact' }. Never throws for a missing
 * contact, never invents one. A queued message is never
 * claimed as delivered.
 *
 * `fulfillment` / `order` may be row objects (as read from the
 * DB) or, for fulfillment, an id — the order is fetched when
 * not supplied. `template` overrides the event -> template map
 * (the NDR contact uses ndr_customer_contact); `idempotencyKey`
 * overrides the track: key.
 */
export async function notifyCustomerForEvent(client, orgId, input) {
  const { fulfillment, order, eventType, carrierEventId, occurredAt, template, idempotencyKey } =
    z.object({
      fulfillment: z.union([z.string().uuid(), z.object({}).passthrough()]),
      order: z.object({}).passthrough().nullable().optional(),
      eventType: z.string().trim().min(1).max(100),
      carrierEventId: z.string().trim().min(1).max(200).nullable().optional(),
      occurredAt: z.union([z.string(), z.date()]).nullable().optional(),
      template: z.string().trim().min(1).max(200).nullable().optional(),
      idempotencyKey: z.string().trim().min(1).max(200).nullable().optional(),
    }).parse(input ?? {});
  const resolvedTemplate = template ?? TRACKING_EVENT_TEMPLATES[eventType];
  if (!resolvedTemplate) {
    throw shipmentError("shipment_event_unknown", `unknown tracking event type: ${eventType}`);
  }
  if (!WHATSAPP_TEMPLATES[resolvedTemplate] && resolvedTemplate !== "ndr_customer_contact") {
    throw shipmentError("shipment_template_unknown", `unknown notification template: ${resolvedTemplate}`);
  }
  const fulfillmentRow = typeof fulfillment === "string"
    ? await getFulfillment(client, orgId, fulfillment)
    : fulfillment;
  if (!fulfillmentRow) throw shipmentError("shipment_fulfillment_not_found", "no such fulfilment in this org");
  const fulfillmentId = fulfillmentRow.id;
  const orderRow = order ?? (await getOrder(client, orgId, fulfillmentRow.order_id));
  if (!orderRow) throw shipmentError("shipment_order_not_found", "no such order in this org");
  const key = idempotencyKey ?? trackingIdempotencyKey({
    fulfillmentId,
    eventType,
    carrierEventId: carrierEventId ?? null,
    occurredAt: occurredAt ?? null,
  });
  const params = {
    orderId: orderRow.id,
    orderNumber: orderRow.order_number ?? null,
    trackingId: fulfillmentRow.tracking_number ?? null,
    shipmentStatus: fulfillmentRow.status,
    eventType,
  };
  const contact = await resolveCustomerContact(client, orgId, orderRow.id);
  if (contact.phone) {
    try {
      const message = await sendWhatsApp(client, orgId, {
        storeId: orderRow.store_id,
        customerId: contact.customerId,
        phone: contact.phone,
        template: resolvedTemplate,
        params,
        idempotencyKey: key,
      });
      return {
        notified: true,
        channel: "whatsapp",
        template: resolvedTemplate,
        waMessageId: message.id,
        notificationId: message.notification_id ?? null,
        deduped: message.deduped === true,
      };
    } catch (err) {
      // WhatsApp refused (e.g. opt-in raced away): fall through
      // to email when one exists, else report no contact.
      if (!contact.email) {
        return { notified: false, channel: null, template: resolvedTemplate, reason: err.code ?? "shipment_notify_failed" };
      }
    }
  }
  if (contact.email) {
    try {
      const queued = await queueNotification(client, orgId, {
        channel: "email",
        template: resolvedTemplate,
        recipient: contact.email,
        payload: params,
        idempotencyKey: key,
        storeId: orderRow.store_id,
        provider: "test",
      });
      return { notified: true, channel: "email", template: resolvedTemplate, notificationId: queued.id };
    } catch (err) {
      return { notified: false, channel: null, template: resolvedTemplate, reason: err.code ?? "shipment_notify_failed" };
    }
  }
  return { notified: false, channel: null, template: resolvedTemplate, reason: "shipment_no_contact" };
}

/**
 * Register (or re-register) a carrier for the org. Config
 * secrets are vault:// refs only — a plaintext secret is
 * refused and never stored. A re-register keeps the current
 * status (it never silently re-opens a disabled carrier).
 */
export async function registerShipmentCarrier(client, orgId, input) {
  const { code, name, kind, config } = z.object({
    code: z.string().trim().min(1).max(100),
    name: z.string().trim().min(1).max(200),
    kind: z.enum(["webhook", "poll", "manual"]),
    config: z.record(z.string(), z.unknown()).default({}),
  }).parse(input ?? {});
  assertNoPlaintextSecret(config);
  const { rows: [row] } = await client.query(
    `INSERT INTO shipment_carriers (org_id, code, name, kind, config)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (org_id, code) DO UPDATE SET name = EXCLUDED.name, kind = EXCLUDED.kind, config = EXCLUDED.config, updated_at = now()
     RETURNING *`,
    [orgId, code, name, kind, JSON.stringify(config)],
  );
  return normalizeCarrier(row);
}

/** Walk a carrier through its machine (needs_credential -> configured -> disabled ...). */
export async function transitionShipmentCarrier(client, orgId, carrierId, to) {
  const parsedId = z.string().uuid().parse(carrierId);
  const { rows: [row] } = await client.query(
    "SELECT id FROM shipment_carriers WHERE id = $1 AND org_id = $2",
    [parsedId, orgId],
  );
  if (!row) throw shipmentError("shipment_carrier_not_found", "no such carrier in this org");
  const walked = await walkMachine(client, "shipment_carriers", "shipment_carriers", parsedId, to);
  const { rows: [updated] } = await client.query("SELECT * FROM shipment_carriers WHERE id = $1", [parsedId]);
  return { ...normalizeCarrier(updated), from: walked.from, to: walked.to };
}

/** The configured carrier row for a code, or null. */
export async function getShipmentCarrier(client, orgId, code) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM shipment_carriers WHERE org_id = $1 AND code = $2",
    [orgId, code],
  );
  return normalizeCarrier(row ?? null);
}

/**
 * Set the tracking number + carrier on a fulfilment, walk
 * pending -> packed if needed, stamp nothing yet, and queue the
 * FIRST customer message (template tracking_id_shared).
 * Carrier must be 'test' or a registered shipment_carriers row
 * for the org, else shipment_unknown_carrier.
 */
export async function recordTrackingId(client, orgId, input) {
  const { fulfillmentId, trackingNumber, carrier } = z.object({
    fulfillmentId: z.string().uuid(),
    trackingNumber: z.string().trim().min(1).max(200),
    carrier: z.string().trim().min(1).max(100),
  }).parse(input ?? {});
  const fulfillment = await getFulfillment(client, orgId, fulfillmentId);
  if (!fulfillment) throw shipmentError("shipment_fulfillment_not_found", "no such fulfilment in this org");
  if (carrier !== "test") {
    const { rows: [row] } = await client.query(
      "SELECT id FROM shipment_carriers WHERE org_id = $1 AND code = $2",
      [orgId, carrier],
    );
    if (!row) throw shipmentError("shipment_unknown_carrier", `unknown carrier for this org: ${carrier}`);
  }
  await client.query(
    "UPDATE fulfillments SET tracking_number = $1, carrier = $2, updated_at = now() WHERE id = $3",
    [trackingNumber, carrier, fulfillmentId],
  );
  if (fulfillment.status === "pending") {
    await walkMachine(client, "fulfillments", "fulfillments", fulfillmentId, "packed");
  }
  const updated = await getFulfillment(client, orgId, fulfillmentId);
  const notified = await notifyCustomerForEvent(client, orgId, {
    fulfillment: updated,
    eventType: "label_created",
    idempotencyKey: `track:${fulfillmentId}:tracking_id_shared:${createHash("sha256").update(trackingNumber).digest("hex").slice(0, 16)}`,
  });
  return { fulfillment: normalizeFulfillment(updated), ...notified };
}

/**
 * Record one carrier event. Idempotent on (fulfillment_id,
 * carrier_event_id) when carrierEventId is given: a repeat
 * returns { deduped: true } with no second row and no second
 * message. Derives the fulfilment status (terminal states move
 * no further and send no further message); on exception +
 * ndrReason opens or updates an NDR case; queues the
 * per-transition customer message. NEVER invents an event.
 */
export async function recordTrackingEvent(client, orgId, input) {
  const parsed = z.object({
    fulfillmentId: z.string().uuid(),
    eventType: z.string().trim().min(1).max(100),
    location: z.string().trim().max(500).nullable().optional(),
    occurredAt: z.union([z.string(), z.date()]).nullable().optional(),
    carrierEventId: z.string().trim().min(1).max(200).nullable().optional(),
    source: z.string().trim().min(1).max(20).default("manual"),
    payloadHash: z.string().trim().max(200).nullable().optional(),
    ndrReason: z.string().trim().min(1).max(100).nullable().optional(),
  }).parse(input ?? {});
  const { fulfillmentId, eventType, location, carrierEventId, source, payloadHash, ndrReason } = parsed;
  if (!TRACKING_EVENT_TYPES.includes(eventType)) {
    throw shipmentError("shipment_event_unknown", `unknown tracking event type: ${eventType}`);
  }
  if (!TRACKING_SOURCES.includes(source)) {
    throw shipmentError("shipment_source_unknown", `unknown tracking source: ${source}`);
  }
  const occurredAt = parsed.occurredAt ? new Date(parsed.occurredAt) : new Date();
  if (Number.isNaN(occurredAt.getTime())) {
    throw shipmentError("shipment_occurred_at_invalid", "occurredAt must be a valid date");
  }
  const fulfillment = await getFulfillment(client, orgId, fulfillmentId);
  if (!fulfillment) throw shipmentError("shipment_fulfillment_not_found", "no such fulfilment in this org");
  // Webhook intake is fail-closed: a webhook event needs a
  // configured carrier row for the fulfilment's carrier.
  if (source === "webhook") {
    const { rows: [carrierRow] } = await client.query(
      "SELECT status FROM shipment_carriers WHERE org_id = $1 AND code = $2",
      [orgId, fulfillment.carrier],
    );
    if (!carrierRow || carrierRow.status !== "configured") {
      throw shipmentError(
        "shipment_carrier_not_configured",
        `webhook events need a configured carrier row for ${fulfillment.carrier ?? "no carrier"}`,
      );
    }
  }
  // NDR reason validation happens BEFORE any row is written, so
  // a bad reason never burns an event row.
  if (eventType === "exception" && ndrReason) {
    const { NDR_REASONS } = await import("./ndr.mjs");
    if (!NDR_REASONS.some((r) => r.reason === ndrReason)) {
      throw shipmentError("ndr_reason_unknown", `unknown NDR reason: ${ndrReason}`);
    }
  }
  if (carrierEventId) {
    const { rows: [existing] } = await client.query(
      "SELECT * FROM tracking_events WHERE fulfillment_id = $1 AND carrier_event_id = $2",
      [fulfillmentId, carrierEventId],
    );
    if (existing) {
      return {
        deduped: true,
        event: normalizeTrackingEvent(existing),
        fulfillment: normalizeFulfillment(fulfillment),
        notified: false,
        reason: "tracking_event_duplicate",
      };
    }
  }
  const { rows: [event] } = await client.query(
    `INSERT INTO tracking_events (fulfillment_id, event_type, location, occurred_at, carrier_event_id, source, payload_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [fulfillmentId, eventType, location ?? null, occurredAt, carrierEventId ?? null, source, payloadHash ?? null],
  );
  // Terminal fulfilments: the event is RECORDED but moves no
  // status, opens no NDR case, and sends no further message.
  if (TERMINAL_FULFILMENT_STATUSES.includes(fulfillment.status)) {
    return {
      deduped: false,
      event: normalizeTrackingEvent(event),
      fulfillment: normalizeFulfillment(fulfillment),
      notified: false,
      reason: "shipment_terminal_no_message",
    };
  }
  const target = EVENT_TARGET_STATUS[eventType];
  if (target) {
    await walkFulfillmentTo(client, fulfillmentId, fulfillment.status, target);
  }
  let ndrCase = null;
  if (eventType === "exception" && ndrReason) {
    const { openNdrCase } = await import("./ndr.mjs");
    const opened = await openNdrCase(client, orgId, {
      fulfillmentId,
      reason: ndrReason,
      carrierReason: null,
    });
    ndrCase = opened.case;
  }
  const moved = await getFulfillment(client, orgId, fulfillmentId);
  const notified = await notifyCustomerForEvent(client, orgId, {
    fulfillment: moved,
    eventType,
    carrierEventId: carrierEventId ?? null,
    occurredAt,
  });
  return {
    deduped: false,
    event: normalizeTrackingEvent(event),
    fulfillment: normalizeFulfillment(moved),
    ndrCase,
    ...notified,
  };
}

/**
 * Advance one scripted test-carrier step: label_created ->
 * picked_up -> in_transit -> out_for_delivery -> delivered.
 * Deterministic, labelled test, only for carrier='test'
 * fulfillments. Returns { advanced: true, ... } on a step, or
 * { advanced: false, reason } when the script is complete or
 * the latest event is not part of the script.
 */
export async function pollTestCarrier(client, orgId, input) {
  const { fulfillmentId } = z.object({ fulfillmentId: z.string().uuid() }).parse(input ?? {});
  const fulfillment = await getFulfillment(client, orgId, fulfillmentId);
  if (!fulfillment) throw shipmentError("shipment_fulfillment_not_found", "no such fulfilment in this org");
  if (fulfillment.carrier !== "test") {
    throw shipmentError("shipment_not_test_carrier", "pollTestCarrier only advances carrier='test' fulfillments");
  }
  const { rows: [latest] } = await client.query(
    `SELECT event_type FROM tracking_events WHERE fulfillment_id = $1 ORDER BY occurred_at DESC, created_at DESC LIMIT 1`,
    [fulfillmentId],
  );
  let next;
  if (!latest) {
    // No event yet: the script starts at label_created — unless
    // the tracking number is already set (recordTrackingId
    // shared it), in which case the label step is already done
    // and the next step is picked_up. Without this, the poll
    // would queue tracking_id_shared a second time for the same
    // shipment.
    next = fulfillment.tracking_number ? TEST_CARRIER_SCRIPT[1] : TEST_CARRIER_SCRIPT[0];
  } else {
    const idx = TEST_CARRIER_SCRIPT.indexOf(latest.event_type);
    if (idx === -1) {
      return { advanced: false, reason: "tracking_poll_not_test_sequence", fulfillment: normalizeFulfillment(fulfillment) };
    }
    if (idx === TEST_CARRIER_SCRIPT.length - 1) {
      return { advanced: false, reason: "tracking_poll_complete", fulfillment: normalizeFulfillment(fulfillment) };
    }
    next = TEST_CARRIER_SCRIPT[idx + 1];
  }
  const result = await recordTrackingEvent(client, orgId, {
    fulfillmentId,
    eventType: next,
    occurredAt: new Date(),
    carrierEventId: `test:${fulfillmentId}:${next}`,
    source: "poll",
  });
  if (result.deduped) {
    return { advanced: false, reason: "tracking_event_duplicate", fulfillment: normalizeFulfillment(fulfillment) };
  }
  return { advanced: true, ...result };
}

/**
 * Poll shipments with no tracking event in the last
 * `thresholdHours`: carrier='test' fulfillments advance one
 * scripted step; real poll carriers without a configured row
 * are skipped with carrier_poll_not_configured (never a job
 * failure). Terminal fulfillments are never polled.
 * Returns { polled, advanced, skipped: [{ fulfillmentId, reason }] }.
 */
export async function runTrackingPoll(client, orgId, input = {}) {
  const { limit, thresholdHours } = z.object({
    limit: z.number().int().min(1).max(200).default(50),
    thresholdHours: z.number().positive().max(24 * 30).default(6),
  }).parse(input ?? {});
  const { rows: candidates } = await client.query(
    `SELECT f.* FROM fulfillments f
       JOIN merchant_orders o ON o.id = f.order_id
       JOIN stores s ON s.id = o.store_id
      WHERE s.org_id = $1 AND f.status NOT IN ('delivered', 'cancelled', 'failed')
        AND (f.carrier = 'test' OR EXISTS (
          SELECT 1 FROM shipment_carriers sc
           WHERE sc.org_id = $1 AND sc.code = f.carrier AND sc.kind = 'poll'
        ))
        AND NOT EXISTS (
          SELECT 1 FROM tracking_events te
           WHERE te.fulfillment_id = f.id
             AND te.created_at > now() - ($2::float * interval '1 hour')
        )
      ORDER BY f.created_at ASC LIMIT $3`,
    [orgId, thresholdHours, limit],
  );
  let advanced = 0;
  const skipped = [];
  for (const candidate of candidates) {
    await client.query("SAVEPOINT tracking_poll_item");
    try {
      if (candidate.carrier === "test") {
        const result = await pollTestCarrier(client, orgId, { fulfillmentId: candidate.id });
        if (result.advanced) advanced += 1;
        else skipped.push({ fulfillmentId: candidate.id, reason: result.reason });
      } else {
        const { rows: [carrierRow] } = await client.query(
          "SELECT status FROM shipment_carriers WHERE org_id = $1 AND code = $2",
          [orgId, candidate.carrier],
        );
        if (!carrierRow || carrierRow.status !== "configured") {
          skipped.push({ fulfillmentId: candidate.id, reason: "carrier_poll_not_configured" });
        } else {
          // No live carrier transport exists in this wave: a
          // configured poll carrier still cannot be fetched.
          skipped.push({ fulfillmentId: candidate.id, reason: "carrier_poll_no_transport" });
        }
      }
      await client.query("RELEASE SAVEPOINT tracking_poll_item");
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT tracking_poll_item");
      await client.query("RELEASE SAVEPOINT tracking_poll_item");
      skipped.push({ fulfillmentId: candidate.id, reason: err.code ?? "tracking_poll_error", message: err.message });
    }
  }
  return { polled: candidates.length, advanced, skipped };
}
