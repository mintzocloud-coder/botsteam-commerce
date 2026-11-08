// curated-boxes.mjs — Wave 0067 (Builder B): curated boxes
// (Blueprint §42/§60).
//
// A curated box is a bundle-as-product: a REAL product row whose
// fixed contents are member variants (member_variant_ids JSONB)
// and whose price is the MERCHANT-SET box_price_minor — it is
// never computed from the members. Because the box is a real
// product row, it is purchasable through the normal cart (its
// variants are ordinary product_variants rows); the box row
// itself only records which variants belong in the box.
//
// Machine (migration 0067, entity 'curated_boxes'): NULL -> draft,
// draft -> active / archived, active -> archived (walked via
// walkMachine against state_transitions).
//
// Subscriptions: a subscribable active box can be subscribed to.
// subscribeToBox creates a d2c_subscriptions row with
// curated_box_id set and variant_id NULL (the 0067 XOR check
// requires exactly one of the two), reusing the subscription
// machine's interval/status (active, next_charge_date from the
// interval). Charging is covered by runSubscriptionCharges in
// d2c.mjs (wave 0067, coordinator): a box subscription prices
// the box's merchant-set box_price_minor on the box product's
// first variant, which is also the order-line variant.
//
// Conventions: functions take (client, orgId, ...) first, NEVER
// BEGIN/COMMIT, use walkMachine for state transitions,
// Zod-validate inputs, errors are Error objects with a `.code`
// property, money is integer minor units, unknowns stay null
// with a named reason never zero/guessed.
// Permission (rbac.mjs): "boxes.manage" — enforced by admin
// routes, not by this engine.

import { z } from "zod";
import { walkMachine } from "./ai-manager.mjs";
import { SUBSCRIPTION_INTERVALS } from "./d2c.mjs";

export const BOX_PERMISSION = "boxes.manage";
export const BOX_STATUSES = ["draft", "active", "archived"];
export const BOX_CADENCES = ["weekly", "monthly", "quarterly"];

const INTERVAL_DAYS = { weekly: 7, monthly: 30, quarterly: 90 };

function boxError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const createBoxSchema = z.object({
  storeId: z.string().uuid(),
  productId: z.string().uuid(),
  memberVariantIds: z.array(z.string().uuid()).min(1),
  boxPriceMinor: z.number().int().min(0),
  subscribable: z.boolean().default(false),
  cadence: z.enum(BOX_CADENCES).nullish(),
});

const subscribeBoxSchema = z.object({
  quantity: z.number().int().min(1).default(1),
  interval: z.enum(SUBSCRIPTION_INTERVALS).nullish(),
  discountBps: z.number().int().min(0).max(10000).default(0),
});

function normalizeBox(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    productId: row.product_id,
    memberVariantIds: row.member_variant_ids ?? [],
    boxPriceMinor: Number(row.box_price_minor),
    subscribable: row.subscribable,
    cadence: row.cadence ?? null,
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
  if (!store) throw boxError("store_not_found", "no such store in this org");
  return store;
}

async function loadBox(client, orgId, boxId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM curated_boxes WHERE id = $1 AND org_id = $2",
    [boxId, orgId],
  );
  if (!row) throw boxError("box_not_found", "no such curated box in this org");
  return row;
}

/**
 * Create a curated box. The product must belong to the store in
 * this org; every member variant must exist and belong to this
 * org (any variant of any product in the org may be a member —
 * the box is a cross-product bundle). The box price is the
 * merchant-set price, not computed from the members. A
 * subscribable box needs a cadence (the subscription interval
 * defaults to it); a non-subscribable box must not carry one.
 * One box per product per store (UNIQUE org/store/product).
 */
export async function createBox(client, orgId, input) {
  const parsed = createBoxSchema.parse(input ?? {});
  const { storeId, productId, memberVariantIds, boxPriceMinor, subscribable, cadence = null } = parsed;
  await loadStore(client, orgId, storeId);
  const { rows: [product] } = await client.query(
    `SELECT p.id FROM products p JOIN stores s ON s.id = p.store_id
      WHERE p.id = $1 AND p.store_id = $2 AND s.org_id = $3`,
    [productId, storeId, orgId],
  );
  if (!product) throw boxError("box_product_not_found", "no such product in this store");
  if (subscribable && !cadence) {
    throw boxError("box_cadence_required", "a subscribable box needs a cadence (weekly, monthly or quarterly)");
  }
  if (!subscribable && cadence) {
    throw boxError("box_cadence_requires_subscribable", "a cadence only makes sense on a subscribable box");
  }
  const uniqueMembers = [...new Set(memberVariantIds)];
  const { rows: variants } = await client.query(
    `SELECT v.id FROM product_variants v
       JOIN products p ON p.id = v.product_id
       JOIN stores s ON s.id = p.store_id
      WHERE v.id = ANY($1::uuid[]) AND s.org_id = $2`,
    [uniqueMembers, orgId],
  );
  if (variants.length !== uniqueMembers.length) {
    throw boxError("box_member_variant_not_found", "every member variant must exist and belong to this org");
  }
  await client.query("SAVEPOINT box_create");
  try {
    const { rows: [row] } = await client.query(
      `INSERT INTO curated_boxes (org_id, store_id, product_id, member_variant_ids, box_price_minor, subscribable, cadence)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7) RETURNING *`,
      [orgId, storeId, productId, JSON.stringify(uniqueMembers), boxPriceMinor, subscribable, cadence],
    );
    await client.query("RELEASE SAVEPOINT box_create");
    return normalizeBox(row);
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT box_create");
    await client.query("RELEASE SAVEPOINT box_create");
    if (err.code === "23505") throw boxError("box_already_exists", "this product already has a curated box in this store");
    throw err;
  }
}

export async function getBox(client, orgId, boxId) {
  return normalizeBox(await loadBox(client, orgId, boxId));
}

export async function activateBox(client, orgId, boxId) {
  const box = await loadBox(client, orgId, boxId);
  if (box.status === "active") return normalizeBox(box);
  await walkMachine(client, "curated_boxes", "curated_boxes", boxId, "active");
  return getBox(client, orgId, boxId);
}

export async function archiveBox(client, orgId, boxId) {
  const box = await loadBox(client, orgId, boxId);
  if (box.status === "archived") return normalizeBox(box);
  await walkMachine(client, "curated_boxes", "curated_boxes", boxId, "archived");
  return getBox(client, orgId, boxId);
}

export async function listBoxes(client, orgId, storeId, { status = null } = {}) {
  await loadStore(client, orgId, storeId);
  if (status !== null && !BOX_STATUSES.includes(status)) {
    throw boxError("invalid_box_status", `unknown box status: ${status}`);
  }
  const { rows } = await client.query(
    `SELECT * FROM curated_boxes WHERE org_id = $1 AND store_id = $2
       AND ($3::text IS NULL OR status = $3) ORDER BY created_at DESC, id DESC`,
    [orgId, storeId, status],
  );
  return rows.map(normalizeBox);
}

/**
 * Subscribe a customer to a box. The box must be active AND
 * subscribable; the subscription interval defaults to the box
 * cadence. The created d2c_subscriptions row carries
 * curated_box_id with variant_id NULL (the 0067 XOR check) and
 * reuses the subscription machine: status 'active',
 * next_charge_date = today + interval days. The charge amount
 * is the merchant-set box price, not a variant price.
 */
export async function subscribeToBox(client, orgId, storeId, customerId, boxId, options = {}) {
  const parsed = subscribeBoxSchema.parse(options ?? {});
  const box = await loadBox(client, orgId, boxId);
  if (box.store_id !== storeId) throw boxError("box_not_found", "no such curated box in this store");
  if (box.status !== "active") {
    throw boxError("box_not_active", `only an active box can be subscribed to (this box is ${box.status})`);
  }
  if (!box.subscribable) {
    throw boxError("box_not_subscribable", "this box is not subscribable");
  }
  const interval = parsed.interval ?? box.cadence ?? "monthly";
  const { rows: [customer] } = await client.query(
    "SELECT id FROM customers WHERE id = $1 AND org_id = $2",
    [customerId, orgId],
  );
  if (!customer) throw boxError("customer_not_found", "no such customer in this org");
  const nextCharge = new Date(Date.now() + INTERVAL_DAYS[interval] * 86400e3).toISOString().slice(0, 10);
  const { rows: [row] } = await client.query(
    `INSERT INTO d2c_subscriptions (org_id, store_id, customer_id, variant_id, curated_box_id, quantity, interval, discount_bps, next_charge_date)
     VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8) RETURNING *`,
    [orgId, storeId, customerId, boxId, parsed.quantity, interval, parsed.discountBps, nextCharge],
  );
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    customerId: row.customer_id,
    variantId: null,
    curatedBoxId: row.curated_box_id,
    boxPriceMinor: Number(box.box_price_minor),
    quantity: Number(row.quantity),
    interval: row.interval,
    discountBps: Number(row.discount_bps),
    status: row.status,
    nextChargeDate: row.next_charge_date instanceof Date ? row.next_charge_date.toISOString().slice(0, 10) : row.next_charge_date,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
