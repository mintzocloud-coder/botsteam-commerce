// Real-Postgres tests for the Wave 0067 Core Web Vitals engine
// (seo-cwv.mjs). The Playwright measurement run that loads real
// rendered pages lives in tests/e2e/s67-cwv.test.mjs.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_67d node --test packages/commerce-core/src/seo-cwv.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  recordCwvMeasurement, getLatestCwv, listCwvMeasurements,
  evaluateCwvMeasurement, CWV_BUDGETS,
} from "./seo-cwv.mjs";

let ctx;
let orgId;
let otherOrgId;
let storeId;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  otherOrgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "cwv-org", "CWV Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'cwv-brand', 'CWV Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, 'cwv-store', 'CWV Store', 'USD', 'US') RETURNING id",
      [orgId, brand.id],
    );
    storeId = store.id;
  });
  await asOrg(ctx.app, otherOrgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [otherOrgId, "cwv-other-org", "CWV Other Org"]);
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn, org = orgId) => asOrg(ctx.app, org, fn);

test("cwv: record stores a playwright measurement with its budget evaluation", { skip: !hasDb && skipReason }, async () => {
  const recorded = await asOrgClient((c) => recordCwvMeasurement(c, orgId, {
    storeId, pagePath: "/", lcpMs: 1200, inpMs: 80, clsMilli: 12, source: "playwright",
  }));
  assert.equal(recorded.pagePath, "/");
  assert.equal(recorded.source, "playwright");
  assert.equal(recorded.lcpMs, 1200);
  assert.equal(recorded.evaluation.passes, true, "1200/80/12 is inside every budget");
  assert.deepEqual(recorded.evaluation.failures, []);
  assert.deepEqual(recorded.evaluation.unmeasured, []);
  const latest = await asOrgClient((c) => getLatestCwv(c, orgId, { storeId, pagePath: "/" }));
  assert.equal(latest.id, recorded.id);
  assert.equal(latest.evaluation.passes, true);
});

test("cwv: a budget miss is recorded as a miss with the reason — never fudged", { skip: !hasDb && skipReason }, async () => {
  const recorded = await asOrgClient((c) => recordCwvMeasurement(c, orgId, {
    storeId, pagePath: "/products/slow-widget", lcpMs: 4100, inpMs: 90, clsMilli: 250, source: "playwright",
  }));
  assert.equal(recorded.evaluation.passes, false);
  assert.equal(recorded.evaluation.failures.length, 2, "LCP and CLS miss; INP passes");
  assert.match(recorded.evaluation.failures.join(" "), /lcpMs 4100ms exceeds budget 2500ms/);
  assert.match(recorded.evaluation.failures.join(" "), /clsMilli 250milli exceeds budget 100milli/);
  // The row itself keeps the real numbers — the evaluation never rewrites them.
  const latest = await asOrgClient((c) => getLatestCwv(c, orgId, { storeId, pagePath: "/products/slow-widget" }));
  assert.equal(latest.lcpMs, 4100);
  assert.equal(latest.clsMilli, 250);
});

test("cwv: an unmeasured metric stays null — unknown, never zero", { skip: !hasDb && skipReason }, async () => {
  // A page load with no interaction produces no INP sample.
  const recorded = await asOrgClient((c) => recordCwvMeasurement(c, orgId, {
    storeId, pagePath: "/no-interaction", lcpMs: 900, inpMs: null, clsMilli: 0, source: "playwright",
  }));
  assert.equal(recorded.inpMs, null);
  assert.deepEqual(recorded.evaluation.unmeasured, ["inpMs"]);
  assert.equal(recorded.evaluation.passes, true, "the measured metrics pass; the unmeasured one is neither pass nor fail");
  assert.deepEqual(evaluateCwvMeasurement({ lcpMs: null, inpMs: null, clsMilli: null }), {
    passes: false, failures: [], unmeasured: ["lcpMs", "inpMs", "clsMilli"], measured: 0,
  }, "nothing measured at all is not a pass");
  await assert.rejects(
    asOrgClient((c) => recordCwvMeasurement(c, orgId, { storeId, pagePath: "/empty", source: "playwright" })),
    (err) => err.code === "cwv_nothing_measured",
    "a row with all three metrics null measures nothing and is refused",
  );
});

test("cwv: budgets are the standard web.dev thresholds", { skip: !hasDb && skipReason }, async () => {
  assert.deepEqual(CWV_BUDGETS, { lcpMs: 2500, inpMs: 200, clsMilli: 100 });
});

test("cwv: validation rejects a bad source, a negative metric and an empty page path", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    asOrgClient((c) => recordCwvMeasurement(c, orgId, { storeId, pagePath: "/", lcpMs: 100, source: "beacon" })),
    (err) => err.issues?.[0]?.path?.[0] === "source",
    "there is no RUM beacon in this wave — 'beacon' is not a source",
  );
  await assert.rejects(
    asOrgClient((c) => recordCwvMeasurement(c, orgId, { storeId, pagePath: "/", lcpMs: -5, source: "lighthouse" })),
    (err) => err.issues?.[0]?.path?.[0] === "lcpMs",
  );
  await assert.rejects(
    asOrgClient((c) => getLatestCwv(c, orgId, { pagePath: "" })),
    (err) => err.code === "cwv_bad_page_path",
  );
});

test("cwv: list filters by page/source and is org-isolated (RLS)", { skip: !hasDb && skipReason }, async () => {
  const tag = `cwv-${randomUUID().slice(0, 8)}`;
  await asOrgClient((c) => recordCwvMeasurement(c, orgId, { storeId, pagePath: `/${tag}/a`, lcpMs: 800, source: "playwright" }));
  await asOrgClient((c) => recordCwvMeasurement(c, orgId, { storeId, pagePath: `/${tag}/a`, lcpMs: 900, source: "lighthouse" }));
  await asOrgClient((c) => recordCwvMeasurement(c, orgId, { storeId, pagePath: `/${tag}/b`, lcpMs: 700, source: "playwright" }));
  assert.equal((await asOrgClient((c) => listCwvMeasurements(c, orgId, { pagePath: `/${tag}/a` }))).length, 2);
  assert.equal((await asOrgClient((c) => listCwvMeasurements(c, orgId, { pagePath: `/${tag}/a`, source: "lighthouse" }))).length, 1);
  assert.equal((await asOrgClient((c) => listCwvMeasurements(c, orgId, { pagePath: `/${tag}/b` }))).length, 1);
  assert.equal((await asOrgClient((c) => listCwvMeasurements(c, otherOrgId, {}), otherOrgId)).length, 0);
  assert.equal(await asOrgClient((c) => getLatestCwv(c, otherOrgId, { pagePath: `/${tag}/a` }), otherOrgId), null);
});
