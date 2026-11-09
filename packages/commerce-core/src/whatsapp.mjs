// @botsteam-commerce/commerce-core — WhatsApp engine (Wave 0072,
// Blueprint §45/§50).
//
// Cart recovery, Comment-to-DM funnels and festival re-engagement
// campaigns over WhatsApp. No live Meta transport is built in
// this wave: the 'test' provider records only (cost NULL, reason
// test_provider_no_charge) and a connected 'whatsapp' provider
// stays queued via flushNotificationQueue (skippedNeedsCredential)
// until a transport lands. No function here claims a delivery it
// did not make, and no live Meta call is ever made.
//
// Gates, all fail-closed:
// - E.164 required (a missing '+' is refused with
//   whatsapp_bad_phone — no country code is ever guessed).
// - Opt-in first: a phone is usable ONLY with an opted_in
//   wa_optins row for (org, store, phone); customers.phone
//   alone never authorises a send (whatsapp_optin_missing).
// - Marketing needs an approved ai_approvals row (the EXISTING
//   ai-manager flow — requestApproval / decideApproval; there is
//   no second approval path): no row -> whatsapp_approval_required,
//   row not approved -> whatsapp_approval_not_approved.
// - Dedupe on (org_id, idempotency_key) via queueNotification +
//   wa_messages UNIQUE — the same key sends once, never twice.
//
// NOT BUILT: wishlist price-drop alerts — no price-history
// table exists anywhere and wishlist owner_hash is a sha256 of
// a session/cart token, not attributable to a phone
// (no_price_history, wishlist_not_attributable). Live IG
// listening is NOT BUILT either (no IG connection, no Meta app
// webhook) — funnel rules + manual/test events only.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT (the caller owns the transaction); per-item work
// runs under a SAVEPOINT so one bad row does not fail a batch.
// Errors are Error objects with a `.code` property. Money is
// always integer minor units; cost_minor stays NULL until a real
// provider reports a cost — never guessed, never zero.

import { createHash } from "node:crypto";
import { z } from "zod";
import { queueNotification, getNotificationProviderStatus } from "./notifications.mjs";
import { walkMachine } from "./ai-manager.mjs";

function whatsappError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const WHATSAPP_E164_RE = /^\+[1-9][0-9]{7,14}$/;
export const WHATSAPP_PROVIDERS = ["test", "whatsapp"];

/**
 * Template registry. `class` drives the approval gate
 * (marketing needs an approved approval row; utility does not).
 * price_drop is deliberately NOT in the registry — wishlist
 * price-drop alerts are NOT BUILT (no price history, wishlist
 * owner_hash not attributable to a phone).
 */
export const WHATSAPP_TEMPLATES = {
  order_confirm: { class: "utility", requiredParams: ["orderId"] },
  shipping_update: { class: "utility", requiredParams: ["orderId"] },
  cart_recovery: { class: "utility", requiredParams: ["cartId"] },
  festival_reengage: { class: "marketing", requiredParams: ["festivalName"] },
  // The Comment-to-DM template: a comment carries no orderId,
  // cartId or festival name, so none of the four send templates
  // above can be DM'd from a comment — the DM carries the
  // matched keyword, the comment ref, and the funnel link
  // instead. price_drop is deliberately NOT in the registry
  // (NOT BUILT: no price history, wishlist owner_hash not
  // attributable to a phone).
  funnel_dm: { class: "utility", requiredParams: ["keyword", "commentRef"] },
  // Wave 0074 (shipment tracking + NDR): one utility template per
  // tracking transition + one for the NDR customer contact. All
  // utility class (transactional) — no approval row needed. The
  // tracking engine (shipments.mjs) sends these with orderId plus
  // trackingId / shipmentStatus in params.
  tracking_id_shared: { class: "utility", requiredParams: ["orderId"] },
  tracking_picked_up: { class: "utility", requiredParams: ["orderId"] },
  tracking_in_transit: { class: "utility", requiredParams: ["orderId"] },
  tracking_out_for_delivery: { class: "utility", requiredParams: ["orderId"] },
  tracking_delivered: { class: "utility", requiredParams: ["orderId"] },
  tracking_exception: { class: "utility", requiredParams: ["orderId"] },
  ndr_customer_contact: { class: "utility", requiredParams: ["orderId"] },
};

const optInSchema = z.object({
  storeId: z.string().uuid(),
  customerId: z.string().uuid().nullable().optional(),
  phone: z.string(),
  source: z.string().trim().min(1).max(200).nullable().optional(),
});

const sendSchema = z.object({
  storeId: z.string().uuid(),
  customerId: z.string().uuid().nullable().optional(),
  phone: z.string(),
  template: z.string().trim().min(1).max(200),
  params: z.record(z.string(), z.unknown()).default({}),
  approvalId: z.string().uuid().nullable().optional(),
  idempotencyKey: z.string().trim().min(1).max(200).nullable().optional(),
});

const sweepSchema = z.object({
  storeId: z.string().uuid().nullable().optional(),
  thresholdHours: z.number().positive().max(24 * 30).default(24),
  baseUrl: z.string().trim().max(500).nullable().optional(),
});

const funnelMatchSchema = z.object({
  storeId: z.string().uuid(),
  commentRef: z.string().trim().min(1).max(320),
  commentText: z.string().max(5000).default(""),
});

const campaignSchema = z.object({
  storeId: z.string().uuid(),
  festivalName: z.string().trim().min(1).max(200),
  template: z.string().trim().min(1).max(200).default("festival_reengage"),
  params: z.record(z.string(), z.unknown()).default({}),
});

function isE164(phone) {
  return typeof phone === "string" && WHATSAPP_E164_RE.test(phone);
}

function requireE164(phone) {
  if (!isE164(phone)) {
    throw whatsappError(
      "whatsapp_bad_phone",
      "phone must be E.164 (a leading '+' plus 8-15 digits) — no country code is ever guessed",
    );
  }
  return phone;
}

async function getStore(client, orgId, storeId) {
  const { rows: [store] } = await client.query(
    "SELECT id, org_id FROM stores WHERE id = $1 AND org_id = $2",
    [storeId, orgId],
  );
  if (!store) throw whatsappError("whatsapp_store_not_found", "no such store for this org");
  return store;
}

async function getStores(client, orgId, storeId = null) {
  if (storeId) return [await getStore(client, orgId, storeId)];
  const { rows } = await client.query(
    "SELECT id, org_id FROM stores WHERE org_id = $1 ORDER BY created_at",
    [orgId],
  );
  return rows;
}

function defaultIdempotencyKey({ template, phone, params }) {
  const digest = createHash("sha256")
    .update(JSON.stringify({ template, phone, params }))
    .digest("hex")
    .slice(0, 16);
  return `wa:${template}:${digest}`;
}

/** The opted-in phone for a customer in a store, or null. Opt-in is authoritative. */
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
 * Is this phone opted in for this store? Fail-closed: a bad
 * phone, a missing row, or an opted_out row all read as false.
 */
export async function hasWhatsappOptIn(client, orgId, { storeId, phone, customerId = null }) {
  if (!isE164(phone)) return false;
  if (customerId) {
    return (await optedInPhoneForCustomer(client, orgId, storeId, customerId)) === phone;
  }
  const { rows: [row] } = await client.query(
    "SELECT id FROM wa_optins WHERE org_id = $1 AND store_id = $2 AND phone = $3 AND status = 'opted_in' LIMIT 1",
    [orgId, storeId, phone],
  );
  return Boolean(row);
}

// --- Opt-in machine ---

/**
 * Record an opt-in. Idempotent: an already opted_in row is
 * returned unchanged; an opted_out row walks back to opted_in.
 */
export async function recordOptIn(client, orgId, input) {
  const { storeId, customerId, phone, source } = optInSchema.parse(input ?? {});
  requireE164(phone);
  await getStore(client, orgId, storeId);
  const { rows: [existing] } = await client.query(
    "SELECT * FROM wa_optins WHERE org_id = $1 AND store_id = $2 AND phone = $3",
    [orgId, storeId, phone],
  );
  if (existing) {
    if (existing.status === "opted_in") return existing;
    await walkMachine(client, "wa_optins", "wa_optins", existing.id, "opted_in");
    const { rows: [updated] } = await client.query(
      "UPDATE wa_optins SET customer_id = COALESCE($1, customer_id), source = COALESCE($2, source), updated_at = now() WHERE id = $3 RETURNING *",
      [customerId ?? null, source ?? null, existing.id],
    );
    return updated;
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO wa_optins (org_id, store_id, customer_id, phone, status, source)
     VALUES ($1, $2, $3, $4, 'opted_in', $5) RETURNING *`,
    [orgId, storeId, customerId ?? null, phone, source ?? null],
  );
  return row;
}

/**
 * Record an opt-out. An opted_in row walks to opted_out; an
 * already opted_out row is returned unchanged; with no row at
 * all an opted_out row is created, so a later opt-in must walk
 * through the machine (opted_out -> opted_in) instead of
 * silently re-creating consent.
 */
export async function recordOptOut(client, orgId, input) {
  const { storeId, customerId, phone, source } = optInSchema.parse(input ?? {});
  requireE164(phone);
  await getStore(client, orgId, storeId);
  const { rows: [existing] } = await client.query(
    "SELECT * FROM wa_optins WHERE org_id = $1 AND store_id = $2 AND phone = $3",
    [orgId, storeId, phone],
  );
  if (existing) {
    if (existing.status === "opted_out") return existing;
    await walkMachine(client, "wa_optins", "wa_optins", existing.id, "opted_out");
    const { rows: [updated] } = await client.query(
      "SELECT * FROM wa_optins WHERE id = $1",
      [existing.id],
    );
    return updated;
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO wa_optins (org_id, store_id, customer_id, phone, status, source)
     VALUES ($1, $2, $3, $4, 'opted_out', $5) RETURNING *`,
    [orgId, storeId, customerId ?? null, phone, source ?? null],
  );
  return row;
}

// --- Send ---

/** Resolve the provider for a WhatsApp send: a connected 'whatsapp' provider row, else 'test'. */
async function resolveProvider(client, orgId) {
  const status = await getNotificationProviderStatus(client, orgId, { channel: "whatsapp" });
  if (status?.status === "connected" && WHATSAPP_PROVIDERS.includes(status.provider)) {
    return status.provider;
  }
  return "test";
}

/**
 * Queue one WhatsApp message. Gates, in order: E.164, known
 * template, required params, opt-in, marketing approval.
 * Dedupe on (org, idempotency_key): the same key returns the
 * existing wa_messages row, never a second send. The row is
 * status 'queued' with a named reason; cost_minor stays NULL.
 * On the 'test' provider nothing is sent and no cost exists
 * (reason test_provider_no_charge); on the 'whatsapp' provider
 * the notification row stays queued until a transport lands
 * (reason whatsapp_provider_no_transport).
 */
export async function sendWhatsApp(client, orgId, input) {
  const { storeId, customerId, phone, template, params, approvalId, idempotencyKey } =
    sendSchema.parse(input ?? {});
  requireE164(phone);
  const spec = WHATSAPP_TEMPLATES[template];
  if (!spec) throw whatsappError("whatsapp_unknown_template", `unknown WhatsApp template: ${template}`);
  for (const required of spec.requiredParams) {
    if (params[required] === undefined || params[required] === null || params[required] === "") {
      throw whatsappError("whatsapp_template_param_missing", `template ${template} needs param ${required}`);
    }
  }
  await getStore(client, orgId, storeId);
  if (!(await hasWhatsappOptIn(client, orgId, { storeId, phone }))) {
    throw whatsappError("whatsapp_optin_missing", `no opted-in wa_optins row for ${phone} in this store — send refused`);
  }
  if (spec.class === "marketing") {
    if (!approvalId) {
      throw whatsappError("whatsapp_approval_required", `marketing template ${template} needs an approved approval row`);
    }
    const { rows: [approval] } = await client.query(
      "SELECT id, status FROM ai_approvals WHERE id = $1 AND org_id = $2",
      [approvalId, orgId],
    );
    if (!approval) {
      throw whatsappError("whatsapp_approval_required", "no such approval row for this org");
    }
    if (approval.status !== "approved") {
      throw whatsappError("whatsapp_approval_not_approved", `marketing template ${template} needs an approved approval (status is ${approval.status})`);
    }
  }
  const key = idempotencyKey ?? defaultIdempotencyKey({ template, phone, params });
  const { rows: [existing] } = await client.query(
    "SELECT * FROM wa_messages WHERE org_id = $1 AND idempotency_key = $2",
    [orgId, key],
  );
  if (existing) return { ...existing, deduped: true };
  const provider = await resolveProvider(client, orgId);
  const reason = provider === "test" ? "test_provider_no_charge" : "whatsapp_provider_no_transport";
  const notification = await queueNotification(client, orgId, {
    channel: "whatsapp",
    template,
    recipient: phone,
    payload: { ...params, waClass: spec.class, waTemplate: template },
    idempotencyKey: key,
    storeId,
    provider,
  });
  const { rows: [inserted] } = await client.query(
    `INSERT INTO wa_messages (org_id, store_id, customer_id, phone, template, class, provider, status, reason, cost_minor, idempotency_key, notification_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8, NULL, $9, $10)
     ON CONFLICT (org_id, idempotency_key) DO NOTHING
     RETURNING *`,
    [orgId, storeId, customerId ?? null, phone, template, spec.class, provider, reason, key, notification.id],
  );
  if (inserted) return { ...inserted, deduped: false };
  const { rows: [raced] } = await client.query(
    "SELECT * FROM wa_messages WHERE org_id = $1 AND idempotency_key = $2",
    [orgId, key],
  );
  return { ...raced, deduped: true };
}

/** WhatsApp send attempts for the admin outbox page, newest first. `limit` caps the page, `offset` pages through it. */
export async function listWhatsAppMessages(client, orgId, input = {}) {
  const { storeId, status, limit, offset } = z.object({
    storeId: z.string().uuid().nullable().optional(),
    status: z.enum(["queued", "sent", "failed", "skipped"]).nullable().optional(),
    limit: z.number().int().min(1).max(200).default(50),
    offset: z.number().int().min(0).default(0),
  }).parse(input ?? {});
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (status) { params.push(status); conditions.push(`status = $${params.length}`); }
  params.push(limit);
  const limitParam = params.length;
  params.push(offset);
  const { rows } = await client.query(
    `SELECT id, org_id, store_id, customer_id, phone, template, class, provider,
            status, reason, cost_minor, idempotency_key, notification_id, created_at, updated_at
     FROM wa_messages WHERE ${conditions.join(" AND ")}
     ORDER BY created_at DESC LIMIT $${limitParam} OFFSET $${params.length}`,
    params,
  );
  return rows;
}

// --- Cart recovery sweep ---

/**
 * WhatsApp cart-recovery sweep: abandoned carts with no prior
 * WA recovery send. The phone comes ONLY from wa_optins by
 * customer_id — never from customers.phone without opt-in.
 * Per-cart SAVEPOINT: one bad cart never fails the sweep.
 *
 * Returns { sent, queued, skipped }: `sent` is always empty in
 * this wave (no transport exists, so nothing is ever actually
 * delivered); `queued` holds the messages handed to the
 * notification outbox; `skipped` names every cart not messaged
 * with its reason (whatsapp_optin_missing for a customer with
 * no opted-in phone, whatsapp_no_customer for a guest cart,
 * wa_cart_recovery_already_sent for a cart already messaged).
 */
export async function runWhatsappCartRecoverySweep(client, orgId, input = {}) {
  const { storeId, thresholdHours, baseUrl } = sweepSchema.parse(input ?? {});
  const stores = await getStores(client, orgId, storeId);
  const sent = [];
  const queued = [];
  const skipped = [];
  for (const store of stores) {
    const { rows: carts } = await client.query(
      `SELECT c.id, c.customer_id,
              COALESCE(MAX(ci.created_at), c.created_at) AS last_activity_at,
              COALESCE(SUM(ci.unit_price_minor * ci.quantity), 0)::int AS total_minor,
              COUNT(ci.id)::int AS item_count
         FROM carts c
         LEFT JOIN cart_items ci ON ci.cart_id = c.id
        WHERE c.store_id = $1 AND c.status = 'abandoned'
          AND NOT EXISTS (
            SELECT 1 FROM merchant_orders mo
            JOIN checkout_sessions cs ON cs.id = mo.checkout_id
            WHERE cs.cart_id = c.id AND mo.status <> 'cancelled'
          )
        GROUP BY c.id, c.customer_id
        HAVING COUNT(ci.id) > 0
          AND COALESCE(MAX(ci.created_at), c.created_at) < now() - ($2::float * interval '1 hour')
        ORDER BY last_activity_at`,
      [store.id, thresholdHours],
    );
    for (const cart of carts) {
      await client.query("SAVEPOINT whatsapp_cart_recovery");
      try {
        const key = `wa-cart-recovery:${cart.id}`;
        const { rows: [already] } = await client.query(
          "SELECT id FROM wa_messages WHERE org_id = $1 AND idempotency_key = $2 LIMIT 1",
          [orgId, key],
        );
        if (already) {
          skipped.push({ cartId: cart.id, storeId: store.id, customerId: cart.customer_id, reason: "wa_cart_recovery_already_sent" });
          await client.query("RELEASE SAVEPOINT whatsapp_cart_recovery");
          continue;
        }
        if (!cart.customer_id) {
          skipped.push({ cartId: cart.id, storeId: store.id, customerId: null, reason: "whatsapp_no_customer", detail: "guest cart — no customer to resolve an opted-in phone for" });
          await client.query("RELEASE SAVEPOINT whatsapp_cart_recovery");
          continue;
        }
        const phone = await optedInPhoneForCustomer(client, orgId, store.id, cart.customer_id);
        if (!phone) {
          skipped.push({ cartId: cart.id, storeId: store.id, customerId: cart.customer_id, reason: "whatsapp_optin_missing" });
          await client.query("RELEASE SAVEPOINT whatsapp_cart_recovery");
          continue;
        }
        const recoverUrl = `${baseUrl ? baseUrl.replace(/\/$/, "") : ""}/cart/recover?cart_id=${cart.id}`;
        const message = await sendWhatsApp(client, orgId, {
          storeId: store.id,
          customerId: cart.customer_id,
          phone,
          template: "cart_recovery",
          params: { cartId: cart.id, recoverUrl, itemCount: cart.item_count, totalMinor: cart.total_minor },
          idempotencyKey: key,
        });
        await client.query("RELEASE SAVEPOINT whatsapp_cart_recovery");
        queued.push({ cartId: cart.id, storeId: store.id, customerId: cart.customer_id, phone, messageId: message.id, notificationId: message.notification_id, provider: message.provider, reason: message.reason });
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT whatsapp_cart_recovery");
        await client.query("RELEASE SAVEPOINT whatsapp_cart_recovery");
        skipped.push({ cartId: cart.id, storeId: store.id, customerId: cart.customer_id, reason: err.code ?? "whatsapp_cart_recovery_error", message: err.message });
      }
    }
  }
  return { sent, queued, skipped };
}

// --- Comment-to-DM funnels ---

function commentWords(commentText) {
  return new Set((commentText.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []));
}

/**
 * Match one comment against the store's active funnels:
 * deterministic whole-word case-insensitive keyword match
 * ("STOREX" must NOT match "STORE"). On a match a
 * wa_funnel_events row is created; the DM goes out ONLY when an
 * opt-in exists for the commenter ref, else
 * dm_status='needs_optin'. A non-match creates no event row.
 *
 * The commenter ref identifies the commenter: a UUID is read as
 * a customer_id, an E.164 phone as a phone. Any other ref
 * cannot be resolved to an opted-in phone, so the DM waits with
 * needs_optin — the ref is never treated as a phone number.
 */
export async function matchFunnelComment(client, orgId, input) {
  const { storeId, commentRef, commentText } = funnelMatchSchema.parse(input ?? {});
  await getStore(client, orgId, storeId);
  const { rows: funnels } = await client.query(
    `SELECT * FROM wa_funnels WHERE org_id = $1 AND store_id = $2 AND active = true ORDER BY created_at ASC`,
    [orgId, storeId],
  );
  const words = commentWords(commentText);
  const funnel = funnels.find((f) => words.has(f.keyword.toLowerCase()));
  if (!funnel) {
    return { matched: false, funnelId: null, eventId: null, dmStatus: "not_matched", reason: "funnel_no_keyword_match" };
  }
  const snippet = commentText.slice(0, 200);
  let dmStatus = "needs_optin";
  let reason = "whatsapp_optin_missing";
  let messageId = null;
  let notificationId = null;
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(commentRef);
  let phone = null;
  if (isUuid) {
    phone = await optedInPhoneForCustomer(client, orgId, storeId, commentRef);
  } else if (isE164(commentRef)) {
    phone = (await hasWhatsappOptIn(client, orgId, { storeId, phone: commentRef })) ? commentRef : null;
  }
  if (phone) {
    try {
      // The matched DM always goes out as 'funnel_dm' unless the
      // funnel names a registry template of its own — a comment
      // carries no orderId / cartId / festivalName, so a raw
      // dm_template value that is not a registry template can
      // never resolve its required params (the matched-DM bug:
      // it failed with whatsapp_template_param_missing). Params
      // are exactly { keyword, commentRef, link }: a funnel
      // pointed at an order/festival template still fails with
      // the named reason instead of an invented param value.
      const template = WHATSAPP_TEMPLATES[funnel.dm_template] ? funnel.dm_template : "funnel_dm";
      const message = await sendWhatsApp(client, orgId, {
        storeId,
        customerId: isUuid ? commentRef : null,
        phone,
        template,
        params: { keyword: funnel.keyword, commentRef, link: funnel.link ?? null },
        idempotencyKey: `wa-funnel:${funnel.id}:${createHash("sha256").update(commentRef).digest("hex").slice(0, 16)}`,
      });
      dmStatus = "queued";
      reason = message.reason;
      messageId = message.id;
      notificationId = message.notification_id;
    } catch (err) {
      dmStatus = "failed";
      reason = err.code ?? "whatsapp_funnel_dm_error";
    }
  }
  const { rows: [event] } = await client.query(
    `INSERT INTO wa_funnel_events (org_id, funnel_id, comment_ref, comment_text_snippet, matched, dm_status, reason)
     VALUES ($1, $2, $3, $4, true, $5, $6) RETURNING *`,
    [orgId, funnel.id, commentRef, snippet, dmStatus, reason],
  );
  return { matched: true, funnelId: funnel.id, eventId: event.id, dmStatus, reason, messageId, notificationId };
}

/** Create (or re-activate) a funnel rule. Keywords are stored lowercase. A dm_template that names no registry template is stored as 'funnel_dm' — the DM default — instead of an unresolvable name. */
export async function createFunnel(client, orgId, input) {
  const { storeId, keyword, dmTemplate, link } = z.object({
    storeId: z.string().uuid(),
    keyword: z.string().trim().min(1).max(100),
    dmTemplate: z.string().trim().min(1).max(200),
    link: z.string().trim().max(2000).nullable().optional(),
  }).parse(input ?? {});
  await getStore(client, orgId, storeId);
  const lower = keyword.toLowerCase();
  const resolvedTemplate = WHATSAPP_TEMPLATES[dmTemplate] ? dmTemplate : "funnel_dm";
  const { rows: [row] } = await client.query(
    `INSERT INTO wa_funnels (org_id, store_id, keyword, dm_template, link, active)
     VALUES ($1, $2, $3, $4, $5, true)
     ON CONFLICT (org_id, store_id, keyword) DO UPDATE SET dm_template = EXCLUDED.dm_template, link = EXCLUDED.link, active = true, updated_at = now()
     RETURNING *`,
    [orgId, storeId, lower, resolvedTemplate, link ?? null],
  );
  return row;
}

/** Enable or disable one funnel rule. */
export async function setFunnelActive(client, orgId, funnelId, active) {
  const parsedActive = z.boolean().parse(active);
  const { rows: [row] } = await client.query(
    "UPDATE wa_funnels SET active = $1, updated_at = now() WHERE id = $2 AND org_id = $3 RETURNING *",
    [parsedActive, funnelId, orgId],
  );
  if (!row) throw whatsappError("whatsapp_funnel_not_found", "no such funnel for this org");
  return row;
}

/**
 * Admin test helper: opt the phone in (source 'funnel_test')
 * and simulate a comment from that phone, so the full
 * match -> DM path is exercised without a live IG connection.
 */
export async function recordTestFunnelEvent(client, orgId, input) {
  const { storeId, funnelId, commentText, phone } = z.object({
    storeId: z.string().uuid(),
    funnelId: z.string().uuid().nullable().optional(),
    commentText: z.string().max(5000).default(""),
    phone: z.string(),
  }).parse(input ?? {});
  requireE164(phone);
  await recordOptIn(client, orgId, { storeId, phone, source: "funnel_test" });
  const result = await matchFunnelComment(client, orgId, { storeId, commentRef: phone, commentText });
  if (funnelId && result.funnelId !== funnelId) {
    throw whatsappError("whatsapp_funnel_test_no_match", "the test comment did not match the named funnel");
  }
  return result;
}

// --- Festival campaigns ---

/**
 * Draft a festival re-engagement campaign. The template must be
 * a marketing template (festival_reengage); params must carry
 * festivalName. Approval happens separately through the
 * ai-manager flow, then approveFestivalCampaign walks the
 * campaign draft -> approved.
 */
export async function createFestivalCampaign(client, orgId, input) {
  const { storeId, festivalName, template, params } = campaignSchema.parse(input ?? {});
  await getStore(client, orgId, storeId);
  const spec = WHATSAPP_TEMPLATES[template];
  if (!spec) throw whatsappError("whatsapp_unknown_template", `unknown WhatsApp template: ${template}`);
  if (spec.class !== "marketing") {
    throw whatsappError("whatsapp_campaign_template_not_marketing", `a festival campaign needs a marketing template (got ${template})`);
  }
  const merged = { ...params, festivalName };
  for (const required of spec.requiredParams) {
    if (merged[required] === undefined || merged[required] === null || merged[required] === "") {
      throw whatsappError("whatsapp_template_param_missing", `template ${template} needs param ${required}`);
    }
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO wa_campaigns (org_id, store_id, kind, festival_name, template, params, status)
     VALUES ($1, $2, 'festival_reengage', $3, $4, $5::jsonb, 'draft') RETURNING *`,
    [orgId, storeId, festivalName, template, JSON.stringify(merged)],
  );
  return row;
}

/**
 * Approve a drafted campaign once its linked ai_approvals row
 * is approved. Sets approval_id and walks draft -> approved.
 */
export async function approveFestivalCampaign(client, orgId, campaignId, approvalId) {
  const parsedApprovalId = z.string().uuid().parse(approvalId);
  const { rows: [campaign] } = await client.query(
    "SELECT * FROM wa_campaigns WHERE id = $1 AND org_id = $2",
    [campaignId, orgId],
  );
  if (!campaign) throw whatsappError("whatsapp_campaign_not_found", "no such campaign for this org");
  if (campaign.status !== "draft") {
    throw whatsappError("whatsapp_campaign_not_draft", `only a draft campaign can be approved (status is ${campaign.status})`);
  }
  const { rows: [approval] } = await client.query(
    "SELECT id, status FROM ai_approvals WHERE id = $1 AND org_id = $2",
    [parsedApprovalId, orgId],
  );
  if (!approval) throw whatsappError("whatsapp_approval_required", "no such approval row for this org");
  if (approval.status !== "approved") {
    throw whatsappError("whatsapp_approval_not_approved", `the linked approval is not approved (status is ${approval.status})`);
  }
  await client.query("UPDATE wa_campaigns SET approval_id = $1 WHERE id = $2", [parsedApprovalId, campaignId]);
  await walkMachine(client, "wa_campaigns", "wa_campaigns", campaignId, "approved");
  const { rows: [updated] } = await client.query("SELECT * FROM wa_campaigns WHERE id = $1", [campaignId]);
  return updated;
}

/**
 * Run an approved festival campaign: one marketing send per
 * opted-in phone of the store, per-recipient SAVEPOINT, dedupe
 * per (campaign, phone) via the idempotency key. Walks the
 * campaign approved -> sent once the loop completes.
 */
export async function runFestivalCampaign(client, orgId, campaignId) {
  const { rows: [campaign] } = await client.query(
    "SELECT * FROM wa_campaigns WHERE id = $1 AND org_id = $2",
    [campaignId, orgId],
  );
  if (!campaign) throw whatsappError("whatsapp_campaign_not_found", "no such campaign for this org");
  if (campaign.status !== "approved") {
    throw whatsappError("whatsapp_campaign_not_approved", `only an approved campaign can run (status is ${campaign.status})`);
  }
  const { rows: phones } = await client.query(
    `SELECT DISTINCT ON (phone) phone, customer_id FROM wa_optins
      WHERE org_id = $1 AND store_id = $2 AND status = 'opted_in' ORDER BY phone, created_at DESC`,
    [orgId, campaign.store_id],
  );
  const sent = [];
  const skipped = [];
  for (const { phone, customer_id } of phones) {
    await client.query("SAVEPOINT whatsapp_campaign_recipient");
    try {
      const key = `wa-campaign:${campaignId}:${createHash("sha256").update(phone).digest("hex").slice(0, 16)}`;
      const message = await sendWhatsApp(client, orgId, {
        storeId: campaign.store_id,
        customerId: customer_id ?? null,
        phone,
        template: campaign.template,
        params: { ...(campaign.params ?? {}), festivalName: campaign.festival_name },
        approvalId: campaign.approval_id,
        idempotencyKey: key,
      });
      await client.query("RELEASE SAVEPOINT whatsapp_campaign_recipient");
      sent.push({ phone, messageId: message.id, notificationId: message.notification_id, provider: message.provider, deduped: message.deduped === true });
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT whatsapp_campaign_recipient");
      await client.query("RELEASE SAVEPOINT whatsapp_campaign_recipient");
      skipped.push({ phone, reason: err.code ?? "whatsapp_campaign_error", message: err.message });
    }
  }
  await walkMachine(client, "wa_campaigns", "wa_campaigns", campaignId, "sent");
  return { campaignId, totalRecipients: phones.length, sent, skipped };
}
