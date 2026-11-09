import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-HTTP tests for the Phase 4 v2 /ai/* admin surface: all 27
// pages render for the owner, the Radar/Memory/Experiment/Risk
// actions work over HTTP, and a missing session gets the generic
// 404. Test files run serially (--test-concurrency=1) because every
// file resets the same disposable database.

process.env.CSRF_SECRET = "test-csrf-secret";

let ctx;
let storefront;
let port;
const HOST = "ai-pages.example.test";
let orgId;
let storeId;
let ownerToken;
let orderNumber;

const jar = {};
function request({ method = "GET", path, extraCookie, body }) {
  const cookies = { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (method === "POST" && cookies.owner_token) {
    // P8-02: admin POSTs carry the session-bound CSRF token.
    const params = new URLSearchParams(body ?? "");
    params.set("csrf_token", createCsrfToken(cookies.owner_token, process.env.CSRF_SECRET));
    body = Object.fromEntries(params.entries());
  }
  if (body) {
    payload = new URLSearchParams(body).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        for (const set of res.headers["set-cookie"] ?? []) {
          const [pair] = set.split(";");
          const [k, v] = pair.split("=", 2);
          jar[k] = v;
        }
        resolve({ status: res.statusCode, body: data, headers: res.headers, location: res.headers.location });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const asAdminPath = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${ownerToken}` });

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}


test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "ai-pages-org", "AI Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "ai-pages-brand", "AI Pages Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "ai-pages-store", "AI Pages Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
  });
});
test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

const AI_SLUGS = ["command-center", "strategy", "opportunities", "product-lab", "launches", "simulations", "evaluations", "incidents", "truth", "suppliers", "pricing", "marketing", "store-optimizer", "seo", "finance", "customers", "workflows", "experiments", "decisions", "activity", "approvals", "memory", "reports", "voice", "connectors", "settings", "health"];

test("v2 pages: all 27 /ai/* pages render 200 for the owner", { skip: !hasDb && skipReason }, async () => {
  for (const slug of AI_SLUGS) {
    const page = await asAdminPath(`/admin/ai/${slug}`);
    assert.equal(page.status, 200, `/admin/ai/${slug} should render`);
  }
  // The command center links the sections; the settings page is the policy form.
  const settings = await asAdminPath("/admin/ai/settings");
  assert.match(settings.body, /Authority mode/);
  const health = await asAdminPath("/admin/ai/health");
  assert.match(health.body, /Migrations applied/);
  assert.match(health.body, /State machine transitions/);
  assert.match(health.body, /841/);
});

test("v2 pages: the Radar, Memory and Experiment actions work over HTTP", { skip: !hasDb && skipReason }, async () => {
  const radar = await asAdminPath("/admin/ai/opportunities/scan", "POST", {});
  assert.equal(radar.status, 303);
  assert.equal(radar.location, "/admin/ai/opportunities");
  const memory = await asAdminPath("/admin/ai/memory", "POST", { title: "HTTP memory", kind: "fact", source: "ai-pages test", confidence: "80", facts: "{}" });
  assert.equal(memory.status, 303);
  assert.equal(memory.location, "/admin/ai/memory");
  const memoryPage = await asAdminPath("/admin/ai/memory");
  assert.match(memoryPage.body, /HTTP memory/);
  const experiment = await asAdminPath("/admin/ai/experiments", "POST", { name: "HTTP headline test", hypothesis: "Shorter wins", metric: "conversion", variant_a: "{}", variant_b: "{}", traffic_split_b: "50" });
  assert.equal(experiment.status, 303);
  const experimentId = experiment.location.split("/").pop();
  const start = await asAdminPath(`/admin/ai/experiments/${experimentId}/start`, "POST", {});
  assert.equal(start.status, 303);
  const outcome = await asAdminPath(`/admin/ai/experiments/${experimentId}/outcome`, "POST", { variant: "b", visitors: "120", conversions: "24", revenue_minor: "0" });
  assert.equal(outcome.status, 303);
  await asAdminPath(`/admin/ai/experiments/${experimentId}/outcome`, "POST", { variant: "a", visitors: "120", conversions: "12", revenue_minor: "0" });
  const conclude = await asAdminPath(`/admin/ai/experiments/${experimentId}/conclude`, "POST", {});
  assert.equal(conclude.status, 303);
  const detail = await asAdminPath(`/admin/ai/experiments/${experimentId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /Winner:/);
  assert.match(detail.body, /B/);
  const risk = await asAdminPath("/admin/ai/risk/run", "POST", {});
  assert.equal(risk.status, 200);
  assert.match(risk.body, /Risk/);
});

test("v2.1 pages: workflows, the registry, events and decision outcomes work over HTTP", { skip: !hasDb && skipReason }, async () => {
  const workflow = await asAdminPath("/admin/ai/workflows", "POST", { name: "HTTP refund watch", trigger: "refund_spike", conditions: '[{"metric":"open_alerts","operator":">=","value":0}]', actions: '[{"kind":"create_alert","message":"HTTP watch fired","severity":"high"}]' });
  assert.equal(workflow.status, 303);
  const workflowId = workflow.location.split("/").pop();
  const activate = await asAdminPath(`/admin/ai/workflows/${workflowId}/activate`, "POST", {});
  assert.equal(activate.status, 303);
  const run = await asAdminPath(`/admin/ai/workflows/${workflowId}/run`, "POST", {});
  assert.equal(run.status, 303);
  const detail = await asAdminPath(`/admin/ai/workflows/${workflowId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /Fired: <strong>yes<\/strong>/);
  const bad = await asAdminPath("/admin/ai/workflows", "POST", { name: "Bad money workflow", trigger: "schedule_daily", conditions: "[]", actions: '[{"kind":"set_price"}]' });
  assert.equal(bad.status, 200, "a refused workflow re-renders the page with the error, not a 500");
  assert.match(bad.body, /money action/);
  const seed = await asAdminPath("/admin/ai/integrations/seed", "POST", {});
  assert.equal(seed.status, 303);
  const connectors = await asAdminPath("/admin/ai/connectors");
  assert.match(connectors.body, /amazon_sp_api/);
  assert.match(connectors.body, /needs_credential/);
  const event = await asAdminPath("/admin/ai/events", "POST", { department: "ai_ceo", event_type: "note", payload: "{}" });
  assert.equal(event.status, 303);
  const activity = await asAdminPath("/admin/ai/activity");
  assert.match(activity.body, /Agent conversation/);
  const route = await asAdminPath("/admin/ai/events/route", "POST", {});
  assert.equal(route.status, 303);
  const reports = await asAdminPath("/admin/ai/reports");
  assert.match(reports.body, /Morning brief/);
  const finance = await asAdminPath("/admin/ai/finance");
  assert.match(finance.body, /True Profit/);
  assert.match(finance.body, /Break-even ad cost per unit/);
});

test("v2.2 pages: launch flows, budget burn and cash flow work over HTTP", { skip: !hasDb && skipReason }, async () => {
  // The flow under test has no product (step 5 fails with "needs a
  // product"); the store is the test's real seeded store — a dummy
  // store id used to pass only because the long-lived test DB's
  // ai_launch_flows table predated the migration's store FK, which
  // a fresh build (and staging) enforces (wave 0064 ALL_TABLES fix).
  const launch = await asAdminPath("/admin/ai/launches", "POST", { name: "HTTP launch", store_id: storeId, product_id: "" });
  assert.equal(launch.status, 303);
  const flowId = launch.location.split("/").pop();
  const start = await asAdminPath(`/admin/ai/launches/${flowId}/start`, "POST", {});
  assert.equal(start.status, 303);
  const run = await asAdminPath(`/admin/ai/launches/${flowId}/run`, "POST", {});
  assert.equal(run.status, 200, "a flow with no product fails step 5 and re-renders the detail page with the reason");
  assert.match(run.body, /needs a product/);
  const detail = await asAdminPath(`/admin/ai/launches/${flowId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /failed/);
  const burn = await asAdminPath("/admin/ai/budget/check", "POST", {});
  assert.equal(burn.status, 303);
  const settings = await asAdminPath("/admin/ai/settings");
  assert.match(settings.body, /Budget burn/);
  const snapshot = await asAdminPath("/admin/ai/cashflow/snapshot", "POST", {});
  assert.equal(snapshot.status, 303);
  const finance = await asAdminPath("/admin/ai/finance");
  assert.match(finance.body, /Cash flow/);
});

test("v2 pages: no session gets the generic 404 on every /ai/* page", { skip: !hasDb && skipReason }, async () => {
  for (const slug of ["memory", "experiments", "health"]) {
    const page = await request({ method: "GET", path: `/admin/ai/${slug}` });
    assert.equal(page.status, 404, `/admin/ai/${slug} without a session should 404`);
  }
});

test("twin pages: running a launch simulation over HTTP records it and shows the verdict", { skip: !hasDb && skipReason }, async () => {
  const run = await asAdminPath("/admin/ai/simulations", "POST", { name: "HTTP twin check", price_minor: "1999", landed_cost_minor: "1000", psp_fee_minor: "49", expected_units: "100", ad_spend_minor: "5000" });
  assert.equal(run.status, 303);
  assert.match(run.location, /^\/admin\/ai\/simulations\/[0-9a-f-]{36}$/);
  const detail = await asAdminPath(run.location);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /HTTP twin check/);
  assert.match(detail.body, /positive/);
  assert.match(detail.body, /90000/);
  const list = await asAdminPath("/admin/ai/simulations");
  assert.match(list.body, /HTTP twin check/);
});

test("evaluation pages: a Twin run records a prediction, resolving it over HTTP shows the accuracy", { skip: !hasDb && skipReason }, async () => {
  const page = await asAdminPath("/admin/ai/evaluations");
  assert.equal(page.status, 200);
  assert.match(page.body, /Self-evaluation/);
  // A Twin run with a known contribution records a prediction.
  const run = await asAdminPath("/admin/ai/simulations", "POST", { name: "HTTP eval twin", price_minor: "1999", landed_cost_minor: "1000", psp_fee_minor: "49", expected_units: "100", ad_spend_minor: "5000" });
  assert.equal(run.status, 303);
  const list = await asAdminPath("/admin/ai/evaluations");
  assert.match(list.body, /twin_launch/);
  // Resolve it: the prediction id comes from the DB (test-side reads go through asOrg).
  const { rows: [prediction] } = await asOrg(ctx.app, orgId, async (c) => c.query("SELECT id FROM ai_predictions WHERE rule = 'twin_launch' AND status = 'open' ORDER BY created_at DESC LIMIT 1"));
  assert.ok(prediction);
  const resolved = await asAdminPath("/admin/ai/evaluations/record-actual", "POST", { prediction_id: prediction.id, actual_value: "95000" });
  assert.equal(resolved.status, 303);
  assert.equal(resolved.location, "/admin/ai/evaluations");
  const after = await asAdminPath("/admin/ai/evaluations");
  assert.match(after.body, /resolved/);
  assert.match(after.body, /100\.0%/);
  const evaluated = await asAdminPath("/admin/ai/evaluations/evaluate", "POST", {});
  assert.equal(evaluated.status, 303);
  const expired = await asAdminPath("/admin/ai/evaluations/expire", "POST", {});
  assert.equal(expired.status, 303);
});

test("qa pages: running all probes opens incidents, escalating and ignoring work over HTTP", { skip: !hasDb && skipReason }, async () => {
  const page = await asAdminPath("/admin/ai/incidents");
  assert.equal(page.status, 200);
  assert.match(page.body, /Incidents/);
  const run = await asAdminPath("/admin/ai/incidents/run", "POST", {});
  assert.equal(run.status, 303);
  assert.equal(run.location, "/admin/ai/incidents");
  const after = await asAdminPath("/admin/ai/incidents");
  assert.match(after.body, /checkout_flow/);
  const { rows: [incident] } = await asOrg(ctx.app, orgId, async (c) => c.query("SELECT id FROM ai_incidents WHERE status = 'open' ORDER BY created_at DESC LIMIT 1"));
  assert.ok(incident, "running the probes must have opened an incident");
  const escalated = await asAdminPath(`/admin/ai/incidents/${incident.id}/recover`, "POST", { incident_id: incident.id, action: "escalate" });
  assert.equal(escalated.status, 303);
  assert.equal(escalated.location, "/admin/ai/incidents");
  const ignored = await asAdminPath(`/admin/ai/incidents/${incident.id}/ignore`, "POST", { incident_id: incident.id });
  assert.equal(ignored.status, 303);
  assert.equal(ignored.location, "/admin/ai/incidents");
  const { rows: [row] } = await asOrg(ctx.app, orgId, async (c) => c.query("SELECT status FROM ai_incidents WHERE id = $1", [incident.id]));
  assert.equal(row.status, "ignored");
});

test("truth pages: the financial truth page renders and a reconcile run works over HTTP", { skip: !hasDb && skipReason }, async () => {
  const page = await asAdminPath("/admin/ai/truth");
  assert.equal(page.status, 200);
  assert.match(page.body, /Financial truth/);
  const today = new Date().toISOString().slice(0, 10);
  const run = await asAdminPath("/admin/ai/truth/reconcile", "POST", { date: today, currency: "USD" });
  assert.equal(run.status, 303);
  assert.equal(run.location, "/admin/ai/truth");
  const after = await asAdminPath("/admin/ai/truth");
  assert.match(after.body, /Reconciliation runs/);
  assert.match(after.body, /variance|reconciled/);
});
