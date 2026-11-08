// pim-verticals.mjs — Wave 0067 (Builder B): PIM vertical
// templates — POD, home appliance, apparel (Blueprint §42/§60).
//
// pim_vertical_templates holds one seeded definition per
// vertical (UNIQUE org/vertical). applyVerticalTemplate
// materialises a definition into the Wave 0064 PIM engine:
// it creates the corresponding pim_attribute_sets +
// pim_attributes (via createAttributeSet / createAttribute /
// transitionAttributeSet in pim.mjs) and activates the set.
// Typed attributes and their validation are NEVER reimplemented
// here — the PIM engine owns them.
//
// POD workflow reuses pim enrichments (draft -> approved ->
// applied) with kind 'pod_artwork': the artwork URL is drafted
// on the pod set's mockup_image attribute, and the provenance /
// proof payload ({kind:'pod_artwork', artworkUrl, proof,
// submittedBy, submittedAt}) is drafted as JSON text on the
// artwork_provenance attribute — no new tables. Production
// lead time + cancellation rules come from the template
// definition and are surfaced by getPodProductionInfo (the PDP
// helper) and the admin verticals page.
//
// Conventions: functions take (client, orgId, ...) first, NEVER
// BEGIN/COMMIT, Zod-validate inputs, errors are Error objects
// with a `.code` property. Money is never carried here.
// Unknowns stay null with a named reason, never guessed.
// Permission (rbac.mjs): "pim.manage" — enforced by admin
// routes, not by this engine.

import { z } from "zod";
import {
  createAttributeSet,
  transitionAttributeSet,
  listAttributeSets,
  createAttribute,
  listAttributes,
  draftEnrichment,
  approveEnrichment,
  applyEnrichment,
  validateAttributeValue,
  getProductAttributes,
} from "./pim.mjs";

export const PIM_VERTICALS = ["pod", "home_appliance", "apparel"];
export const PIM_VERTICAL_PERMISSION = "pim.manage";

function verticalError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function attr(key, label, valueType, { enumOptions = null, required = false } = {}) {
  return { key, label, valueType, enumOptions, required };
}

// The three seeded definitions. Attribute keys satisfy the PIM
// key rule ^[a-z][a-z0-9_]{0,63}$; enum attributes carry
// non-empty options; no other type carries enum_options.
export const VERTICAL_TEMPLATE_DEFINITIONS = Object.freeze({
  pod: Object.freeze({
    name: "POD attributes",
    description: "Print-on-demand: print area, garment, ink, mockup, artwork approval and personalisation.",
    attributes: [
      attr("print_area", "Print area", "enum", { enumOptions: ["front", "back", "front_and_back", "all_over"], required: true }),
      attr("garment_type", "Garment type", "enum", { enumOptions: ["t_shirt", "hoodie", "mug", "tote_bag", "poster"], required: true }),
      attr("ink_type", "Ink type", "enum", { enumOptions: ["water_based", "plastisol", "dtg"], required: false }),
      attr("mockup_image", "Mockup image URL", "text", { required: false }),
      attr("artwork_approval_required", "Artwork approval required", "boolean", { required: true }),
      attr("artwork_provenance", "Artwork provenance (JSON)", "text", { required: false }),
      attr("personalization_preview", "Personalisation preview URL", "text", { required: false }),
      attr("personalization_text", "Personalisation text", "text", { required: false }),
    ],
    productionLeadTimeDays: 7,
    cancellation: {
      cancellableUntil: "artwork_approved",
      note: "A POD order can be cancelled until its artwork is approved; after approval the print run is committed and the order can no longer be cancelled.",
    },
    personalization: { allowed: true, maxChars: 30 },
  }),
  home_appliance: Object.freeze({
    name: "Home appliance attributes",
    description: "Home appliances: power, voltage, capacity, energy rating and warranty.",
    attributes: [
      attr("power_watts", "Power (watts)", "number", { required: true }),
      attr("voltage", "Voltage", "enum", { enumOptions: ["110", "220", "230", "110_220"], required: true }),
      attr("capacity", "Capacity", "text", { required: false }),
      attr("energy_rating", "Energy rating", "enum", { enumOptions: ["A+++", "A++", "A+", "A", "B", "C"], required: false }),
      attr("warranty_months", "Warranty (months)", "number", { required: true }),
    ],
    productionLeadTimeDays: null,
    productionLeadTimeReason: "no production lead time — stocked appliance, not made to order",
    cancellation: {
      cancellableUntil: "dispatch",
      note: "A home-appliance order can be cancelled until it is dispatched.",
    },
    personalization: { allowed: false, maxChars: 0 },
  }),
  apparel: Object.freeze({
    name: "Apparel attributes",
    description: "Apparel: the existing generic set — colour, size, material and care instructions.",
    attributes: [
      attr("color", "Colour", "text", { required: true }),
      attr("size", "Size", "enum", { enumOptions: ["XS", "S", "M", "L", "XL", "XXL"], required: true }),
      attr("material", "Material", "text", { required: false }),
      attr("care_instructions", "Care instructions", "text", { required: false }),
    ],
    productionLeadTimeDays: null,
    productionLeadTimeReason: "no production lead time — stocked apparel, not made to order",
    cancellation: {
      cancellableUntil: "dispatch",
      note: "An apparel order can be cancelled until it is dispatched.",
    },
    personalization: { allowed: false, maxChars: 0 },
  }),
});

const proofSchema = z.object({
  method: z.string().trim().min(1).max(100).optional(),
  ref: z.string().trim().min(1).max(500).optional(),
  note: z.string().max(1000).optional(),
});

const submitArtworkSchema = z.object({
  storeId: z.string().uuid(),
  productId: z.string().uuid(),
  artworkUrl: z.string().url().max(2000),
  submittedBy: z.string().trim().min(1).max(200).nullish(),
  proof: proofSchema.nullish(),
});

const recordProofSchema = z.object({
  storeId: z.string().uuid(),
  productId: z.string().uuid(),
  proof: proofSchema,
  recordedBy: z.string().trim().min(1).max(200).nullish(),
});

const personalizationSchema = z.object({
  storeId: z.string().uuid(),
  productId: z.string().uuid(),
  previewUrl: z.string().url().max(2000),
  personalizationText: z.string().max(30).nullish(),
});

function normalizeTemplate(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    vertical: row.vertical,
    setDefinition: row.set_definition ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function requireVertical(vertical) {
  if (!PIM_VERTICALS.includes(vertical)) {
    throw verticalError("invalid_vertical", `vertical must be one of: ${PIM_VERTICALS.join(", ")}`);
  }
  return vertical;
}

async function loadStore(client, orgId, storeId) {
  const { rows: [store] } = await client.query(
    "SELECT id FROM stores WHERE id = $1 AND org_id = $2",
    [storeId, orgId],
  );
  if (!store) throw verticalError("store_not_found", "no such store in this org");
  return store;
}

async function loadTemplateRow(client, orgId, vertical) {
  requireVertical(vertical);
  const { rows: [row] } = await client.query(
    "SELECT * FROM pim_vertical_templates WHERE org_id = $1 AND vertical = $2",
    [orgId, vertical],
  );
  if (!row) throw verticalError("vertical_template_not_seeded", `no ${vertical} template seeded for this org — run seedVerticalTemplates first`);
  return row;
}

async function findAppliedSet(client, orgId, storeId, vertical) {
  const sets = await listAttributeSets(client, orgId, storeId);
  return sets.find((s) => s.name === VERTICAL_TEMPLATE_DEFINITIONS[vertical].name) ?? null;
}

async function loadAppliedSet(client, orgId, storeId, vertical) {
  const set = await findAppliedSet(client, orgId, storeId, vertical);
  if (!set) throw verticalError("vertical_template_not_applied", `the ${vertical} template has not been applied to this store yet`);
  return set;
}

async function loadPodAttribute(client, orgId, storeId, key) {
  const set = await loadAppliedSet(client, orgId, storeId, "pod");
  const attributes = await listAttributes(client, orgId, set.id);
  const attribute = attributes.find((a) => a.key === key);
  if (!attribute) throw verticalError("pod_attribute_not_found", `the pod template has no attribute '${key}' in this store`);
  return { set, attribute };
}

/** Seed (upsert) the three vertical template definitions for an org. Idempotent. */
export async function seedVerticalTemplates(client, orgId) {
  const seeded = [];
  for (const vertical of PIM_VERTICALS) {
    const definition = VERTICAL_TEMPLATE_DEFINITIONS[vertical];
    const { rows: [row] } = await client.query(
      `INSERT INTO pim_vertical_templates (org_id, vertical, set_definition)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (org_id, vertical) DO UPDATE SET set_definition = EXCLUDED.set_definition, updated_at = now()
       RETURNING *`,
      [orgId, vertical, JSON.stringify(definition)],
    );
    seeded.push(normalizeTemplate(row));
  }
  return seeded;
}

export async function getVerticalTemplate(client, orgId, vertical) {
  return normalizeTemplate(await loadTemplateRow(client, orgId, vertical));
}

export async function listVerticalTemplates(client, orgId) {
  const { rows } = await client.query(
    "SELECT * FROM pim_vertical_templates WHERE org_id = $1 ORDER BY vertical",
    [orgId],
  );
  return rows.map(normalizeTemplate);
}

/**
 * Apply a vertical template to a store: create the attribute
 * set + typed attributes through the Wave 0064 PIM engine and
 * activate the set. Re-applying returns the existing set
 * (alreadyApplied: true) instead of duplicating attributes.
 */
export async function applyVerticalTemplate(client, orgId, storeId, vertical) {
  requireVertical(vertical);
  await loadStore(client, orgId, storeId);
  await loadTemplateRow(client, orgId, vertical);
  const definition = VERTICAL_TEMPLATE_DEFINITIONS[vertical];
  const existing = await findAppliedSet(client, orgId, storeId, vertical);
  if (existing) {
    return {
      set: existing,
      attributes: await listAttributes(client, orgId, existing.id),
      alreadyApplied: true,
    };
  }
  const set = await createAttributeSet(client, orgId, {
    storeId,
    taxonomyNodeId: null,
    name: definition.name,
  });
  const attributes = [];
  for (const def of definition.attributes) {
    attributes.push(await createAttribute(client, orgId, {
      storeId,
      attributeSetId: set.id,
      key: def.key,
      label: def.label,
      valueType: def.valueType,
      enumOptions: def.enumOptions,
      required: def.required,
    }));
  }
  const active = await transitionAttributeSet(client, orgId, set.id, "active");
  return { set: active, attributes, alreadyApplied: false };
}

/**
 * Validate a product against its vertical template: every
 * required attribute must hold a value, and every held value
 * must pass the PIM type check. Missing required keys and
 * invalid values are named; nothing is guessed.
 */
export async function validateProductAgainstTemplate(client, orgId, storeId, productId, vertical) {
  requireVertical(vertical);
  await loadStore(client, orgId, storeId);
  const definition = VERTICAL_TEMPLATE_DEFINITIONS[vertical];
  const set = await findAppliedSet(client, orgId, storeId, vertical);
  if (!set) {
    return {
      vertical,
      valid: false,
      reason: "vertical_template_not_applied",
      missing: definition.attributes.filter((a) => a.required).map((a) => a.key),
      invalid: [],
      present: [],
    };
  }
  const attributes = await listAttributes(client, orgId, set.id);
  const values = await getProductAttributes(client, orgId, productId);
  const byKey = new Map(values.map((v) => [v.key, v]));
  const missing = [];
  const invalid = [];
  const present = [];
  for (const attribute of attributes) {
    const held = byKey.get(attribute.key);
    if (!held) {
      if (attribute.required) missing.push(attribute.key);
      continue;
    }
    present.push(attribute.key);
    try {
      // validateAttributeValue reads the raw row shape
      // (value_type / enum_options); listAttributes returns
      // camelCase, so map it back before calling.
      validateAttributeValue(
        { ...attribute, value_type: attribute.valueType, enum_options: attribute.enumOptions },
        held.value,
      );
    } catch (err) {
      invalid.push({ key: attribute.key, reason: err.message });
    }
  }
  return {
    vertical,
    valid: missing.length === 0 && invalid.length === 0,
    reason: missing.length > 0 ? "required attributes missing" : invalid.length > 0 ? "attribute values invalid" : null,
    missing,
    invalid,
    present,
  };
}

// ---- POD artwork workflow (pim enrichments, kind 'pod_artwork') ----

function podArtworkDescriptor(enrichment, provenanceEnrichment, { artworkUrl, proof, submittedBy }) {
  return {
    kind: "pod_artwork",
    artworkUrl,
    proof: proof ?? null,
    submittedBy: submittedBy ?? null,
    enrichmentId: enrichment.id,
    provenanceEnrichmentId: provenanceEnrichment ? provenanceEnrichment.id : null,
    status: enrichment.status,
  };
}

/**
 * Submit POD artwork: drafts an enrichment on the pod set's
 * mockup_image attribute (drafted value = the artwork URL,
 * source 'manual') and a provenance enrichment on
 * artwork_provenance carrying {kind:'pod_artwork', artworkUrl,
 * proof, submittedBy, submittedAt} as JSON text. Nothing is
 * published until approve + apply.
 */
export async function submitArtwork(client, orgId, input) {
  const parsed = submitArtworkSchema.parse(input ?? {});
  const { storeId, productId, artworkUrl, submittedBy = null, proof = null } = parsed;
  await loadStore(client, orgId, storeId);
  const { attribute: mockupAttr } = await loadPodAttribute(client, orgId, storeId, "mockup_image");
  const { attribute: provenanceAttr } = await loadPodAttribute(client, orgId, storeId, "artwork_provenance");
  const enrichment = await draftEnrichment(client, orgId, {
    storeId,
    productId,
    attributeId: mockupAttr.id,
    draftedValue: artworkUrl,
    source: "manual",
  });
  const provenance = await draftEnrichment(client, orgId, {
    storeId,
    productId,
    attributeId: provenanceAttr.id,
    draftedValue: JSON.stringify({
      kind: "pod_artwork",
      artworkUrl,
      proof: proof ?? null,
      submittedBy: submittedBy ?? null,
      submittedAt: new Date().toISOString(),
    }),
    source: "manual",
  });
  return {
    ...podArtworkDescriptor(enrichment, provenance, { artworkUrl, proof, submittedBy }),
    enrichment,
    provenanceEnrichment: provenance,
  };
}

/**
 * Approve all draft POD artwork enrichments for a product
 * (mockup + provenance + personalisation drafts). Approval is
 * the gate: an unapproved draft never lands on the product.
 * Applying (publishing) is a separate step via the PIM
 * applyEnrichment — approveArtwork returns the approved rows
 * so the caller can apply them.
 */
export async function approveArtwork(client, orgId, { storeId, productId, reviewedBy }) {
  await loadStore(client, orgId, storeId);
  if (typeof reviewedBy !== "string" || reviewedBy.trim() === "") {
    throw verticalError("pod_reviewer_required", "approving POD artwork needs a reviewedBy reviewer");
  }
  const set = await loadAppliedSet(client, orgId, storeId, "pod");
  const attributes = await listAttributes(client, orgId, set.id);
  const attributeIds = new Set(attributes.map((a) => a.id));
  const { rows } = await client.query(
    `SELECT * FROM pim_enrichments
      WHERE org_id = $1 AND store_id = $2 AND product_id = $3 AND status = 'draft'
      ORDER BY created_at ASC`,
    [orgId, storeId, productId],
  );
  const drafts = rows.filter((r) => attributeIds.has(r.attribute_id));
  if (drafts.length === 0) {
    throw verticalError("pod_artwork_not_found", "no draft POD artwork enrichment exists for this product");
  }
  const approved = [];
  for (const draft of drafts) {
    approved.push(await approveEnrichment(client, orgId, draft.id, { reviewedBy }));
  }
  return approved;
}

/**
 * Record (or re-record) proof for POD artwork: drafts a new
 * provenance enrichment carrying {kind:'pod_artwork', proof,
 * recordedBy, recordedAt} as JSON text. The proof is a new
 * draft — it still needs approve + apply before it lands.
 */
export async function recordProof(client, orgId, input) {
  const parsed = recordProofSchema.parse(input ?? {});
  const { storeId, productId, proof, recordedBy = null } = parsed;
  await loadStore(client, orgId, storeId);
  const { attribute } = await loadPodAttribute(client, orgId, storeId, "artwork_provenance");
  const enrichment = await draftEnrichment(client, orgId, {
    storeId,
    productId,
    attributeId: attribute.id,
    draftedValue: JSON.stringify({
      kind: "pod_artwork",
      proof,
      recordedBy: recordedBy ?? null,
      recordedAt: new Date().toISOString(),
    }),
    source: "manual",
  });
  return { kind: "pod_artwork", proof, recordedBy, enrichment };
}

/**
 * Set the personalisation preview for a POD product: drafts an
 * enrichment on personalization_preview (the preview URL) and,
 * when personalisation text is given, one on
 * personalization_text. The text is capped at the template's
 * 30 characters.
 */
export async function setPersonalizationPreview(client, orgId, input) {
  const parsed = personalizationSchema.parse(input ?? {});
  const { storeId, productId, previewUrl, personalizationText = null } = parsed;
  await loadStore(client, orgId, storeId);
  const { attribute: previewAttr } = await loadPodAttribute(client, orgId, storeId, "personalization_preview");
  const preview = await draftEnrichment(client, orgId, {
    storeId,
    productId,
    attributeId: previewAttr.id,
    draftedValue: previewUrl,
    source: "manual",
  });
  let textEnrichment = null;
  if (personalizationText !== null) {
    const { attribute: textAttr } = await loadPodAttribute(client, orgId, storeId, "personalization_text");
    textEnrichment = await draftEnrichment(client, orgId, {
      storeId,
      productId,
      attributeId: textAttr.id,
      draftedValue: personalizationText,
      source: "manual",
    });
  }
  return {
    kind: "pod_artwork",
    previewUrl,
    personalizationText,
    previewEnrichment: preview,
    textEnrichment,
  };
}

/** POD artwork state for a product: its pod enrichments + applied attribute values. */
export async function getPodArtwork(client, orgId, storeId, productId) {
  await loadStore(client, orgId, storeId);
  const set = await loadAppliedSet(client, orgId, storeId, "pod");
  const attributes = await listAttributes(client, orgId, set.id);
  const attributeIds = attributes.map((a) => a.id);
  const { rows: enrichments } = await client.query(
    `SELECT e.*, a.key AS attribute_key FROM pim_enrichments e
       JOIN pim_attributes a ON a.id = e.attribute_id
      WHERE e.org_id = $1 AND e.store_id = $2 AND e.product_id = $3
        AND e.attribute_id = ANY($4::uuid[])
      ORDER BY e.created_at ASC`,
    [orgId, storeId, productId, attributeIds],
  );
  const values = await getProductAttributes(client, orgId, productId);
  const podValues = values.filter((v) => attributeIds.includes(v.attributeId));
  const mockup = enrichments.find((e) => e.attribute_key === "mockup_image");
  return {
    enrichments: enrichments.map((e) => ({
      id: e.id,
      attributeKey: e.attribute_key,
      draftedValue: e.drafted_value,
      source: e.source,
      status: e.status,
      reviewedBy: e.reviewed_by ?? null,
    })),
    values: podValues,
    artworkApproved: enrichments.some((e) => e.attribute_key === "mockup_image" && (e.status === "approved" || e.status === "applied")),
    artworkApplied: enrichments.some((e) => e.attribute_key === "mockup_image" && e.status === "applied"),
    latestMockupStatus: mockup ? mockup.status : null,
  };
}

/**
 * Production + cancellation facts for a POD product, from the
 * template definition — this is what the PDP surfaces for POD
 * products (lead time in days, and the cancellation rule).
 */
export async function getPodProductionInfo(client, orgId, storeId, productId) {
  const template = await getVerticalTemplate(client, orgId, "pod");
  const definition = template.setDefinition;
  const artwork = await getPodArtwork(client, orgId, storeId, productId);
  return {
    vertical: "pod",
    productionLeadTimeDays: definition.productionLeadTimeDays ?? null,
    productionLeadTimeReason: definition.productionLeadTimeDays === null
      ? (definition.productionLeadTimeReason ?? "no production lead time recorded")
      : null,
    cancellation: definition.cancellation ?? null,
    personalization: definition.personalization ?? null,
    artworkApproved: artwork.artworkApproved,
    artworkApplied: artwork.artworkApplied,
  };
}

/** Apply (publish) one approved POD artwork enrichment via the PIM engine. */
export async function applyArtworkEnrichment(client, orgId, enrichmentId) {
  return applyEnrichment(client, orgId, enrichmentId);
}
