// Real-Postgres tests for the Wave 0066 consent / CMP engine
// (reliability-consent.mjs).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_66d node --test packages/commerce-core/src/reliability-consent.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  recordConsent,
  getConsent,
  consentStats,
  saveCmpConfig,
  getCmpConfig,
} from "./reliability-consent.mjs";

let ctx;
let orgId;
let storeId;
let otherStoreId;

const hashFor = (token) => createHash("sha256").update(token).digest("hex");

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "reliability-consent-org", "Reliability Consent Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'consent-brand', 'Consent Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', 'active') RETURNING id",
      [orgId, brand.id, "consent-store", "Consent Store"],
    );
    storeId = store.id;
    const { rows: [other] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country, status) VALUES ($1, $2, $3, $4, 'USD', 'US', 'active') RETURNING id",
      [orgId, brand.id, "consent-store-2", "Consent Store 2"],
    );
    otherStoreId = other.id;
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);
const codeIs = (code) => (err) => err.code === code;

test("consent: first record may be granted / rejected / granular, never withdrawn", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    asOrgClient((c) => recordConsent(c, orgId, { storeId, visitorTokenHash: hashFor("v-first-withdrawn"), status: "withdrawn" })),
    codeIs("consent_transition_invalid"),
  );
  await assert.rejects(
    asOrgClient((c) => recordConsent(c, orgId, { storeId, visitorTokenHash: "not-a-hash", status: "granted" })),
    codeIs("consent_bad_token_hash"),
  );
  await assert.rejects(
    asOrgClient((c) => recordConsent(c, orgId, { storeId, visitorTokenHash: hashFor("v-bad-status"), status: "maybe" })),
    codeIs("consent_bad_status"),
  );
  const granted = await asOrgClient((c) =>
    recordConsent(c, orgId, { storeId, visitorTokenHash: hashFor("v-granted"), status: "granted", scopes: { analytics: true, marketing: false } }),
  );
  assert.equal(granted.status, "granted");
  assert.deepEqual(granted.scopes, { analytics: true, marketing: false });
  const rejected = await asOrgClient((c) =>
    recordConsent(c, orgId, { storeId, visitorTokenHash: hashFor("v-rejected"), status: "rejected" }),
  );
  assert.equal(rejected.status, "rejected");
  const granular = await asOrgClient((c) =>
    recordConsent(c, orgId, { storeId, visitorTokenHash: hashFor("v-granular"), status: "granular", scopes: { analytics: true } }),
  );
  assert.equal(granular.status, "granular");
  const found = await asOrgClient((c) => getConsent(c, orgId, { storeId, visitorTokenHash: hashFor("v-granted") }));
  assert.equal(found.status, "granted");
  assert.equal(await asOrgClient((c) => getConsent(c, orgId, { storeId, visitorTokenHash: hashFor("v-nobody") })), null);
});

test("consent: the machine is enforced — granted->rejected is not an edge, withdrawn is the way back", { skip: !hasDb && skipReason }, async () => {
  // granted -> rejected is NOT an edge.
  await assert.rejects(
    asOrgClient((c) => recordConsent(c, orgId, { storeId, visitorTokenHash: hashFor("v-granted"), status: "rejected" })),
    codeIs("consent_transition_invalid"),
  );
  // Same-status re-recording is not an edge either.
  await assert.rejects(
    asOrgClient((c) => recordConsent(c, orgId, { storeId, visitorTokenHash: hashFor("v-granted"), status: "granted" })),
    codeIs("consent_transition_invalid"),
  );
  // granted -> withdrawn is the edge.
  const withdrawn = await asOrgClient((c) =>
    recordConsent(c, orgId, { storeId, visitorTokenHash: hashFor("v-granted"), status: "withdrawn" }),
  );
  assert.equal(withdrawn.status, "withdrawn");
  // withdrawn is terminal: no edge out.
  await assert.rejects(
    asOrgClient((c) => recordConsent(c, orgId, { storeId, visitorTokenHash: hashFor("v-granted"), status: "granted" })),
    codeIs("consent_transition_invalid"),
  );
  // rejected -> granted is the edge.
  const regranted = await asOrgClient((c) =>
    recordConsent(c, orgId, { storeId, visitorTokenHash: hashFor("v-rejected"), status: "granted" }),
  );
  assert.equal(regranted.status, "granted");
  // granular -> withdrawn is the edge.
  const granularWithdrawn = await asOrgClient((c) =>
    recordConsent(c, orgId, { storeId, visitorTokenHash: hashFor("v-granular"), status: "withdrawn" }),
  );
  assert.equal(granularWithdrawn.status, "withdrawn");
  // granular -> granted (fresh visitor) is the other edge.
  await asOrgClient((c) =>
    recordConsent(c, orgId, { storeId, visitorTokenHash: hashFor("v-granular-2"), status: "granular" }),
  );
  const granularGranted = await asOrgClient((c) =>
    recordConsent(c, orgId, { storeId, visitorTokenHash: hashFor("v-granular-2"), status: "granted" }),
  );
  assert.equal(granularGranted.status, "granted");
});

test("consent: stats count per status per store; CMP config upserts per store", { skip: !hasDb && skipReason }, async () => {
  // Store 1 now holds: v-granted withdrawn, v-rejected granted,
  // v-granular withdrawn, v-granular-2 granted.
  const stats = await asOrgClient((c) => consentStats(c, orgId, { storeId }));
  const byStatus = Object.fromEntries(stats.map((s) => [s.status, s.count]));
  assert.deepEqual(byStatus, { granted: 2, withdrawn: 2 });
  // Store 2 is untouched by store-1 records.
  const other = await asOrgClient((c) => consentStats(c, orgId, { storeId: otherStoreId }));
  assert.deepEqual(other, []);
  await asOrgClient((c) =>
    recordConsent(c, orgId, { storeId: otherStoreId, visitorTokenHash: hashFor("v-other-store"), status: "rejected" }),
  );
  const all = await asOrgClient((c) => consentStats(c, orgId));
  assert.equal(all.length, 3, "two statuses on store 1 + one on store 2");
  // CMP config: save then overwrite, per store.
  assert.equal(await asOrgClient((c) => getCmpConfig(c, orgId, { storeId })), null);
  const saved = await asOrgClient((c) =>
    saveCmpConfig(c, orgId, { storeId, bannerCopy: { title: "We use cookies", message: "Accept to continue." }, enabled: true }),
  );
  assert.equal(saved.enabled, true);
  assert.equal(saved.bannerCopy.title, "We use cookies");
  const updated = await asOrgClient((c) =>
    saveCmpConfig(c, orgId, { storeId, bannerCopy: { title: "Cookies", message: "Updated copy." }, enabled: false }),
  );
  assert.equal(updated.id, saved.id, "the config is upserted, not duplicated");
  assert.equal(updated.enabled, false);
  assert.equal(updated.bannerCopy.message, "Updated copy.");
  const otherConfig = await asOrgClient((c) =>
    saveCmpConfig(c, orgId, { storeId: otherStoreId, bannerCopy: { title: "Other store" }, enabled: true }),
  );
  assert.notEqual(otherConfig.id, saved.id);
  assert.equal((await asOrgClient((c) => getCmpConfig(c, orgId, { storeId }))).enabled, false);
});
