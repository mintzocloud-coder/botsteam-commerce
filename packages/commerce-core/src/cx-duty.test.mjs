// Real-Postgres tests for the Wave 0062 duty engine + HS-code /
// country-of-origin import persistence.
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_cx_c node --test packages/commerce-core/src/cx-duty.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { renderCsv } from "./exports.mjs";
import { createImportJob, validateImportJob, commitImportJob } from "./imports.mjs";
import { exportCatalog } from "./imports.mjs";
import {
  getOrSeedDutyRates,
  setDutyRate,
  estimateDuty,
  backfillProductOriginFromImports,
} from "./cx-duty.mjs";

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

async function seedOrgStore(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`],
  );
  return { brandId: brand.id, storeId: store.id };
}

test("duty: seeding is idempotent with the documented rough defaults", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, (c) => seedOrgStore(c, orgId, "duty-seed"));
  const first = await runAsOrg(orgId, (c) => getOrSeedDutyRates(c, orgId));
  assert.equal(first.length, 8, "eight seeded countries");
  const us = first.find((r) => r.countryCode === "US");
  assert.deepEqual([us.dutyRateBps, us.deMinimisMinor, us.source], [0, 80000, "seed_estimate"]);
  const inRate = first.find((r) => r.countryCode === "IN");
  assert.deepEqual([inRate.dutyRateBps, inRate.deMinimisMinor], [1000, null]);
  const second = await runAsOrg(orgId, (c) => getOrSeedDutyRates(c, orgId));
  assert.equal(second.length, 8, "re-seeding inserts nothing twice");
  const manual = await runAsOrg(orgId, (c) => setDutyRate(c, orgId, "GB", { dutyRateBps: 250, deMinimisMinor: 10000 }));
  assert.deepEqual([manual.dutyRateBps, manual.deMinimisMinor, manual.source], [250, 10000, "manual"]);
  const after = await runAsOrg(orgId, (c) => getOrSeedDutyRates(c, orgId));
  assert.equal(after.find((r) => r.countryCode === "GB").dutyRateBps, 250, "a manual set is not overwritten by re-seeding");
  await assert.rejects(
    runAsOrg(orgId, (c) => setDutyRate(c, orgId, "GB", { dutyRateBps: 10001 })),
    (err) => err.code === "invalid_duty_rate",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => setDutyRate(c, orgId, "GB", { dutyRateBps: 100, deMinimisMinor: -1 })),
    (err) => err.code === "invalid_de_minimis",
  );
});

test("duty: estimate math, de minimis, and unknown country / HS code", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await seedOrgStore(c, orgId, "duty-est");
    await getOrSeedDutyRates(c, orgId);
  });
  // IN at 1000 bps: 100000 minor goods -> 10000 minor duty.
  const inDuty = await runAsOrg(orgId, (c) => estimateDuty(c, orgId, { countryCode: "IN", goodsMinor: 100000, currency: "USD", hsCode: "610910" }));
  assert.equal(inDuty.dutyMinor, 10000);
  assert.equal(inDuty.rateBps, 1000);
  assert.equal(inDuty.source, "seed_estimate");
  assert.match(inDuty.note, /estimate only/);
  // US de minimis $800 (80000 minor): 50000 minor goods -> duty 0, below_de_minimis.
  const below = await runAsOrg(orgId, (c) => estimateDuty(c, orgId, { countryCode: "US", goodsMinor: 50000, currency: "USD", hsCode: "610910" }));
  assert.deepEqual([below.dutyMinor, below.note], [0, "below_de_minimis"]);
  // US at/above de minimis with a 0 bps rate -> still 0, but by rate, not by de minimis.
  const atThreshold = await runAsOrg(orgId, (c) => estimateDuty(c, orgId, { countryCode: "US", goodsMinor: 80000, currency: "USD", hsCode: "610910" }));
  assert.equal(atThreshold.dutyMinor, 0);
  assert.notEqual(atThreshold.note, "below_de_minimis");
  // Unknown HS code -> null duty, named reason, never a guess.
  const noHs = await runAsOrg(orgId, (c) => estimateDuty(c, orgId, { countryCode: "IN", goodsMinor: 100000, currency: "USD", hsCode: null }));
  assert.equal(noHs.dutyMinor, null);
  assert.equal(noHs.note, "duty_unknown: no_hs_code");
  // Unknown country -> null duty, named reason.
  const noCountry = await runAsOrg(orgId, (c) => estimateDuty(c, orgId, { countryCode: "ZZ", goodsMinor: 100000, currency: "USD", hsCode: "610910" }));
  assert.equal(noCountry.dutyMinor, null);
  assert.equal(noCountry.note, "duty_unknown: no_duty_rate_for_ZZ");
  // A manual rate is honoured: GB 250 bps with a 10000 de minimis.
  await runAsOrg(orgId, (c) => setDutyRate(c, orgId, "GB", { dutyRateBps: 250, deMinimisMinor: 10000 }));
  const gbBelow = await runAsOrg(orgId, (c) => estimateDuty(c, orgId, { countryCode: "GB", goodsMinor: 5000, currency: "USD", hsCode: "610910" }));
  assert.equal(gbBelow.dutyMinor, 0);
  assert.equal(gbBelow.note, "below_de_minimis");
  const gbAbove = await runAsOrg(orgId, (c) => estimateDuty(c, orgId, { countryCode: "GB", goodsMinor: 20000, currency: "USD", hsCode: "610910" }));
  assert.equal(gbAbove.dutyMinor, 500, "250 bps of 20000 minor");
  assert.equal(gbAbove.source, "manual");
});

test("duty: import persists hs_code + country_of_origin and export emits them", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId } = await runAsOrg(orgId, (c) => seedOrgStore(c, orgId, "duty-imp"));
  const csv = renderCsv(
    ["handle", "title", "status", "country_of_origin", "hs_code"],
    [{ handle: "duty-tee", title: "Duty Tee", status: "active", country_of_origin: "IN", hs_code: "610910" }],
  );
  const job = await runAsOrg(orgId, (c) => createImportJob(c, orgId, {
    storeId, kind: "upsert", filename: "products.csv", contentType: "text/csv",
    fileBytes: Buffer.from(csv, "utf8"), mapping: { csvSheet: "Products" },
  }));
  await runAsOrg(orgId, (c) => validateImportJob(c, orgId, job.id));
  const committed = await runAsOrg(orgId, (c) => commitImportJob(c, orgId, job.id));
  assert.equal(committed.manifest.applied.rows, 1, "the Products row commits");
  const stored = await runAsOrg(orgId, async (c) => {
    const { rows: [p] } = await c.query("SELECT hs_code, country_of_origin FROM products WHERE store_id = $1 AND slug = 'duty-tee'", [storeId]);
    return p;
  });
  assert.equal(stored.hs_code, "610910", "hs_code is persisted by the import");
  assert.equal(stored.country_of_origin, "IN", "country_of_origin is persisted by the import");
  const exported = await runAsOrg(orgId, (c) => exportCatalog(c, orgId, { storeId, format: "csv" }));
  const text = exported.bytes.toString("utf8");
  assert.match(text, /610910/, "the export emits the stored hs_code instead of null");
  assert.match(text, /duty-tee/, "the export emits the imported product");
  const inRow = text.split("\n").find((line) => line.includes("duty-tee"));
  assert.ok(inRow.includes("IN"), "the export emits the stored country_of_origin");
});

test("duty: an invalid country_of_origin is a row error, never a stored guess", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId } = await runAsOrg(orgId, (c) => seedOrgStore(c, orgId, "duty-bad"));
  const csv = renderCsv(
    ["handle", "title", "status", "country_of_origin", "hs_code"],
    [{ handle: "bad-tee", title: "Bad Tee", status: "active", country_of_origin: "1X", hs_code: "610910" }],
  );
  const job = await runAsOrg(orgId, (c) => createImportJob(c, orgId, {
    storeId, kind: "upsert", filename: "products.csv", contentType: "text/csv",
    fileBytes: Buffer.from(csv, "utf8"), mapping: { csvSheet: "Products" },
  }));
  const validated = await runAsOrg(orgId, (c) => validateImportJob(c, orgId, job.id));
  const badPlan = validated.plans.find((p) => p.sheet === "Products");
  assert.equal(badPlan.action, "invalid", "a 3-letter country code fails validation");
  assert.ok(badPlan.errors.some((e) => String(e.message).includes("2-letter")), "the error names the 2-letter rule");
});

test("duty: backfill refills empty hs_code / country_of_origin from the latest stored import rows", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId } = await runAsOrg(orgId, (c) => seedOrgStore(c, orgId, "duty-backfill"));
  const csv = renderCsv(
    ["handle", "title", "status", "country_of_origin", "hs_code"],
    [{ handle: "backfill-tee", title: "Backfill Tee", status: "active", country_of_origin: "IN", hs_code: "610910" }],
  );
  const job = await runAsOrg(orgId, (c) => createImportJob(c, orgId, {
    storeId, kind: "upsert", filename: "products.csv", contentType: "text/csv",
    fileBytes: Buffer.from(csv, "utf8"), mapping: { csvSheet: "Products" },
  }));
  await runAsOrg(orgId, (c) => validateImportJob(c, orgId, job.id));
  await runAsOrg(orgId, (c) => commitImportJob(c, orgId, job.id));
  // Simulate a pre-wave product: the values were imported, then lost.
  await runAsOrg(orgId, (c) => c.query("UPDATE products SET hs_code = NULL, country_of_origin = NULL WHERE store_id = $1 AND slug = 'backfill-tee'", [storeId]));
  const filled = await runAsOrg(orgId, (c) => backfillProductOriginFromImports(c, orgId, {}));
  assert.equal(filled.updated, 1, "one product refilled from its stored import row");
  assert.equal(filled.examined, 1);
  const stored = await runAsOrg(orgId, async (c) => {
    const { rows: [p] } = await c.query("SELECT hs_code, country_of_origin FROM products WHERE store_id = $1 AND slug = 'backfill-tee'", [storeId]);
    return p;
  });
  assert.equal(stored.hs_code, "610910");
  assert.equal(stored.country_of_origin, "IN");
  const again = await runAsOrg(orgId, (c) => backfillProductOriginFromImports(c, orgId, {}));
  assert.equal(again.updated, 0, "a second backfill changes nothing");
  assert.equal(again.skippedAlreadySet, 1, "already-set values are never overwritten");
});
