// @botsteam-commerce/commerce-core — Wave 0064, Advanced modules:
// Merchandising rules + featured collections (Blueprint §44/§46).
//
// A merchandising rule moves ONE product in a listing: boost (to the
// front), bury (to the back) or pin (to an exact 0-based position).
// scope is collection | search | listing; a collection-scope rule
// targets one collection, a search/listing-scope rule targets the
// whole listing (collection_id NULL). priority is an explicit
// integer, lower = evaluated first; evaluation is FIRST-MATCH-WINS
// per product (one rule per product — the highest-priority active,
// in-window rule that matches it) and the winning rule id is
// recorded in the result, never silently dropped.
//
// Deterministic ordering, documented here and in evaluateListing:
// - rules are considered in priority ASC, then created_at ASC, then
//   id ASC (the SQL ORDER BY in evaluateListing).
// - boosted products keep their relative input order at the front;
//   buried products keep theirs at the back; unmatched products
//   keep their relative input order between them.
// - pins are inserted into that base sequence in DESCENDING
//   priority order (ties: later created_at first, then id DESC),
//   so the highest-priority pin lands exactly on its position and
//   a lower-priority pin at the same position is pushed down one
//   slot. A pin_position past the end of the sequence clamps to
//   the end (the product still lands last, never lost).
// - a schedule bound of NULL is unbounded: a rule with no start_at
//   is live from the beginning, with no end_at it never expires.
//
// Machine (walked via state_transitions, entity 'merch_rules'):
// NULL -> draft, draft -> active, active -> paused, paused ->
// active, active -> archived. Only ACTIVE rules in their schedule
// window are evaluated; draft/paused/archived rules never move a
// product.
//
// Featured collections are a per-store ordered flag on a
// collection (one row per (store, collection)); collection
// positions (collection_products.position) are the manual
// visual-merchandising primitive the admin UI writes.
//
// A/B tests reuse the Experimentation Lab (ai-experiments.mjs):
// variantA/variantB are JSONB {ruleIds: [...]} and outcomes /
// conclusion come from recordOutcome / concludeExperiment —
// there is no second experiment system here. A winner needs
// >= 100 visitors per variant (MIN_SAMPLES_PER_VARIANT).
//
// Conventions: functions take (client, orgId, ...) first, NEVER
// BEGIN/COMMIT (the caller's transaction); partial isolation via
// SAVEPOINTs; errors are Error objects with a `.code` property.
// assert.rejects tests use (err) => err.code === "..." predicates.

import { z } from "zod";
import { walkMachine } from "./ai-manager.mjs";
import { createExperiment, getExperiment, EXPERIMENT_METRICS } from "./ai-experiments.mjs";

function merchError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MERCH_SCOPES = ["collection", "search", "listing"];
export const MERCH_ACTIONS = ["boost", "bury", "pin"];

function requireUuid(value, code, label) {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw merchError(code, `${label} must be a UUID`);
  }
  return value;
}

// ---- Normalizers (snake_case rows -> camelCase objects) ----

function normalizeRule(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    collectionId: row.collection_id ?? null,
    scope: row.scope,
    action: row.action,
    productId: row.product_id,
    pinPosition: row.pin_position ?? null,
    priority: Number(row.priority),
    startAt: row.start_at ?? null,
    endAt: row.end_at ?? null,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeFeatured(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    collectionId: row.collection_id,
    collectionSlug: row.collection_slug ?? null,
    collectionTitle: row.collection_title ?? null,
    position: Number(row.position),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---- Shared lookups (org-scoped; null = not in this org) ----

async function findStore(client, orgId, storeId) {
  const { rows: [row] } = await client.query(
    "SELECT id, org_id FROM stores WHERE id = $1 AND org_id = $2",
    [storeId, orgId],
  );
  return row ?? null;
}

async function findCollection(client, orgId, collectionId) {
  const { rows: [row] } = await client.query(
    "SELECT id, org_id, store_id, slug, title FROM collections WHERE id = $1 AND org_id = $2",
    [collectionId, orgId],
  );
  return row ?? null;
}

async function findProduct(client, orgId, productId) {
  const { rows: [row] } = await client.query(
    `SELECT p.id, p.store_id FROM products p JOIN stores s ON s.id = p.store_id
      WHERE p.id = $1 AND s.org_id = $2`,
    [productId, orgId],
  );
  return row ?? null;
}

async function findRule(client, orgId, ruleId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM merch_rules WHERE id = $1 AND org_id = $2",
    [ruleId, orgId],
  );
  return row ?? null;
}

async function requireStore(client, orgId, storeId) {
  requireUuid(storeId, "invalid_store_id", "storeId");
  const store = await findStore(client, orgId, storeId);
  if (!store) throw merchError("store_not_found", "no such store in this org");
  return store;
}

// ---- Rules ----

const ruleSchema = z.object({
  storeId: z.string().uuid(),
  collectionId: z.string().uuid().nullable().optional(),
  scope: z.enum(MERCH_SCOPES),
  action: z.enum(MERCH_ACTIONS),
  productId: z.string().uuid(),
  pinPosition: z.number().int().nonnegative().nullable().optional(),
  priority: z.number().int().nonnegative().default(100),
  startAt: z.union([z.string(), z.date()]).nullable().optional(),
  endAt: z.union([z.string(), z.date()]).nullable().optional(),
});

function toIso(value) {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw merchError("invalid_rule_schedule", `not a valid date: ${value}`);
  return date.toISOString();
}

/**
 * Create a merchandising rule (born 'draft' — activate it with
 * transitionRule). Validates by name, never silently: the store
 * must exist in this org, a collection-scope rule needs a
 * collection of that store (a search/listing-scope rule must
 * carry no collection), the product must belong to the store,
 * a pin needs a pin_position (a non-pin must not carry one),
 * and end_at must be after start_at.
 */
export async function createRule(client, orgId, input) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  const parsed = ruleSchema.parse(input);
  await requireStore(client, orgId, parsed.storeId);
  if (parsed.scope === "collection") {
    if (!parsed.collectionId) {
      throw merchError("invalid_rule_scope", "a collection-scope rule needs a collectionId");
    }
    const collection = await findCollection(client, orgId, parsed.collectionId);
    if (!collection) throw merchError("collection_not_found", "no such collection in this org");
    if (collection.store_id !== parsed.storeId) {
      throw merchError("collection_not_in_store", "this collection belongs to a different store");
    }
  } else if (parsed.collectionId) {
    throw merchError("invalid_rule_scope", `a ${parsed.scope}-scope rule must not carry a collectionId`);
  }
  const product = await findProduct(client, orgId, parsed.productId);
  if (!product) throw merchError("product_not_found", "no such product in this org");
  if (product.store_id !== parsed.storeId) {
    throw merchError("product_not_in_store", "this product belongs to a different store");
  }
  if (parsed.action === "pin" && (parsed.pinPosition === null || parsed.pinPosition === undefined)) {
    throw merchError("invalid_pin_position", "a pin rule needs a pin_position");
  }
  if (parsed.action !== "pin" && parsed.pinPosition !== null && parsed.pinPosition !== undefined) {
    throw merchError("invalid_pin_position", `only a pin rule carries a pin_position (this rule is ${parsed.action})`);
  }
  const startAt = toIso(parsed.startAt ?? null);
  const endAt = toIso(parsed.endAt ?? null);
  if (startAt !== null && endAt !== null && new Date(endAt) <= new Date(startAt)) {
    throw merchError("invalid_rule_schedule", "end_at must be after start_at");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO merch_rules
       (org_id, store_id, collection_id, scope, action, product_id, pin_position, priority, start_at, end_at, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'draft')
     RETURNING *`,
    [
      orgId, parsed.storeId, parsed.collectionId ?? null, parsed.scope, parsed.action,
      parsed.productId, parsed.pinPosition ?? null, parsed.priority, startAt, endAt,
    ],
  );
  return normalizeRule(row);
}

/** Walk the rule machine (draft -> active -> paused -> active, active -> archived). */
export async function transitionRule(client, orgId, ruleId, to) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(ruleId, "invalid_rule_id", "ruleId");
  const rule = await findRule(client, orgId, ruleId);
  if (!rule) throw merchError("merch_rules_not_found", "no such merchandising rule in this org");
  await walkMachine(client, "merch_rules", "merch_rules", ruleId, to);
  const { rows: [updated] } = await client.query("SELECT * FROM merch_rules WHERE id = $1", [ruleId]);
  return normalizeRule(updated);
}

/** One rule by id, or null when it is not in this org. */
export async function getRule(client, orgId, ruleId) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(ruleId, "invalid_rule_id", "ruleId");
  return normalizeRule(await findRule(client, orgId, ruleId));
}

/** Rules for a store, newest first; optional scope / status filters. */
export async function listRules(client, orgId, storeId, { scope = null, status = null } = {}) {
  await requireStore(client, orgId, storeId);
  if (scope !== null && !MERCH_SCOPES.includes(scope)) {
    throw merchError("invalid_rule_scope", `unknown merchandising scope: ${scope}`);
  }
  if (status !== null && !["draft", "active", "paused", "archived"].includes(status)) {
    throw merchError("invalid_rule_status", `unknown merchandising rule status: ${status}`);
  }
  const params = [orgId, storeId];
  const where = ["org_id = $1", "store_id = $2"];
  if (scope !== null) {
    params.push(scope);
    where.push(`scope = $${params.length}`);
  }
  if (status !== null) {
    params.push(status);
    where.push(`status = $${params.length}`);
  }
  const { rows } = await client.query(
    `SELECT * FROM merch_rules WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC`,
    params,
  );
  return rows.map(normalizeRule);
}

// ---- Evaluation ----

/**
 * Order a listing's products under the active rules.
 *
 * Rules considered: status 'active' AND scope matches AND
 * (collection scope: rule.collection_id = the listing's
 * collection; search/listing scope: collection_id IS NULL) AND
 * now within [start_at, end_at] (a NULL bound is unbounded).
 * First-match-wins per product by priority ASC, created_at ASC,
 * id ASC — the winning rule id is returned per product in
 * matchedRules. Unknown product ids are refused by name (never
 * silently dropped): the error message names every unknown id.
 *
 * Ordering (deterministic, see the module header): boosted
 * products first (input order kept), then unmatched products
 * (input order kept), then buried products (input order kept);
 * pins are then inserted into that base sequence in descending
 * priority order, so the highest-priority pin lands exactly on
 * its position and a lower-priority pin at the same position is
 * pushed down one slot; a pin past the end clamps to the end.
 *
 * Returns { orderedProductIds, matchedRules } where matchedRules
 * maps each matched product id to { ruleId, action, priority,
 * pinPosition }.
 */
export async function evaluateListing(client, orgId, { storeId, scope, collectionId = null, productIds }) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  await requireStore(client, orgId, storeId);
  if (!MERCH_SCOPES.includes(scope)) {
    throw merchError("invalid_rule_scope", `unknown merchandising scope: ${scope}`);
  }
  if (!Array.isArray(productIds)) {
    throw merchError("invalid_product_ids", "productIds must be an array");
  }
  for (const id of productIds) requireUuid(id, "invalid_product_id", "productId");
  if (scope === "collection") {
    if (!collectionId) throw merchError("invalid_rule_scope", "a collection-scope evaluation needs a collectionId");
    const collection = await findCollection(client, orgId, collectionId);
    if (!collection) throw merchError("collection_not_found", "no such collection in this org");
    if (collection.store_id !== storeId) {
      throw merchError("collection_not_in_store", "this collection belongs to a different store");
    }
  } else if (collectionId) {
    throw merchError("invalid_rule_scope", `a ${scope}-scope evaluation must not carry a collectionId`);
  }
  if (productIds.length > 0) {
    const { rows } = await client.query(
      `SELECT p.id FROM products p JOIN stores s ON s.id = p.store_id
        WHERE p.id = ANY($1::uuid[]) AND s.org_id = $2`,
      [productIds, orgId],
    );
    const known = new Set(rows.map((r) => r.id));
    const unknown = [...new Set(productIds)].filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw merchError("unknown_product", `unknown product id(s): ${unknown.join(", ")}`);
    }
  }
  const params = [orgId, storeId, scope];
  let collectionClause;
  if (scope === "collection") {
    params.push(collectionId);
    collectionClause = `collection_id = $${params.length}`;
  } else {
    collectionClause = "collection_id IS NULL";
  }
  const { rows: rules } = await client.query(
    `SELECT * FROM merch_rules
      WHERE org_id = $1 AND store_id = $2 AND scope = $3 AND status = 'active'
        AND ${collectionClause}
        AND (start_at IS NULL OR start_at <= now())
        AND (end_at IS NULL OR end_at > now())
        AND product_id = ANY($${params.length + 1}::uuid[])
      ORDER BY priority ASC, created_at ASC, id ASC`,
    [...params, productIds],
  );
  // First-match-wins: the query order is the evaluation order, so
  // the first rule seen for a product wins.
  const matched = new Map();
  for (const rule of rules) {
    if (!matched.has(rule.product_id)) matched.set(rule.product_id, rule);
  }
  const matchedRules = {};
  for (const [productId, rule] of matched) {
    matchedRules[productId] = {
      ruleId: rule.id,
      action: rule.action,
      priority: Number(rule.priority),
      pinPosition: rule.pin_position ?? null,
    };
  }
  const boosted = [];
  const plain = [];
  const buried = [];
  const pins = [];
  for (const productId of productIds) {
    const rule = matched.get(productId);
    if (!rule) {
      plain.push(productId);
    } else if (rule.action === "boost") {
      boosted.push(productId);
    } else if (rule.action === "bury") {
      buried.push(productId);
    } else {
      pins.push({ productId, rule });
    }
  }
  const ordered = [...boosted, ...plain, ...buried];
  // Pins insert in DESCENDING priority order (ties: later
  // created_at first, then id DESC) so the highest-priority pin
  // takes its exact slot and a same-position lower-priority pin
  // is pushed down one slot.
  pins.sort((a, b) => {
    if (a.rule.priority !== b.rule.priority) return Number(b.rule.priority) - Number(a.rule.priority);
    const ca = new Date(a.rule.created_at).getTime();
    const cb = new Date(b.rule.created_at).getTime();
    if (ca !== cb) return cb - ca;
    return b.rule.id < a.rule.id ? -1 : b.rule.id > a.rule.id ? 1 : 0;
  });
  for (const { productId, rule } of pins) {
    const position = Math.min(Number(rule.pin_position), ordered.length);
    ordered.splice(position, 0, productId);
  }
  return { orderedProductIds: ordered, matchedRules };
}

// ---- Featured collections ----

/**
 * Feature a collection for a store (upsert on (store,
 * collection)). The collection must belong to the store.
 */
export async function setFeaturedCollection(client, orgId, { storeId, collectionId, position = 0 }) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  await requireStore(client, orgId, storeId);
  requireUuid(collectionId, "invalid_collection_id", "collectionId");
  if (!Number.isInteger(position) || position < 0) {
    throw merchError("invalid_featured_position", "position must be a non-negative integer");
  }
  const collection = await findCollection(client, orgId, collectionId);
  if (!collection) throw merchError("collection_not_found", "no such collection in this org");
  if (collection.store_id !== storeId) {
    throw merchError("collection_not_in_store", "this collection belongs to a different store");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO merch_featured_collections (org_id, store_id, collection_id, position)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, store_id, collection_id)
     DO UPDATE SET position = EXCLUDED.position, updated_at = now()
     RETURNING *`,
    [orgId, storeId, collectionId, position],
  );
  return normalizeFeatured({
    ...row,
    collection_slug: collection.slug ?? null,
    collection_title: collection.title ?? null,
  });
}

/** Un-feature a collection. Returns true when a row was removed. */
export async function unsetFeaturedCollection(client, orgId, { storeId, collectionId }) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  await requireStore(client, orgId, storeId);
  requireUuid(collectionId, "invalid_collection_id", "collectionId");
  const { rowCount } = await client.query(
    "DELETE FROM merch_featured_collections WHERE org_id = $1 AND store_id = $2 AND collection_id = $3",
    [orgId, storeId, collectionId],
  );
  return rowCount > 0;
}

/** The store's featured collections, in position order. */
export async function listFeaturedCollections(client, orgId, storeId) {
  await requireStore(client, orgId, storeId);
  const { rows } = await client.query(
    `SELECT fc.*, c.slug AS collection_slug, c.title AS collection_title
       FROM merch_featured_collections fc
       JOIN collections c ON c.id = fc.collection_id
      WHERE fc.org_id = $1 AND fc.store_id = $2
      ORDER BY fc.position ASC, fc.created_at ASC, fc.id ASC`,
    [orgId, storeId],
  );
  return rows.map(normalizeFeatured);
}

// ---- Collection ordering (manual visual merchandising) ----

/**
 * Set one product's position inside a collection (the
 * visual-merchandising primitive the admin UI calls). The
 * collection must belong to the store and the product must
 * already be a member of the collection — a non-member is
 * refused by name, never silently added.
 */
export async function setCollectionPosition(client, orgId, { storeId, collectionId, productId, position }) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  await requireStore(client, orgId, storeId);
  requireUuid(collectionId, "invalid_collection_id", "collectionId");
  requireUuid(productId, "invalid_product_id", "productId");
  if (!Number.isInteger(position) || position < 0) {
    throw merchError("invalid_collection_position", "position must be a non-negative integer");
  }
  const collection = await findCollection(client, orgId, collectionId);
  if (!collection) throw merchError("collection_not_found", "no such collection in this org");
  if (collection.store_id !== storeId) {
    throw merchError("collection_not_in_store", "this collection belongs to a different store");
  }
  const { rows: [row] } = await client.query(
    `UPDATE collection_products cp SET position = $1
       FROM collections c
      WHERE cp.collection_id = c.id AND c.org_id = $2
        AND cp.collection_id = $3 AND cp.product_id = $4
      RETURNING cp.collection_id, cp.product_id, cp.position`,
    [position, orgId, collectionId, productId],
  );
  if (!row) throw merchError("collection_product_not_found", "this product is not a member of this collection");
  return { collectionId: row.collection_id, productId: row.product_id, position: Number(row.position) };
}

// ---- Merchandising A/B experiments (on the Experimentation Lab) ----

const merchExperimentSchema = z.object({
  storeId: z.string().uuid(),
  name: z.string().min(1).max(200),
  hypothesis: z.string().min(1).max(1000),
  ruleSetA: z.array(z.string().uuid()).default([]),
  ruleSetB: z.array(z.string().uuid()).default([]),
  trafficSplitB: z.number().int().min(0).max(100).default(50),
  metric: z.enum(EXPERIMENT_METRICS).default("conversion"),
});

async function resolveRuleSet(client, orgId, storeId, ruleIds) {
  const rules = [];
  for (const ruleId of ruleIds) {
    const row = await findRule(client, orgId, ruleId);
    if (!row) throw merchError("merch_rules_not_found", `no such merchandising rule in this org: ${ruleId}`);
    if (row.store_id !== storeId) {
      throw merchError("merch_rule_not_in_store", `rule ${ruleId} belongs to a different store`);
    }
    rules.push(normalizeRule(row));
  }
  return rules;
}

function resolveVariantRules(experiment, rulesById) {
  const ids = (variant) => {
    const v = experiment[variant];
    const parsed = typeof v === "string" ? JSON.parse(v) : v;
    return Array.isArray(parsed?.ruleIds) ? parsed.ruleIds : [];
  };
  const resolve = (variant) => ids(variant).map((id) => rulesById.get(id)).filter(Boolean);
  return { ruleSetA: resolve("variant_a"), ruleSetB: resolve("variant_b") };
}

/**
 * Create a merchandising A/B test on the Experimentation Lab:
 * variant A runs ruleSetA, variant B runs ruleSetB. Every rule
 * id must name a rule of this store (refused by name otherwise).
 * Outcomes and conclusion come from the lab's recordOutcome /
 * concludeExperiment — a winner needs >= 100 visitors per
 * variant. Returns the lab experiment row plus the resolved
 * ruleSetA / ruleSetB rows.
 */
export async function createMerchandisingExperiment(client, orgId, input) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  const parsed = merchExperimentSchema.parse(input);
  await requireStore(client, orgId, parsed.storeId);
  const ruleSetA = await resolveRuleSet(client, orgId, parsed.storeId, parsed.ruleSetA);
  const ruleSetB = await resolveRuleSet(client, orgId, parsed.storeId, parsed.ruleSetB);
  const experiment = await createExperiment(client, orgId, {
    storeId: parsed.storeId,
    name: parsed.name,
    hypothesis: parsed.hypothesis,
    variantA: { ruleIds: parsed.ruleSetA },
    variantB: { ruleIds: parsed.ruleSetB },
    trafficSplitB: parsed.trafficSplitB,
    metric: parsed.metric,
  });
  return { ...experiment, ruleSetA, ruleSetB };
}

/**
 * The lab experiment with its rule sets resolved to rule rows
 * (in variant order; a rule id that no longer resolves is left
 * out — rules are never silently invented).
 */
export async function getMerchandisingExperiment(client, orgId, experimentId) {
  requireUuid(orgId, "invalid_org_id", "orgId");
  requireUuid(experimentId, "invalid_experiment_id", "experimentId");
  const experiment = await getExperiment(client, orgId, experimentId);
  const ids = [...new Set([
    ...((typeof experiment.variant_a === "string" ? JSON.parse(experiment.variant_a) : experiment.variant_a)?.ruleIds ?? []),
    ...((typeof experiment.variant_b === "string" ? JSON.parse(experiment.variant_b) : experiment.variant_b)?.ruleIds ?? []),
  ])];
  const rulesById = new Map();
  for (const id of ids) {
    const row = await findRule(client, orgId, id);
    if (row) rulesById.set(id, normalizeRule(row));
  }
  return { ...experiment, ...resolveVariantRules(experiment, rulesById) };
}
