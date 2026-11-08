// live-commerce.mjs — Wave 0067 (Builder B): in-platform live
// commerce (Blueprint §42/§60).
//
// A live event is scheduled, goes live, takes product pins, ends,
// and can be replayed. The feed (getShoppableFeed) is the public
// surface: scheduled + live + replay events with their pinned
// products.
//
// PROVIDER SYNC IS BLOCKED_BY_PROVIDER. The only verified live
// commerce is in-platform (provider 'none'). Meta is
// reporting-only, and there is no TikTok / Instagram Shopping /
// YouTube connector — so createEvent refuses any provider other
// than 'none' with live_provider_not_verified, and refuses a
// provider_ref unless a provider is set (unreachable today).
// Nothing here ever claims a live external sync.
//
// Machine (migration 0067, entity 'live_events'): NULL ->
// scheduled, scheduled -> live / cancelled, live -> ended,
// ended -> replay (walked via walkMachine).
// Pins have no machine; a pin is only allowed while the event is
// scheduled or live.
//
// Conventions: functions take (client, orgId, ...) first, NEVER
// BEGIN/COMMIT, use walkMachine for state transitions,
// Zod-validate inputs, errors are Error objects with a `.code`
// property, money is integer minor units, unknowns stay null
// with a named reason never zero/guessed.
// Permission (rbac.mjs): "live.manage" — enforced by admin
// routes, not by this engine.

import { z } from "zod";
import { walkMachine } from "./ai-manager.mjs";

export const LIVE_PERMISSION = "live.manage";
export const LIVE_EVENT_STATUSES = ["scheduled", "live", "ended", "cancelled", "replay"];
export const LIVE_PROVIDERS = ["none", "meta", "tiktok", "instagram", "youtube"];
export const LIVE_PROVIDER_SYNC_BLOCKED_REASON =
  "provider sync is BLOCKED_BY_PROVIDER: no verified live sync exists (Meta is reporting-only; no TikTok / Instagram Shopping / YouTube connector) — events run in-platform only";

const createEventSchema = z.object({
  storeId: z.string().uuid(),
  title: z.string().trim().min(1).max(200),
  scheduledAt: z.string().min(1),
  provider: z.enum(LIVE_PROVIDERS).default("none"),
  providerRef: z.string().trim().min(1).max(500).nullish(),
});

function liveError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeEvent(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    title: row.title,
    scheduledAt: row.scheduled_at,
    startedAt: row.started_at ?? null,
    endedAt: row.ended_at ?? null,
    provider: row.provider,
    providerRef: row.provider_ref ?? null,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function loadStore(client, orgId, storeId) {
  const { rows: [store] } = await client.query(
    "SELECT id FROM stores WHERE id = $1 AND org_id = $2",
    [storeId, orgId],
  );
  if (!store) throw liveError("store_not_found", "no such store in this org");
  return store;
}

async function loadEvent(client, orgId, eventId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM live_events WHERE id = $1 AND org_id = $2",
    [eventId, orgId],
  );
  if (!row) throw liveError("live_event_not_found", "no such live event in this org");
  return row;
}

/**
 * Create a live event. Provider stays 'none' (in-platform
 * only): any other provider is refused with
 * live_provider_not_verified — never set meta / tiktok /
 * instagram / youtube without a verified live sync.
 */
export async function createEvent(client, orgId, input) {
  const parsed = createEventSchema.parse(input ?? {});
  const { storeId, title, scheduledAt, provider, providerRef = null } = parsed;
  await loadStore(client, orgId, storeId);
  const when = new Date(scheduledAt);
  if (Number.isNaN(when.getTime())) throw liveError("invalid_scheduled_at", "scheduledAt must be a valid date-time");
  if (provider !== "none") {
    throw liveError("live_provider_not_verified", `provider '${provider}' has no verified live sync — ${LIVE_PROVIDER_SYNC_BLOCKED_REASON}`);
  }
  if (providerRef !== null) {
    throw liveError("live_provider_ref_requires_provider", "a provider_ref needs a provider, and no provider sync is verified");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO live_events (org_id, store_id, title, scheduled_at, provider, provider_ref)
     VALUES ($1, $2, $3, $4, 'none', NULL) RETURNING *`,
    [orgId, storeId, title, when.toISOString()],
  );
  return normalizeEvent(row);
}

export async function getEvent(client, orgId, eventId) {
  return normalizeEvent(await loadEvent(client, orgId, eventId));
}

export async function goLive(client, orgId, eventId) {
  const event = await loadEvent(client, orgId, eventId);
  if (event.status === "live") return normalizeEvent(event);
  await walkMachine(client, "live_events", "live_events", eventId, "live");
  await client.query("UPDATE live_events SET started_at = COALESCE(started_at, now()) WHERE id = $1", [eventId]);
  return getEvent(client, orgId, eventId);
}

export async function endEvent(client, orgId, eventId) {
  const event = await loadEvent(client, orgId, eventId);
  if (event.status === "ended") return normalizeEvent(event);
  await walkMachine(client, "live_events", "live_events", eventId, "ended");
  await client.query("UPDATE live_events SET ended_at = COALESCE(ended_at, now()) WHERE id = $1", [eventId]);
  return getEvent(client, orgId, eventId);
}

export async function replayEvent(client, orgId, eventId) {
  const event = await loadEvent(client, orgId, eventId);
  if (event.status === "replay") return normalizeEvent(event);
  await walkMachine(client, "live_events", "live_events", eventId, "replay");
  return getEvent(client, orgId, eventId);
}

export async function cancelEvent(client, orgId, eventId) {
  const event = await loadEvent(client, orgId, eventId);
  if (event.status === "cancelled") return normalizeEvent(event);
  await walkMachine(client, "live_events", "live_events", eventId, "cancelled");
  return getEvent(client, orgId, eventId);
}

export async function listEvents(client, orgId, storeId, { status = null } = {}) {
  await loadStore(client, orgId, storeId);
  if (status !== null && !LIVE_EVENT_STATUSES.includes(status)) {
    throw liveError("invalid_live_event_status", `unknown live event status: ${status}`);
  }
  const { rows } = await client.query(
    `SELECT * FROM live_events WHERE org_id = $1 AND store_id = $2
       AND ($3::text IS NULL OR status = $3) ORDER BY scheduled_at ASC, created_at ASC`,
    [orgId, storeId, status],
  );
  return rows.map(normalizeEvent);
}

/**
 * Pin a product to an event. Only while the event is scheduled
 * or live — a cancelled / ended / replay event takes no new
 * pins. The product must belong to the event's store in this
 * org. Position orders pins within the event (0 = first).
 */
export async function pinProduct(client, orgId, eventId, productId, { position = 0 } = {}) {
  if (!Number.isInteger(position) || position < 0) {
    throw liveError("invalid_pin_position", "pin position must be a non-negative integer");
  }
  const event = await loadEvent(client, orgId, eventId);
  if (event.status !== "scheduled" && event.status !== "live") {
    throw liveError("live_event_not_pinnable", `products can only be pinned while an event is scheduled or live (this event is ${event.status})`);
  }
  const { rows: [product] } = await client.query(
    `SELECT p.id FROM products p JOIN stores s ON s.id = p.store_id
      WHERE p.id = $1 AND p.store_id = $2 AND s.org_id = $3`,
    [productId, event.store_id, orgId],
  );
  if (!product) throw liveError("live_pin_product_not_found", "no such product in this event's store");
  await client.query("SAVEPOINT live_pin");
  try {
    const { rows: [row] } = await client.query(
      `INSERT INTO live_event_pins (org_id, store_id, event_id, product_id, position)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [orgId, event.store_id, eventId, productId, position],
    );
    await client.query("RELEASE SAVEPOINT live_pin");
    return {
      id: row.id,
      orgId: row.org_id,
      storeId: row.store_id,
      eventId: row.event_id,
      productId: row.product_id,
      position: Number(row.position),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT live_pin");
    await client.query("RELEASE SAVEPOINT live_pin");
    if (err.code === "23505") throw liveError("live_pin_duplicate", "this product is already pinned to this event");
    throw err;
  }
}

export async function unpinProduct(client, orgId, eventId, productId) {
  await loadEvent(client, orgId, eventId);
  const { rows: [row] } = await client.query(
    "DELETE FROM live_event_pins WHERE org_id = $1 AND event_id = $2 AND product_id = $3 RETURNING *",
    [orgId, eventId, productId],
  );
  if (!row) throw liveError("live_pin_not_found", "this product is not pinned to this event");
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    eventId: row.event_id,
    productId: row.product_id,
    position: Number(row.position),
  };
}

export async function listEventPins(client, orgId, eventId) {
  const event = await loadEvent(client, orgId, eventId);
  const { rows } = await client.query(
    `SELECT pin.*, p.name AS product_name, p.slug AS product_slug,
            (SELECT price_minor FROM product_variants WHERE product_id = pin.product_id ORDER BY price_minor LIMIT 1) AS price_minor
       FROM live_event_pins pin JOIN products p ON p.id = pin.product_id
      WHERE pin.org_id = $1 AND pin.event_id = $2 ORDER BY pin.position ASC, pin.created_at ASC`,
    [orgId, event.id],
  );
  return rows.map((row) => ({
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    eventId: row.event_id,
    productId: row.product_id,
    productName: row.product_name,
    productSlug: row.product_slug,
    priceMinor: row.price_minor === null ? null : Number(row.price_minor),
    position: Number(row.position),
    createdAt: row.created_at,
  }));
}

/**
 * The public shoppable feed: scheduled + live + replay events
 * (cancelled and ended-without-replay events are not shoppable)
 * with their pinned products, earliest first. A product with no
 * variant price reports priceMinor null with the reason named —
 * never a guessed 0.
 */
export async function getShoppableFeed(client, orgId, storeId) {
  await loadStore(client, orgId, storeId);
  const events = await listEvents(client, orgId, storeId, {});
  const visible = events.filter((e) => ["scheduled", "live", "replay"].includes(e.status));
  const feed = [];
  for (const event of visible) {
    const pins = await listEventPins(client, orgId, event.id);
    feed.push({
      ...event,
      pins,
      priceUnknownReason: pins.some((p) => p.priceMinor === null) ? "a pinned product has no variant price" : null,
    });
  }
  return feed;
}
