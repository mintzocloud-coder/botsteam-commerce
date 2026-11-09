// @botsteam-commerce/api — Wave 0069: LLM Brain API routes tests.
//
// Real-HTTP + real-Postgres tests for the scheduler trigger and the
// LLM routes. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=<redacted>
//
// The trigger is service-to-service: its Bearer token is
// BRAIN_SCHEDULER_TOKEN and its org is BRAIN_SCHEDULER_ORG_ID,
// both set here to test-only values. The LLM routes are
// owner-session only (requireKind owner) — the API has no
// per-permission check; ai.brain.manage governs the admin page.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { createApiServer } from "./server.mjs";
import { sha256Hex } from "./auth.mjs";
import { resetSchedulerTriggerRateLimitState } from "./router.mjs";

let ctx;
let api;
let base;
let orgId;
let ownerToken;
let customerToken;

const SERVICE_TOKEN = randomBytes(32).toString("hex");

test.before(async () => {
  if (!hasDb) return;
  process.env.BRAIN_SCHEDULER_TOKEN = SERVICE_TOKEN;
  ctx = await setupTestDb();
  orgId = randomUUID();
  process.env.BRAIN_SCHEDULER_ORG_ID = orgId;
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "llm-brain-org", "LLM Brain Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "llm-brand", "LLM Brand"]);
    const { rows: [store] } = await c.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id", [orgId, brand.id, "llm-store", "LLM Store"]);
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerToken = randomBytes(32).toString("hex");
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(ownerToken)],
    );
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgId, "buyer@example.test", "Buyer"],
    );
    customerToken = randomBytes(32).toString("hex");
    await c.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')",
      [orgId, customer.id, store.id, sha256Hex(customerToken)],
    );
  });
  api = createApiServer(ctx.app);
  const address = await api.listen(0);
  base = `http://127.0.0.1:${address.port}`;
});

test.after(async () => {
  if (api) await api.close();
  if (ctx) await teardownTestDb(ctx);
  delete process.env.BRAIN_SCHEDULER_TOKEN;
  delete process.env.BRAIN_SCHEDULER_ORG_ID;
});

async function trigger(job, token) {
  const headers = { "content-type": "application/json" };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}/v1/scheduler/trigger`, {
    method: "POST",
    headers,
    body: JSON.stringify({ job }),
  });
  return { status: res.status, body: await res.json() };
}

async function authed(path, { method = "GET", token = ownerToken, body = null } = {}) {
  const headers = { authorization: `Bearer ${token}` };
  if (body !== null) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test("trigger: missing service token is 401 scheduler_trigger_unauthorized", { skip: !hasDb && skipReason }, async () => {
  const res = await trigger("brain_cycle", undefined);
  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, "scheduler_trigger_unauthorized");
});

test("trigger: wrong service token is 401 scheduler_trigger_unauthorized", { skip: !hasDb && skipReason }, async () => {
  const res = await trigger("brain_cycle", randomBytes(32).toString("hex"));
  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, "scheduler_trigger_unauthorized");
});

test("trigger: a non-allowlisted job is 400 scheduler_job_not_allowlisted", { skip: !hasDb && skipReason }, async () => {
  const res = await trigger("notification_flush", SERVICE_TOKEN);
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "scheduler_job_not_allowlisted");
});

test("trigger: brain_cycle with a valid token runs and writes a brain_cycles row", { skip: !hasDb && skipReason }, async () => {
  resetSchedulerTriggerRateLimitState();
  const res = await trigger("brain_cycle", SERVICE_TOKEN);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.job, "brain_cycle");
  assert.equal(res.body.status, "succeeded");
  assert.ok(res.body.outcome, "an outcome is returned");
  const { rows } = await asOrg(ctx.app, orgId, (c) =>
    c.query("SELECT id, status, outcome FROM brain_cycles WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [orgId]),
  );
  assert.equal(rows.length, 1, "one brain_cycles row exists");
  assert.equal(rows[0].status, "done");
  assert.equal(rows[0].outcome.opportunitiesReviewed, 0, "no opportunities with no stores");
  assert.equal(rows[0].outcome.suggestionsDrafted, 0);
});

test("trigger: more than 10 authenticated calls per minute is 429", { skip: !hasDb && skipReason }, async () => {
  resetSchedulerTriggerRateLimitState();
  let last;
  for (let i = 0; i < 11; i += 1) {
    last = await trigger("brain_cycle", SERVICE_TOKEN);
  }
  assert.equal(last.status, 429);
  assert.equal(last.body.error.code, "scheduler_trigger_rate_limited");
  resetSchedulerTriggerRateLimitState();
});

test("llm providers: owner lists providers (empty before any config)", { skip: !hasDb && skipReason }, async () => {
  const res = await authed("/v1/llm/providers");
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.body.providers));
});

test("llm providers: a raw URL as base_url_ref is rejected", { skip: !hasDb && skipReason }, async () => {
  const res = await authed("/v1/llm/providers", {
    method: "POST",
    body: { provider: "self-hosted", base_url_ref: "https://llm.example.test", enabled: true },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "llm_base_url_ref_invalid");
});

test("llm providers: an env: ref is accepted and the URL is never returned", { skip: !hasDb && skipReason }, async () => {
  const res = await authed("/v1/llm/providers", {
    method: "POST",
    body: { provider: "self-hosted", base_url_ref: "env:LLM_BASE_URL", model_suggest: "gpt-oss-20b", enabled: true },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.provider, "self-hosted");
  assert.equal(res.body.base_url_ref, "env:LLM_BASE_URL");
  assert.equal(res.body.model_suggest, "gpt-oss-20b");
  assert.equal(res.body.enabled, true);
  const list = await authed("/v1/llm/providers");
  assert.equal(list.body.providers.length, 1);
  assert.equal(list.body.providers[0].base_url_ref, "env:LLM_BASE_URL");
});

test("llm routes: unauthenticated is 401, customer is 403 (owner only)", { skip: !hasDb && skipReason }, async () => {
  const noAuth = await fetch(`${base}/v1/llm/providers`);
  assert.equal(noAuth.status, 401);
  const asCustomer = await authed("/v1/llm/providers", { token: customerToken });
  assert.equal(asCustomer.status, 403);
});

test("llm calls: owner lists audit rows with hashes only, never prompt text", { skip: !hasDb && skipReason }, async () => {
  await asOrg(ctx.app, orgId, (c) =>
    c.query(
      `INSERT INTO llm_calls (org_id, task, tier, model, prompt_sha256, tokens, latency_ms, llm_used, fallback_reason)
       VALUES ($1, 'draft_suggestion', 'suggest', 'test', $2, NULL, 12, false, 'test_provider')`,
      [orgId, "a".repeat(64)],
    ),
  );
  const res = await authed("/v1/llm/calls");
  assert.equal(res.status, 200);
  assert.equal(res.body.calls.length, 1);
  const call = res.body.calls[0];
  assert.equal(call.task, "draft_suggestion");
  assert.equal(call.tier, "suggest");
  assert.equal(call.prompt_sha256, "a".repeat(64));
  assert.equal(call.llm_used, false);
  assert.equal(call.fallback_reason, "test_provider");
  assert.ok(!("prompt" in call) && !("completion" in call) && !("text" in call), "no prompt/completion text ever returns");
});

test("llm probe: no provider configured reports llm_endpoint_not_configured", { skip: !hasDb && skipReason }, async () => {
  const res = await authed("/v1/llm/probe", { method: "POST", body: {} });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.reachable, false);
  assert.equal(res.body.status, "llm_endpoint_not_configured");
});
