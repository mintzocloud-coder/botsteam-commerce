// pim.mjs — Wave 0064 Advanced: PIM engine (Blueprint §44/§46).
//
// Product Information Management: taxonomy tree, typed attribute
// sets / attributes / values, enrichment drafts, bulk edits, and
// per-channel attribute mappings.
//
// - Taxonomy: store-scoped tree (parent_id self-reference; root
//   nodes have parent_id NULL). kind 'category' binds attribute
//   sets; kind 'group' is display grouping only. depth is computed
//   from the parent at insert time.
// - Attribute sets: machine draft -> active -> archived (walked
//   via state_transitions, entity 'pim_attribute_sets').
// - Attributes: typed definitions. value_type is text | number |
//   boolean | enum | date. enum_options is the allowed value list
//   for enum attributes (required, non-empty) and MUST be absent
//   for every other type. key matches ^[a-z][a-z0-9_]{0,63}$.
// - Values: ONE value per (product, variant, attribute); value is
//   JSONB, validated against the attribute's value_type with Zod
//   (text = string, number = finite number, boolean = boolean,
//   enum = member of enum_options, date = YYYY-MM-DD). Upsert on
//   the two partial-unique keys (variant NULL vs variant set) — a
//   second set overwrites, it never creates a duplicate row.
// - Enrichment: suggestions are derived ONLY from existing
//   structured rows (variant option values, size-chart
//   measurements, brand, collections, translations), each carrying
//   a named basis (e.g. `variant_option:color`). Nothing is ever
//   guessed from free text. A draft NEVER lands on the product
//   before approve + apply: draft -> approved / rejected,
//   approved -> applied (apply writes the pim_attribute_values row).
// - Bulk edit: every row is validated up front (product / variant /
//   attribute exist in this org+store, value type-checks); any
//   invalid row refuses the WHOLE edit. Apply is transactional:
//   writes all pim_attribute_values rows, machine draft -> applied,
//   records applied_by. Machine draft -> applied / cancelled.
// - Channel mappings: per-channel {attribute_key: channel_field}.
//   channel is storefront | acp | ucp | ads_hub | marketplace.
//   Every mappings KEY must be an existing attribute key for the
//   store; values are channel field names, stored never hardcoded.
//
// Conventions: functions take (client, orgId, ...) first, NEVER
// BEGIN/COMMIT (the caller's transaction); partial isolation via
// SAVEPOINTs; errors are Error objects with a `.code` property.
// assert.rejects tests use (err) => err.code === "..." predicates.
// Money is never carried here — attributes must never carry money.
// Unknowns stay unknown (null + a named reason), never guessed.

import { z } from "zod";
import { walkMachine } from "./ai-manager.mjs";

function pimError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LOCALE_RE = /^[a-z]{2,3}(-[A-Z]{2})?$/;

export const VALUE_TYPES = Object.freeze(["text", "number", "boolean", "enum", "date"]);
export const TAXONOMY_KINDS = Object.freeze(["category", "group"]);
export const ENRICHMENT_SOURCES = Object.freeze(["ai_draft", "manual"]);
export const CHANNELS = Object.freeze(["storefront", "acp", "ucp", "ads_hub", "marketplace"]);

function requireUuid(value, code, label) {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw pimError(code, `${label} must be a UUID`);
  }
  return value;
}

function requireId(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw pimError("invalid_arg", `${name} is required`);
  }
  return value;
}

function isRealDate(value) {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return (
    parsed.getUTCFullYear() === y &&
    parsed.getUTCMonth() === m - 1 &&
    parsed.getUTCDate() === d
  );
}

// Validate a JS value against an attribute definition. Throws
// invalid_attribute_value (never a raw ZodError — Zod 4's
// ZodError.message is a JSON string, so the check is done here and
// rethrown with the repo's .code convention).
export function validateAttributeValue(attribute, value) {
  const { value_type: valueType, enum_options: enumOptions, key } = attribute;
  let schema;
  if (valueType === "text") {
    schema = z.string();
  } else if (valueType === "number") {
    schema = z.number().finite();
  } else if (valueType === "boolean") {
    schema = z.boolean();
  } else if (valueType === "enum") {
    const options = Array.isArray(enumOptions) ? enumOptions : [];
    schema = z.string().refine((v) => options.includes(v), {
      message: `value must be one of: ${options.join(", ")}`,
    });
  } else if (valueType === "date") {
    schema = z.string().refine((v) => isRealDate(v), {
      message: "value must be a YYYY-MM-DD calendar date",
    });
  } else {
    throw pimError("invalid_value_type", `unknown value_type ${valueType} for attribute ${key}`);
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    const detail = result.error?.issues?.[0]?.message ?? "value failed validation";
    throw pimError(
      "invalid_attribute_value",
      `value for attribute ${key} (${valueType}) is invalid: ${detail}`,
    );
  }
  return result.data;
}

// ---- Org-scoped loaders (throw *_not_found, entity named) ----

async function loadStore(client, orgId, storeId) {
  requireUuid(storeId, "invalid_arg", "storeId");
  const { rows: [store] } = await client.query(
    "SELECT id, org_id FROM stores WHERE id = $1 AND org_id = $2",
    [storeId, orgId],
  );
  if (!store) throw pimError("store_not_found", `no store ${storeId} in this org`);
  return store;
}

async function loadProduct(client, orgId, productId, storeId = null) {
  requireUuid(productId, "invalid_arg", "productId");
  const params = [productId, orgId];
  let where = "p.id = $1 AND s.org_id = $2";
  if (storeId) {
    params.push(storeId);
    where += ` AND p.store_id = $${params.length}`;
  }
  const { rows: [product] } = await client.query(
    `SELECT p.id, p.store_id, p.brand_id, p.slug, p.name
     FROM products p JOIN stores s ON s.id = p.store_id WHERE ${where}`,
    params,
  );
  if (!product) throw pimError("product_not_found", `no product ${productId} in this org`);
  return product;
}

async function loadVariant(client, orgId, productId, variantId) {
  requireUuid(variantId, "invalid_arg", "variantId");
  const { rows: [variant] } = await client.query(
    `SELECT v.id, v.product_id FROM product_variants v
     JOIN products p ON p.id = v.product_id
     JOIN stores s ON s.id = p.store_id
     WHERE v.id = $1 AND v.product_id = $2 AND s.org_id = $3`,
    [variantId, productId, orgId],
  );
  if (!variant) throw pimError("variant_not_found", `no variant ${variantId} for product ${productId} in this org`);
  return variant;
}

async function loadTaxonomyNode(client, orgId, nodeId, storeId = null) {
  requireUuid(nodeId, "invalid_arg", "taxonomyNodeId");
  const params = [nodeId, orgId];
  let where = "n.id = $1 AND n.org_id = $2";
  if (storeId) {
    params.push(storeId);
    where += ` AND n.store_id = $${params.length}`;
  }
  const { rows: [node] } = await client.query(
    `SELECT n.* FROM pim_taxonomy_nodes n WHERE ${where}`,
    params,
  );
  if (!node) throw pimError("taxonomy_node_not_found", `no taxonomy node ${nodeId} in this org`);
  return node;
}

async function loadAttributeSet(client, orgId, setId, storeId = null) {
  requireUuid(setId, "invalid_arg", "attributeSetId");
  const params = [setId, orgId];
  let where = "id = $1 AND org_id = $2";
  if (storeId) {
    params.push(storeId);
    where += ` AND store_id = $${params.length}`;
  }
  const { rows: [set] } = await client.query(
    `SELECT * FROM pim_attribute_sets WHERE ${where}`,
    params,
  );
  if (!set) throw pimError("attribute_set_not_found", `no attribute set ${setId} in this org`);
  return set;
}

async function loadAttribute(client, orgId, attributeId, storeId = null) {
  requireUuid(attributeId, "invalid_arg", "attributeId");
  const params = [attributeId, orgId];
  let where = "a.id = $1 AND a.org_id = $2";
  if (storeId) {
    params.push(storeId);
    where += ` AND a.store_id = $${params.length}`;
  }
  const { rows: [attribute] } = await client.query(
    `SELECT a.* FROM pim_attributes a WHERE ${where}`,
    params,
  );
  if (!attribute) throw pimError("attribute_not_found", `no attribute ${attributeId} in this org`);
  return attribute;
}

// ---- Normalizers (snake_case rows -> camelCase objects) ----

function normalizeNode(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    parentId: row.parent_id ?? null,
    kind: row.kind,
    name: row.name,
    slug: row.slug,
    depth: row.depth,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeSet(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    taxonomyNodeId: row.taxonomy_node_id ?? null,
    name: row.name,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeAttribute(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    attributeSetId: row.attribute_set_id,
    key: row.key,
    label: row.label,
    valueType: row.value_type,
    enumOptions: row.enum_options ?? null,
    required: row.required,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeValue(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    productId: row.product_id,
    variantId: row.variant_id ?? null,
    attributeId: row.attribute_id,
    value: row.value,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeEnrichment(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    productId: row.product_id,
    attributeId: row.attribute_id,
    draftedValue: row.drafted_value,
    source: row.source,
    status: row.status,
    reviewedBy: row.reviewed_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeBulkEdit(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    rows: row.rows ?? [],
    status: row.status,
    appliedBy: row.applied_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeChannelMapping(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    channel: row.channel,
    mappings: row.mappings ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---- Taxonomy ----

export async function createTaxonomyNode(client, orgId, { storeId, parentId = null, kind, name, slug }) {
  requireId(orgId, "orgId");
  await loadStore(client, orgId, storeId);
  if (!TAXONOMY_KINDS.includes(kind)) {
    throw pimError("invalid_taxonomy_kind", `kind must be one of: ${TAXONOMY_KINDS.join(", ")}`);
  }
  if (typeof name !== "string" || name.trim() === "" || name.trim().length > 200) {
    throw pimError("invalid_arg", "name must be a non-blank string of at most 200 characters");
  }
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
    throw pimError("invalid_slug", "slug must match ^[a-z0-9][a-z0-9-]{0,63}$");
  }
  let depth = 0;
  if (parentId !== null && parentId !== undefined) {
    const parent = await loadTaxonomyNode(client, orgId, parentId, storeId);
    depth = parent.depth + 1;
  }
  try {
    const { rows: [row] } = await client.query(
      `INSERT INTO pim_taxonomy_nodes (org_id, store_id, parent_id, kind, name, slug, depth)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [orgId, storeId, parentId ?? null, kind, name.trim(), slug, depth],
    );
    return normalizeNode(row);
  } catch (err) {
    if (err.code === "23505") {
      throw pimError("duplicate_taxonomy_slug", `a taxonomy node with slug ${slug} already exists under this parent in this store`);
    }
    throw err;
  }
}

export async function getTaxonomyNode(client, orgId, nodeId) {
  requireId(orgId, "orgId");
  const node = await loadTaxonomyNode(client, orgId, nodeId);
  return normalizeNode(node);
}

export async function listTaxonomyTree(client, orgId, storeId) {
  requireId(orgId, "orgId");
  await loadStore(client, orgId, storeId);
  const { rows } = await client.query(
    `SELECT * FROM pim_taxonomy_nodes
     WHERE org_id = $1 AND store_id = $2 ORDER BY depth, created_at, name`,
    [orgId, storeId],
  );
  const byId = new Map();
  const roots = [];
  for (const row of rows) {
    const node = { ...normalizeNode(row), children: [] };
    byId.set(node.id, node);
  }
  for (const node of byId.values()) {
    if (node.parentId && byId.has(node.parentId)) {
      byId.get(node.parentId).children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

// ---- Attribute sets ----

export async function createAttributeSet(client, orgId, { storeId, taxonomyNodeId = null, name }) {
  requireId(orgId, "orgId");
  await loadStore(client, orgId, storeId);
  if (typeof name !== "string" || name.trim() === "" || name.trim().length > 200) {
    throw pimError("invalid_arg", "name must be a non-blank string of at most 200 characters");
  }
  if (taxonomyNodeId !== null && taxonomyNodeId !== undefined) {
    await loadTaxonomyNode(client, orgId, taxonomyNodeId, storeId);
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO pim_attribute_sets (org_id, store_id, taxonomy_node_id, name)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [orgId, storeId, taxonomyNodeId ?? null, name.trim()],
  );
  return normalizeSet(row);
}

export async function transitionAttributeSet(client, orgId, setId, to) {
  requireId(orgId, "orgId");
  if (!["draft", "active", "archived"].includes(to)) {
    throw pimError("invalid_status", `status must be one of: draft, active, archived`);
  }
  await loadAttributeSet(client, orgId, setId);
  await walkMachine(client, "pim_attribute_sets", "pim_attribute_sets", setId, to);
  const { rows: [row] } = await client.query(
    "SELECT * FROM pim_attribute_sets WHERE id = $1",
    [setId],
  );
  return normalizeSet(row);
}

export async function listAttributeSets(client, orgId, storeId) {
  requireId(orgId, "orgId");
  await loadStore(client, orgId, storeId);
  const { rows } = await client.query(
    `SELECT * FROM pim_attribute_sets WHERE org_id = $1 AND store_id = $2 ORDER BY created_at`,
    [orgId, storeId],
  );
  return rows.map(normalizeSet);
}

// ---- Attributes ----

export async function createAttribute(client, orgId, { storeId, attributeSetId, key, label, valueType, enumOptions = null, required = false }) {
  requireId(orgId, "orgId");
  await loadStore(client, orgId, storeId);
  const set = await loadAttributeSet(client, orgId, attributeSetId, storeId);
  void set;
  if (typeof key !== "string" || !KEY_RE.test(key)) {
    throw pimError("invalid_attribute_key", "key must match ^[a-z][a-z0-9_]{0,63}$");
  }
  if (typeof label !== "string" || label.trim() === "" || label.trim().length > 200) {
    throw pimError("invalid_arg", "label must be a non-blank string of at most 200 characters");
  }
  if (!VALUE_TYPES.includes(valueType)) {
    throw pimError("invalid_value_type", `value_type must be one of: ${VALUE_TYPES.join(", ")}`);
  }
  let storedEnumOptions = null;
  if (valueType === "enum") {
    if (!Array.isArray(enumOptions) || enumOptions.length === 0) {
      throw pimError("invalid_enum_options", "enum attributes require a non-empty enum_options array");
    }
    for (const option of enumOptions) {
      if (typeof option !== "string" || option.trim() === "") {
        throw pimError("invalid_enum_options", "enum_options must be non-blank strings");
      }
    }
    if (new Set(enumOptions).size !== enumOptions.length) {
      throw pimError("invalid_enum_options", "enum_options must not contain duplicates");
    }
    storedEnumOptions = enumOptions;
  } else if (enumOptions !== null && enumOptions !== undefined) {
    throw pimError("invalid_enum_options", `enum_options is only allowed for enum attributes, not ${valueType}`);
  }
  if (typeof required !== "boolean") {
    throw pimError("invalid_arg", "required must be a boolean");
  }
  try {
    const { rows: [row] } = await client.query(
      `INSERT INTO pim_attributes (org_id, store_id, attribute_set_id, key, label, value_type, enum_options, required)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8) RETURNING *`,
      [orgId, storeId, attributeSetId, key, label.trim(), valueType, storedEnumOptions === null ? null : JSON.stringify(storedEnumOptions), required],
    );
    return normalizeAttribute(row);
  } catch (err) {
    if (err.code === "23505") {
      throw pimError("duplicate_attribute_key", `attribute key ${key} already exists in this set for this store`);
    }
    throw err;
  }
}

export async function listAttributes(client, orgId, attributeSetId) {
  requireId(orgId, "orgId");
  const set = await loadAttributeSet(client, orgId, attributeSetId);
  const { rows } = await client.query(
    `SELECT * FROM pim_attributes WHERE org_id = $1 AND attribute_set_id = $2 ORDER BY created_at`,
    [orgId, set.id],
  );
  return rows.map(normalizeAttribute);
}

// ---- Values ----

async function upsertAttributeValue(client, orgId, storeId, productId, variantId, attribute, value) {
  validateAttributeValue(attribute, value);
  const valueJson = JSON.stringify(value);
  if (variantId === null || variantId === undefined) {
    const { rows: [row] } = await client.query(
      `INSERT INTO pim_attribute_values (org_id, store_id, product_id, variant_id, attribute_id, value)
       VALUES ($1, $2, $3, NULL, $4, $5::jsonb)
       ON CONFLICT (org_id, product_id, attribute_id) WHERE variant_id IS NULL
       DO UPDATE SET value = EXCLUDED.value, updated_at = now()
       RETURNING *`,
      [orgId, storeId, productId, attribute.id, valueJson],
    );
    return normalizeValue(row);
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO pim_attribute_values (org_id, store_id, product_id, variant_id, attribute_id, value)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     ON CONFLICT (org_id, product_id, variant_id, attribute_id) WHERE variant_id IS NOT NULL
     DO UPDATE SET value = EXCLUDED.value, updated_at = now()
     RETURNING *`,
    [orgId, storeId, productId, variantId, attribute.id, valueJson],
  );
  return normalizeValue(row);
}

export async function setAttributeValue(client, orgId, { storeId, productId, variantId = null, attributeId, value }) {
  requireId(orgId, "orgId");
  await loadStore(client, orgId, storeId);
  const product = await loadProduct(client, orgId, productId, storeId);
  if (variantId !== null && variantId !== undefined) {
    await loadVariant(client, orgId, product.id, variantId);
  }
  const attribute = await loadAttribute(client, orgId, attributeId, storeId);
  return upsertAttributeValue(client, orgId, storeId, product.id, variantId ?? null, attribute, value);
}

export async function getProductAttributes(client, orgId, productId) {
  requireId(orgId, "orgId");
  const product = await loadProduct(client, orgId, productId);
  const { rows } = await client.query(
    `SELECT v.id AS value_id, v.product_id, v.variant_id, v.attribute_id, v.value,
            a.key, a.label, a.value_type, a.enum_options, a.required, a.store_id
     FROM pim_attribute_values v
     JOIN pim_attributes a ON a.id = v.attribute_id
     WHERE v.org_id = $1 AND v.product_id = $2
     ORDER BY a.key, v.variant_id NULLS FIRST, v.created_at`,
    [orgId, product.id],
  );
  return rows.map((row) => ({
    valueId: row.value_id,
    productId: row.product_id,
    variantId: row.variant_id ?? null,
    attributeId: row.attribute_id,
    key: row.key,
    label: row.label,
    valueType: row.value_type,
    enumOptions: row.enum_options ?? null,
    required: row.required,
    value: row.value,
  }));
}

export async function deleteAttributeValue(client, orgId, { productId, variantId = null, attributeId }) {
  requireId(orgId, "orgId");
  const product = await loadProduct(client, orgId, productId);
  const attribute = await loadAttribute(client, orgId, attributeId, product.store_id);
  const params = [orgId, product.id, attribute.id];
  let variantClause = "v.variant_id IS NULL";
  if (variantId !== null && variantId !== undefined) {
    await loadVariant(client, orgId, product.id, variantId);
    params.push(variantId);
    variantClause = `v.variant_id = $${params.length}`;
  }
  const { rows: [row] } = await client.query(
    `DELETE FROM pim_attribute_values v
     WHERE v.org_id = $1 AND v.product_id = $2 AND v.attribute_id = $3 AND ${variantClause}
     RETURNING *`,
    params,
  );
  if (!row) throw pimError("attribute_value_not_found", `no value for attribute ${attributeId} on product ${productId} in this org`);
  return normalizeValue(row);
}

// ---- Enrichment ----

// Derive suggestions ONLY from existing structured rows. Each
// suggestion carries a named basis; nothing is guessed from free
// text. Attributes that already have a product-level value are
// skipped (there is nothing to suggest), and a candidate whose
// value fails the attribute's type check is dropped, never forced.
export async function suggestAttributeValues(client, orgId, { storeId, productId }) {
  requireId(orgId, "orgId");
  await loadStore(client, orgId, storeId);
  const product = await loadProduct(client, orgId, productId, storeId);

  // Candidates keyed by normalized attribute key: { value, basis }.
  const candidates = new Map();
  const offer = (key, value, basis) => {
    if (typeof key !== "string" || !KEY_RE.test(key)) return;
    if (value === null || value === undefined) return;
    if (!candidates.has(key)) candidates.set(key, { value, basis });
  };

  // Variant option values: only when every variant agrees on one
  // distinct value for the option (an option with several values
  // is ambiguous — suggest nothing rather than pick one).
  const { rows: optionRows } = await client.query(
    `SELECT lower(o.name) AS opt_name, ov.value AS opt_value
     FROM product_options o
     JOIN product_option_values ov ON ov.option_id = o.id
     JOIN variant_option_values vov ON vov.option_value_id = ov.id
     JOIN product_variants v ON v.id = vov.variant_id
     WHERE o.product_id = $1`,
    [product.id],
  );
  const optionValues = new Map();
  for (const row of optionRows) {
    const key = row.opt_name.trim().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    if (!optionValues.has(key)) optionValues.set(key, new Set());
    optionValues.get(key).add(row.opt_value);
  }
  for (const [key, values] of optionValues) {
    if (values.size === 1) {
      offer(key, [...values][0], `variant_option:${key}`);
    }
  }

  // Size-chart measurements for this product's chart.
  const { rows: chartRows } = await client.query(
    `SELECT r.measurements FROM size_chart_rows r
     JOIN product_size_charts psc ON psc.chart_id = r.chart_id
     WHERE psc.product_id = $1 AND psc.org_id = $2`,
    [product.id, orgId],
  );
  const measurementValues = new Map();
  for (const row of chartRows) {
    const measurements = row.measurements ?? {};
    if (typeof measurements !== "object" || Array.isArray(measurements)) continue;
    for (const [mKey, mValue] of Object.entries(measurements)) {
      if (!measurementValues.has(mKey)) measurementValues.set(mKey, new Set());
      measurementValues.get(mKey).add(JSON.stringify(mValue));
    }
  }
  for (const [mKey, encoded] of measurementValues) {
    if (encoded.size === 1) {
      offer(mKey, JSON.parse([...encoded][0]), `size_chart:${mKey}`);
    }
  }

  // Brand: the product's own brand row.
  if (product.brand_id) {
    const { rows: [brand] } = await client.query(
      "SELECT name FROM brands WHERE id = $1 AND org_id = $2",
      [product.brand_id, orgId],
    );
    if (brand) offer("brand", brand.name, "brand");
  }

  // Collections: only when the product sits in exactly one.
  const { rows: collRows } = await client.query(
    `SELECT c.title FROM collections c
     JOIN collection_products cp ON cp.collection_id = c.id
     WHERE cp.product_id = $1 AND c.org_id = $2 ORDER BY c.created_at`,
    [product.id, orgId],
  );
  if (collRows.length === 1) {
    offer("collection", collRows[0].title, "collection");
  }

  // Translations: a published/approved translation of the product
  // name for a locale maps to the attribute key name_<locale>.
  const { rows: translationRows } = await client.query(
    `SELECT locale, translated_text FROM translations
     WHERE org_id = $1 AND store_id = $2 AND subject_type = 'product'
       AND subject_id = $3 AND field = 'name' AND status IN ('approved', 'published')
     ORDER BY locale`,
    [orgId, storeId, product.id],
  );
  for (const row of translationRows) {
    if (!LOCALE_RE.test(row.locale)) continue;
    offer(`name_${row.locale.toLowerCase()}`, row.translated_text, `translation:name:${row.locale}`);
  }

  // Match candidates against the store's ACTIVE sets only, and
  // skip attributes that already hold a product-level value.
  const { rows: attributes } = await client.query(
    `SELECT a.* FROM pim_attributes a
     JOIN pim_attribute_sets s ON s.id = a.attribute_set_id
     WHERE a.org_id = $1 AND a.store_id = $2 AND s.status = 'active'
     ORDER BY a.key`,
    [orgId, storeId],
  );
  const { rows: existing } = await client.query(
    `SELECT attribute_id FROM pim_attribute_values
     WHERE org_id = $1 AND product_id = $2 AND variant_id IS NULL`,
    [orgId, product.id],
  );
  const valued = new Set(existing.map((r) => r.attribute_id));
  const suggestions = [];
  for (const attribute of attributes) {
    if (valued.has(attribute.id)) continue;
    const candidate = candidates.get(attribute.key);
    if (!candidate) continue;
    try {
      validateAttributeValue(attribute, candidate.value);
    } catch {
      continue; // A candidate that fails the type check is dropped.
    }
    suggestions.push({
      attributeId: attribute.id,
      key: attribute.key,
      label: attribute.label,
      valueType: attribute.value_type,
      suggestedValue: candidate.value,
      basis: candidate.basis,
    });
  }
  return suggestions;
}

export async function draftEnrichment(client, orgId, { storeId, productId, attributeId, draftedValue, source }) {
  requireId(orgId, "orgId");
  await loadStore(client, orgId, storeId);
  const product = await loadProduct(client, orgId, productId, storeId);
  const attribute = await loadAttribute(client, orgId, attributeId, storeId);
  if (!ENRICHMENT_SOURCES.includes(source)) {
    throw pimError("invalid_source", `source must be one of: ${ENRICHMENT_SOURCES.join(", ")}`);
  }
  validateAttributeValue(attribute, draftedValue);
  const { rows: [row] } = await client.query(
    `INSERT INTO pim_enrichments (org_id, store_id, product_id, attribute_id, drafted_value, source)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING *`,
    [orgId, storeId, product.id, attribute.id, JSON.stringify(draftedValue), source],
  );
  return normalizeEnrichment(row);
}

async function loadEnrichment(client, orgId, enrichmentId) {
  requireUuid(enrichmentId, "invalid_arg", "enrichmentId");
  const { rows: [row] } = await client.query(
    "SELECT * FROM pim_enrichments WHERE id = $1 AND org_id = $2",
    [enrichmentId, orgId],
  );
  if (!row) throw pimError("enrichment_not_found", `no enrichment ${enrichmentId} in this org`);
  return row;
}

async function refreshEnrichment(client, enrichmentId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM pim_enrichments WHERE id = $1",
    [enrichmentId],
  );
  return normalizeEnrichment(row);
}

export async function approveEnrichment(client, orgId, enrichmentId, { reviewedBy = null } = {}) {
  requireId(orgId, "orgId");
  const enrichment = await loadEnrichment(client, orgId, enrichmentId);
  if (reviewedBy !== null && reviewedBy !== undefined) {
    await client.query(
      "UPDATE pim_enrichments SET reviewed_by = $1 WHERE id = $2",
      [String(reviewedBy), enrichment.id],
    );
  }
  await walkMachine(client, "pim_enrichments", "pim_enrichments", enrichment.id, "approved");
  return refreshEnrichment(client, enrichment.id);
}

export async function rejectEnrichment(client, orgId, enrichmentId, { reviewedBy = null } = {}) {
  requireId(orgId, "orgId");
  const enrichment = await loadEnrichment(client, orgId, enrichmentId);
  if (reviewedBy !== null && reviewedBy !== undefined) {
    await client.query(
      "UPDATE pim_enrichments SET reviewed_by = $1 WHERE id = $2",
      [String(reviewedBy), enrichment.id],
    );
  }
  await walkMachine(client, "pim_enrichments", "pim_enrichments", enrichment.id, "rejected");
  return refreshEnrichment(client, enrichment.id);
}

// Apply writes the pim_attribute_values row. Only an approved
// enrichment can be applied — walkMachine enforces approved ->
// applied, so a draft (or a rejected one) can never land.
export async function applyEnrichment(client, orgId, enrichmentId) {
  requireId(orgId, "orgId");
  const enrichment = await loadEnrichment(client, orgId, enrichmentId);
  const attribute = await loadAttribute(client, orgId, enrichment.attribute_id, enrichment.store_id);
  const value = await upsertAttributeValue(
    client, orgId, enrichment.store_id, enrichment.product_id, null, attribute, enrichment.drafted_value,
  );
  await walkMachine(client, "pim_enrichments", "pim_enrichments", enrichment.id, "applied");
  return { enrichment: await refreshEnrichment(client, enrichment.id), value };
}

// ---- Bulk edit ----

// Validate one bulk-edit row up front. Any failure refuses the
// whole edit — createBulkEdit validates every row before inserting
// anything, and applyBulkEdit re-validates before writing.
async function validateBulkEditRow(client, orgId, storeId, row, index) {
  const label = `rows[${index}]`;
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    throw pimError("invalid_bulk_edit_rows", `${label} must be an object {productId, variantId, attributeId, value}`);
  }
  const { productId, variantId = null, attributeId, value } = row;
  const product = await loadProduct(client, orgId, productId, storeId);
  if (variantId !== null && variantId !== undefined) {
    await loadVariant(client, orgId, product.id, variantId);
  }
  const attribute = await loadAttribute(client, orgId, attributeId, storeId);
  try {
    validateAttributeValue(attribute, value);
  } catch (err) {
    if (err.code === "invalid_attribute_value") {
      throw pimError("invalid_attribute_value", `${label}: ${err.message}`);
    }
    throw err;
  }
  return {
    productId: product.id,
    variantId: variantId ?? null,
    attributeId: attribute.id,
    value,
  };
}

export async function createBulkEdit(client, orgId, { storeId, rows }) {
  requireId(orgId, "orgId");
  await loadStore(client, orgId, storeId);
  if (!Array.isArray(rows) || rows.length === 0) {
    throw pimError("invalid_bulk_edit_rows", "rows must be a non-empty array");
  }
  const validated = [];
  for (let i = 0; i < rows.length; i++) {
    validated.push(await validateBulkEditRow(client, orgId, storeId, rows[i], i));
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO pim_bulk_edits (org_id, store_id, rows) VALUES ($1, $2, $3::jsonb) RETURNING *`,
    [orgId, storeId, JSON.stringify(validated)],
  );
  return normalizeBulkEdit(row);
}

async function loadBulkEdit(client, orgId, bulkEditId) {
  requireUuid(bulkEditId, "invalid_arg", "bulkEditId");
  const { rows: [row] } = await client.query(
    "SELECT * FROM pim_bulk_edits WHERE id = $1 AND org_id = $2",
    [bulkEditId, orgId],
  );
  if (!row) throw pimError("bulk_edit_not_found", `no bulk edit ${bulkEditId} in this org`);
  return row;
}

export async function applyBulkEdit(client, orgId, bulkEditId, { appliedBy = null } = {}) {
  requireId(orgId, "orgId");
  const bulkEdit = await loadBulkEdit(client, orgId, bulkEditId);
  if (bulkEdit.status !== "draft") {
    throw pimError("invalid_transition", `bulk edit cannot move from ${bulkEdit.status} to applied`);
  }
  // Re-validate every row before writing any of them.
  const validated = [];
  for (let i = 0; i < bulkEdit.rows.length; i++) {
    validated.push(await validateBulkEditRow(client, orgId, bulkEdit.store_id, bulkEdit.rows[i], i));
  }
  for (const row of validated) {
    const attribute = await loadAttribute(client, orgId, row.attributeId, bulkEdit.store_id);
    await upsertAttributeValue(client, orgId, bulkEdit.store_id, row.productId, row.variantId, attribute, row.value);
  }
  await walkMachine(client, "pim_bulk_edits", "pim_bulk_edits", bulkEdit.id, "applied");
  if (appliedBy !== null && appliedBy !== undefined) {
    await client.query(
      "UPDATE pim_bulk_edits SET applied_by = $1 WHERE id = $2",
      [String(appliedBy), bulkEdit.id],
    );
  }
  const { rows: [refreshed] } = await client.query(
    "SELECT * FROM pim_bulk_edits WHERE id = $1",
    [bulkEdit.id],
  );
  return normalizeBulkEdit(refreshed);
}

export async function cancelBulkEdit(client, orgId, bulkEditId) {
  requireId(orgId, "orgId");
  const bulkEdit = await loadBulkEdit(client, orgId, bulkEditId);
  await walkMachine(client, "pim_bulk_edits", "pim_bulk_edits", bulkEdit.id, "cancelled");
  const { rows: [row] } = await client.query(
    "SELECT * FROM pim_bulk_edits WHERE id = $1",
    [bulkEdit.id],
  );
  return normalizeBulkEdit(row);
}

// ---- Channel mappings ----

export async function setChannelMapping(client, orgId, { storeId, channel, mappings }) {
  requireId(orgId, "orgId");
  await loadStore(client, orgId, storeId);
  if (!CHANNELS.includes(channel)) {
    throw pimError("invalid_channel", `channel must be one of: ${CHANNELS.join(", ")}`);
  }
  if (!mappings || typeof mappings !== "object" || Array.isArray(mappings)) {
    throw pimError("invalid_channel_mapping", "mappings must be an object {attributeKey: channelField}");
  }
  const { rows: attributes } = await client.query(
    "SELECT key FROM pim_attributes WHERE org_id = $1 AND store_id = $2",
    [orgId, storeId],
  );
  const knownKeys = new Set(attributes.map((a) => a.key));
  for (const [key, field] of Object.entries(mappings)) {
    if (!knownKeys.has(key)) {
      throw pimError("unknown_attribute_key", `no attribute with key ${key} in this store`);
    }
    if (typeof field !== "string" || field.trim() === "") {
      throw pimError("invalid_channel_mapping", `channel field for attribute ${key} must be a non-blank string`);
    }
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO pim_channel_mappings (org_id, store_id, channel, mappings)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (org_id, store_id, channel)
     DO UPDATE SET mappings = EXCLUDED.mappings, updated_at = now()
     RETURNING *`,
    [orgId, storeId, channel, JSON.stringify(mappings)],
  );
  return normalizeChannelMapping(row);
}

export async function getChannelMapping(client, orgId, { storeId, channel }) {
  requireId(orgId, "orgId");
  await loadStore(client, orgId, storeId);
  if (!CHANNELS.includes(channel)) {
    throw pimError("invalid_channel", `channel must be one of: ${CHANNELS.join(", ")}`);
  }
  const { rows: [row] } = await client.query(
    `SELECT * FROM pim_channel_mappings WHERE org_id = $1 AND store_id = $2 AND channel = $3`,
    [orgId, storeId, channel],
  );
  if (!row) throw pimError("channel_mapping_not_found", `no channel mapping for ${channel} in this store`);
  return normalizeChannelMapping(row);
}
