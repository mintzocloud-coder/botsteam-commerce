// Real-Postgres tests for the Wave 0067 (Builder B) PIM
// vertical templates engine: seeding, template application
// into real PIM attribute sets, product validation, and the
// POD artwork workflow (submit / approve / proof /
// personalisation) through pim enrichments.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_67b
import test from "node:test";
import assert from "node:assert/strict";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  seedVerticalTemplates,
  getVerticalTemplate,
  listVerticalTemplates,
  applyVerticalTemplate,
  validateProductAgainstTemplate,
  submitArtwork,
  approveArtwork,
  recordProof,
  setPersonalizationPreview,
  getPodArtwork,
  getPodProductionInfo,
  applyArtworkEnrichment,
  VERTICAL_TEMPLATE_DEFINITIONS,
} from "./pim-verticals.mjs";
import { listAttributes, setAttributeValue, applyEnrichment } from "./pim.mjs";

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

async function seedStore(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, `${slug}-org`, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { brand, store };
  });
}

async function seedProduct(orgId, storeId, brandId, slug) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [storeId, brandId, `${slug}-widget`, `${slug} Widget`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-SKU`, 1999],
    );
    return { product, variant };
  });
}

test("pim verticals: migration 0067 table exists and state total is 825", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(rows[0].n, 825);
  const { rows: tables } = await ctx.app.query(
    "SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'pim_vertical_templates' GROUP BY table_name",
  );
  assert.equal(tables.length, 1);
});

test("pim verticals: seeding inserts all three definitions and is idempotent", { skip: !hasDb && skipReason }, async () => {
  const orgId = "11111111-1111-4111-8111-111111111111";
  await seedStore(orgId, "vert-seed");
  const seeded = await runAsOrg(orgId, (c) => seedVerticalTemplates(c, orgId));
  assert.deepEqual(seeded.map((t) => t.vertical), ["pod", "home_appliance", "apparel"]);
  const pod = await runAsOrg(orgId, (c) => getVerticalTemplate(c, orgId, "pod"));
  assert.deepEqual(pod.setDefinition.attributes.map((a) => a.key), [
    "print_area", "garment_type", "ink_type", "mockup_image",
    "artwork_approval_required", "artwork_provenance",
    "personalization_preview", "personalization_text",
  ]);
  assert.equal(pod.setDefinition.productionLeadTimeDays, 7);
  assert.equal(pod.setDefinition.cancellation.cancellableUntil, "artwork_approved");
  const appliance = await runAsOrg(orgId, (c) => getVerticalTemplate(c, orgId, "home_appliance"));
  assert.deepEqual(appliance.setDefinition.attributes.map((a) => a.key), [
    "power_watts", "voltage", "capacity", "energy_rating", "warranty_months",
  ]);
  assert.equal(appliance.setDefinition.productionLeadTimeDays, null);
  const apparel = await runAsOrg(orgId, (c) => getVerticalTemplate(c, orgId, "apparel"));
  assert.deepEqual(apparel.setDefinition.attributes.map((a) => a.key), ["color", "size", "material", "care_instructions"]);
  const reseeded = await runAsOrg(orgId, (c) => seedVerticalTemplates(c, orgId));
  assert.equal(reseeded.length, 3);
  assert.equal((await runAsOrg(orgId, (c) => listVerticalTemplates(c, orgId))).length, 3);
  await assert.rejects(
    runAsOrg("22222222-2222-4222-8222-222222222222", (c) => getVerticalTemplate(c, "22222222-2222-4222-8222-222222222222", "pod")),
    (err) => err.code === "vertical_template_not_seeded",
  );
  assert.deepEqual(Object.keys(VERTICAL_TEMPLATE_DEFINITIONS).sort(), ["apparel", "home_appliance", "pod"]);
});

test("pim verticals: applying a template creates a real active PIM set; re-apply is a no-op", { skip: !hasDb && skipReason }, async () => {
  const orgId = "33333333-3333-4333-8333-333333333333";
  const { store } = await seedStore(orgId, "vert-a");
  await runAsOrg(orgId, (c) => seedVerticalTemplates(c, orgId));
  const applied = await runAsOrg(orgId, (c) => applyVerticalTemplate(c, orgId, store.id, "home_appliance"));
  assert.equal(applied.set.status, "active");
  assert.equal(applied.alreadyApplied, false);
  assert.deepEqual(applied.attributes.map((a) => a.key), ["power_watts", "voltage", "capacity", "energy_rating", "warranty_months"]);
  assert.equal(applied.attributes.find((a) => a.key === "voltage").valueType, "enum");
  assert.deepEqual(applied.attributes.find((a) => a.key === "voltage").enumOptions, ["110", "220", "230", "110_220"]);
  const again = await runAsOrg(orgId, (c) => applyVerticalTemplate(c, orgId, store.id, "home_appliance"));
  assert.equal(again.alreadyApplied, true);
  assert.equal(again.set.id, applied.set.id);
  assert.equal(again.attributes.length, 5);
  const apparel = await runAsOrg(orgId, (c) => applyVerticalTemplate(c, orgId, store.id, "apparel"));
  assert.equal(apparel.attributes.length, 4);
  await assert.rejects(
    runAsOrg(orgId, (c) => applyVerticalTemplate(c, orgId, store.id, "not_a_vertical")),
    (err) => err.code === "invalid_vertical",
  );
});

test("pim verticals: product validation names missing required attributes, then passes", { skip: !hasDb && skipReason }, async () => {
  const orgId = "44444444-4444-4444-8444-444444444444";
  const { brand, store } = await seedStore(orgId, "vert-b");
  await runAsOrg(orgId, (c) => seedVerticalTemplates(c, orgId));
  const { product } = await seedProduct(orgId, store.id, brand.id, "vert-b-kettle");
  const before = await runAsOrg(orgId, (c) => validateProductAgainstTemplate(c, orgId, store.id, product.id, "home_appliance"));
  assert.equal(before.valid, false);
  assert.equal(before.reason, "vertical_template_not_applied");
  assert.deepEqual(before.missing, ["power_watts", "voltage", "warranty_months"]);
  await runAsOrg(orgId, (c) => applyVerticalTemplate(c, orgId, store.id, "home_appliance"));
  const missing = await runAsOrg(orgId, (c) => validateProductAgainstTemplate(c, orgId, store.id, product.id, "home_appliance"));
  assert.equal(missing.valid, false);
  assert.deepEqual(missing.missing, ["power_watts", "voltage", "warranty_months"]);
  const attrs = await runAsOrg(orgId, async (c) => {
    const applied = await applyVerticalTemplate(c, orgId, store.id, "home_appliance");
    return applied.attributes;
  });
  const byKey = Object.fromEntries(attrs.map((a) => [a.key, a.id]));
  await runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: byKey.power_watts, value: 1500 }));
  await runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: byKey.voltage, value: "230" }));
  await runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: byKey.warranty_months, value: 24 }));
  const valid = await runAsOrg(orgId, (c) => validateProductAgainstTemplate(c, orgId, store.id, product.id, "home_appliance"));
  assert.equal(valid.valid, true);
  assert.deepEqual(valid.missing, []);
  assert.deepEqual(valid.invalid, []);
  await assert.rejects(
    runAsOrg(orgId, (c) => setAttributeValue(c, orgId, { storeId: store.id, productId: product.id, attributeId: byKey.voltage, value: "999" })),
    (err) => err.code === "invalid_attribute_value",
  );
});

test("pim verticals: POD artwork submit -> approve -> apply publishes mockup + provenance", { skip: !hasDb && skipReason }, async () => {
  const orgId = "55555555-5555-4555-8555-555555555555";
  const { brand, store } = await seedStore(orgId, "vert-c");
  await runAsOrg(orgId, (c) => seedVerticalTemplates(c, orgId));
  const { product } = await seedProduct(orgId, store.id, brand.id, "vert-c-tee");
  await assert.rejects(
    runAsOrg(orgId, (c) => submitArtwork(c, orgId, {
      storeId: store.id, productId: product.id, artworkUrl: "https://example.com/art.png",
    })),
    (err) => err.code === "vertical_template_not_applied",
  );
  await runAsOrg(orgId, (c) => applyVerticalTemplate(c, orgId, store.id, "pod"));
  await assert.rejects(
    runAsOrg(orgId, (c) => approveArtwork(c, orgId, { storeId: store.id, productId: product.id, reviewedBy: "owner" })),
    (err) => err.code === "pod_artwork_not_found",
  );
  const submitted = await runAsOrg(orgId, (c) => submitArtwork(c, orgId, {
    storeId: store.id, productId: product.id,
    artworkUrl: "https://example.com/art.png",
    submittedBy: "artist@example.com",
    proof: { method: "upload", ref: "art-123", note: "original vector" },
  }));
  assert.equal(submitted.kind, "pod_artwork");
  assert.equal(submitted.artworkUrl, "https://example.com/art.png");
  assert.equal(submitted.status, "draft");
  assert.notEqual(submitted.enrichmentId, null);
  assert.notEqual(submitted.provenanceEnrichmentId, null);
  const approved = await runAsOrg(orgId, (c) => approveArtwork(c, orgId, { storeId: store.id, productId: product.id, reviewedBy: "owner" }));
  assert.equal(approved.length, 2);
  assert.ok(approved.every((e) => e.status === "approved"));
  const infoBeforeApply = await runAsOrg(orgId, (c) => getPodProductionInfo(c, orgId, store.id, product.id));
  assert.equal(infoBeforeApply.productionLeadTimeDays, 7);
  assert.equal(infoBeforeApply.cancellation.cancellableUntil, "artwork_approved");
  assert.equal(infoBeforeApply.artworkApproved, true);
  assert.equal(infoBeforeApply.artworkApplied, false);
  for (const enrichment of approved) {
    await runAsOrg(orgId, (c) => applyArtworkEnrichment(c, orgId, enrichment.id));
  }
  const artwork = await runAsOrg(orgId, (c) => getPodArtwork(c, orgId, store.id, product.id));
  assert.equal(artwork.artworkApplied, true);
  const mockupValue = artwork.values.find((v) => v.key === "mockup_image");
  assert.equal(mockupValue.value, "https://example.com/art.png");
  const provenanceValue = JSON.parse(artwork.values.find((v) => v.key === "artwork_provenance").value);
  assert.equal(provenanceValue.kind, "pod_artwork");
  assert.equal(provenanceValue.proof.ref, "art-123");
  assert.equal(provenanceValue.artworkUrl, "https://example.com/art.png");
});

test("pim verticals: recordProof and personalisation preview draft enrichments; text capped at 30 chars", { skip: !hasDb && skipReason }, async () => {
  const orgId = "66666666-6666-4666-8666-666666666666";
  const { brand, store } = await seedStore(orgId, "vert-d");
  await runAsOrg(orgId, (c) => seedVerticalTemplates(c, orgId));
  await runAsOrg(orgId, (c) => applyVerticalTemplate(c, orgId, store.id, "pod"));
  const { product } = await seedProduct(orgId, store.id, brand.id, "vert-d-mug");
  const proof = await runAsOrg(orgId, (c) => recordProof(c, orgId, {
    storeId: store.id, productId: product.id,
    proof: { method: "email", ref: "proof-9" }, recordedBy: "owner",
  }));
  assert.equal(proof.kind, "pod_artwork");
  assert.equal(proof.enrichment.status, "draft");
  const preview = await runAsOrg(orgId, (c) => setPersonalizationPreview(c, orgId, {
    storeId: store.id, productId: product.id,
    previewUrl: "https://example.com/preview.png", personalizationText: "Happy Birthday",
  }));
  assert.equal(preview.previewUrl, "https://example.com/preview.png");
  assert.equal(preview.personalizationText, "Happy Birthday");
  assert.notEqual(preview.textEnrichment, null);
  await assert.rejects(
    runAsOrg(orgId, (c) => setPersonalizationPreview(c, orgId, {
      storeId: store.id, productId: product.id,
      previewUrl: "https://example.com/preview.png",
      personalizationText: "this personalisation text is far too long for the template",
    })),
    (err) => err.issues?.[0]?.path?.includes("personalizationText"),
  );
  const artwork = await runAsOrg(orgId, (c) => getPodArtwork(c, orgId, store.id, product.id));
  assert.equal(artwork.artworkApproved, false);
  assert.equal(artwork.latestMockupStatus, null);
  assert.equal(artwork.enrichments.length, 3);
});
