// @botsteam-commerce/commerce-core — Wave 0069 LLM Brain tests (engine only).
// Real-Postgres tests. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=<redacted>
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { createOpportunity } from "./ai-manager.mjs";
import { getMorningBrief } from "./ai-brief.mjs";
import { runScheduler } from "./scheduler.mjs";
import {
  LLM_PROVIDERS,
  listProviders,
  getProvider,
  setProvider,
  completeChat,
  probeEndpoint,
  runBrainCycle,
} from "./llm.mjs";

const TABLES = ["llm_providers", "llm_calls", "brain_cycles"];
const EXPECTED_COLUMNS = {
  llm_providers: ["id", "org_id", "provider", "base_url_ref", "model_draft", "model_suggest", "model_summarize", "enabled", "created_at", "updated_at"],
  llm_calls: ["id", "org_id", "task", "tier", "model", "prompt_sha256", "tokens", "latency_ms", "llm_used", "fallback_reason", "created_at"],
  brain_cycles: ["id", "org_id", "status", "started_at", "finished_at", "outcome", "created_at", "updated_at"],
};

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function seedOrg(orgId, slug) {
  return asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { store };
  });
}

async function llmCallCount(orgId) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM llm_calls WHERE org_id = $1", [orgId]);
    return row.n;
  });
}

test("llm: migration 0069 creates all 3 tables with the expected columns, RLS forced, state total 841", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 3, "all 3 wave-0069 tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
  const rls = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rls.rows.length, 3);
  for (const row of rls.rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
  const policies = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TABLES],
  );
  assert.equal(policies.rows.length, 3, "org_isolation policy on every table");
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "752 (0068) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const byEntity = await ctx.app.query(
    "SELECT COUNT(*)::int AS n FROM state_transitions WHERE entity = 'brain_cycles'",
  );
  assert.equal(byEntity.rows[0].n, 3, "NULL->running, running->done, running->failed");
});

test("llm: provider config validates baseUrlRef and upserts with honest defaults", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "provider");
  assert.deepEqual(LLM_PROVIDERS, ["test", "self-hosted"]);
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      setProvider(c, orgId, { provider: "azure", baseUrlRef: "env:AZURE_URL" }),
      (err) => err.code === "llm_provider_unknown",
      "Azure is not a provider here",
    );
    await assert.rejects(
      setProvider(c, orgId, { provider: "self-hosted", baseUrlRef: "http://localhost:11434" }),
      (err) => err.code === "llm_base_url_ref_invalid",
      "a raw URL is never accepted as a base URL ref",
    );
    await assert.rejects(
      setProvider(c, orgId, { provider: "self-hosted", baseUrlRef: "sk-secret-value" }),
      (err) => err.code === "llm_base_url_ref_invalid",
      "a raw credential is never accepted as a base URL ref",
    );
    await assert.rejects(
      setProvider(c, orgId, { provider: "self-hosted" }),
      (err) => err.code === "llm_base_url_ref_invalid",
      "self-hosted needs a base URL ref",
    );
    const row = await setProvider(c, orgId, { provider: "self-hosted", baseUrlRef: "env:LLM_BRAIN_TEST_BASE_URL" });
    assert.equal(row.provider, "self-hosted");
    assert.equal(row.baseUrlRef, "env:LLM_BRAIN_TEST_BASE_URL");
    assert.equal(row.modelDraft, "sarvam-30b", "configured flagship default, not a live claim");
    assert.equal(row.modelSuggest, "sarvam-30b");
    assert.equal(row.modelSummarize, "sarvam-30b");
    assert.equal(row.enabled, true);
    const updated = await setProvider(c, orgId, { provider: "self-hosted", baseUrlRef: "env:LLM_BRAIN_TEST_BASE_URL", enabled: false });
    assert.equal(updated.enabled, false, "upsert on org+provider disables instead of duplicating");
    assert.equal(updated.modelDraft, "sarvam-30b", "an update without model fields keeps the configured model");
    const listed = await listProviders(c, orgId);
    assert.equal(listed.length, 1);
    assert.equal(await getProvider(c, orgId, "test"), null, "no test row yet");
  });
});

test("llm: no provider row fails closed, writes an audit row, and never invents tokens", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "fail-closed");
  const result = await asOrg(ctx.app, orgId, (c) => completeChat(c, orgId, {
    task: "draft_suggestion", tier: "suggest",
    messages: [{ role: "user", content: "Draft a suggestion from these counts: 3 open opportunities." }],
  }));
  assert.equal(result.text, null);
  assert.equal(result.model, null);
  assert.equal(result.tokens, null, "tokens are null, never invented");
  assert.equal(result.llmUsed, false);
  assert.equal(result.fallbackReason, "llm_endpoint_not_configured");
  assert.equal(typeof result.latencyMs, "number");
  const row = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT * FROM llm_calls WHERE org_id = $1", [orgId]);
    return r;
  });
  assert.ok(row, "the failed call is audited");
  assert.equal(row.task, "draft_suggestion");
  assert.equal(row.tier, "suggest");
  assert.equal(row.model, null);
  assert.match(row.prompt_sha256, /^[0-9a-f]{64}$/, "only the prompt hash is stored, never the prompt text");
  assert.equal(row.tokens, null);
  assert.equal(row.llm_used, false);
  assert.equal(row.fallback_reason, "llm_endpoint_not_configured");
});

test("llm: test provider returns clearly-labelled test text and never claims a live model", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "test-provider");
  await asOrg(ctx.app, orgId, (c) => setProvider(c, orgId, { provider: "test" }));
  const result = await asOrg(ctx.app, orgId, (c) => completeChat(c, orgId, {
    task: "draft_suggestion", tier: "suggest",
    messages: [{ role: "user", content: "Draft a suggestion from these counts: 3 open opportunities." }],
  }));
  assert.match(result.text, /\[TEST LLM/, "test text is labelled as test");
  assert.equal(result.model, "test");
  assert.equal(result.tokens, null);
  assert.equal(result.llmUsed, false);
  assert.equal(result.fallbackReason, "test_provider");
  assert.equal(await llmCallCount(orgId), 1);
  const probe = await asOrg(ctx.app, orgId, (c) => probeEndpoint(c, orgId));
  assert.equal(probe.reachable, false);
  assert.equal(probe.status, "test_provider");
  assert.equal(probe.detail, "test provider has no endpoint");
});

test("llm: PII guard refuses email and phone prompts and writes no audit row", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "pii");
  await asOrg(ctx.app, orgId, (c) => setProvider(c, orgId, { provider: "test" }));
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      completeChat(c, orgId, {
        task: "draft_suggestion", tier: "suggest",
        messages: [{ role: "user", content: "Email the suggestion to buyer@example.com please." }],
      }),
      (err) => err.code === "llm_prompt_contains_pii",
      "an email in the prompt is refused before sending",
    );
    await assert.rejects(
      completeChat(c, orgId, {
        task: "draft_suggestion", tier: "suggest",
        messages: [{ role: "user", content: "Call the buyer on +91 98765 43210 about this." }],
      }),
      (err) => err.code === "llm_prompt_contains_pii",
      "a phone-like digit run is refused before sending",
    );
  });
  assert.equal(await llmCallCount(orgId), 0, "a refused call writes no llm_calls row");
});

test("llm: self-hosted down returns llmUsed false with a named reason and the call still completes", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "self-hosted-down");
  process.env.LLM_BRAIN_TEST_BASE_URL = "http://127.0.0.1:9";
  try {
    await asOrg(ctx.app, orgId, (c) => setProvider(c, orgId, { provider: "self-hosted", baseUrlRef: "env:LLM_BRAIN_TEST_BASE_URL" }));
    const result = await asOrg(ctx.app, orgId, (c) => completeChat(c, orgId, {
      task: "draft_suggestion", tier: "suggest", timeoutMs: 2000,
      messages: [{ role: "user", content: "Draft a suggestion from these counts: 3 open opportunities." }],
    }));
    assert.equal(result.text, null);
    assert.equal(result.model, "sarvam-30b");
    assert.equal(result.tokens, null);
    assert.equal(result.llmUsed, false);
    assert.equal(result.fallbackReason, "llm_request_failed");
    const probe = await asOrg(ctx.app, orgId, (c) => probeEndpoint(c, orgId));
    assert.equal(probe.reachable, false, "nothing listens on 127.0.0.1:9");
  } finally {
    delete process.env.LLM_BRAIN_TEST_BASE_URL;
  }
});

test("llm: brain_cycle completes with llmUsed false and a done row when no LLM is configured", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "cycle-rules");
  await asOrg(ctx.app, orgId, (c) => createOpportunity(c, orgId, { source: "manual", title: "Test opportunity", scores: { revenue: 8 } }));
  const cycle = await asOrg(ctx.app, orgId, (c) => runBrainCycle(c, orgId, {}));
  assert.equal(cycle.status, "done", "the cycle completes even with no LLM at all");
  assert.ok(cycle.finishedAt, "finished_at stamped");
  assert.equal(cycle.outcome.opportunitiesReviewed, 1);
  assert.equal(cycle.outcome.suggestionsDrafted, 1);
  assert.equal(cycle.outcome.llmUsed, false);
  assert.equal(cycle.outcome.fallbackCount, 1);
  assert.equal(cycle.outcome.alertsOpen, 0);
  assert.equal(cycle.outcome.approvalsPending, 0);
  assert.equal(cycle.outcome.suggestions[0].llmUsed, false);
  assert.match(cycle.outcome.suggestions[0].draft, /\[RULES/, "the fallback draft is labelled as rules text, not LLM output");
  assert.equal(cycle.outcome.suggestions[0].fallbackReason, "llm_endpoint_not_configured");
  const stored = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT status, outcome FROM brain_cycles WHERE id = $1", [cycle.id]);
    return r;
  });
  assert.equal(stored.status, "done");
  assert.equal(stored.outcome.opportunitiesReviewed, 1);
});

test("llm: brain_cycle with the test provider attempts the LLM, then falls back to rules text", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "cycle-test");
  await asOrg(ctx.app, orgId, (c) => setProvider(c, orgId, { provider: "test" }));
  await asOrg(ctx.app, orgId, (c) => createOpportunity(c, orgId, { source: "manual", title: "Test opportunity", scores: { revenue: 8 } }));
  const cycle = await asOrg(ctx.app, orgId, (c) => runBrainCycle(c, orgId, {}));
  assert.equal(cycle.status, "done");
  assert.equal(cycle.outcome.opportunitiesReviewed, 1);
  assert.equal(cycle.outcome.suggestionsDrafted, 1);
  assert.equal(cycle.outcome.llmUsed, false, "the test provider never counts as a live LLM");
  assert.equal(cycle.outcome.fallbackCount, 1);
  // llmUsed is false, so the stored draft is the rules fallback —
  // the labelled test text lives in the llm_calls audit, not here.
  assert.match(cycle.outcome.suggestions[0].draft, /\[RULES/, "the draft is rules text when the LLM is not used");
  assert.equal(cycle.outcome.suggestions[0].fallbackReason, "test_provider");
  assert.equal(await llmCallCount(orgId), 1, "one audited test call for the one opportunity");
  const call = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT * FROM llm_calls WHERE org_id = $1", [orgId]);
    return r;
  });
  assert.equal(call.fallback_reason, "test_provider");
});

test("llm: morning brief attaches a labelled narrative and keeps the deterministic numbers", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "brief");
  await asOrg(ctx.app, orgId, (c) => setProvider(c, orgId, { provider: "test" }));
  const brief = await asOrg(ctx.app, orgId, (c) => getMorningBrief(c, orgId, { currency: "USD" }));
  assert.equal(typeof brief.yesterday.orders, "number", "deterministic numbers are still present");
  assert.equal(typeof brief.yesterday.revenueMinor, "number");
  assert.match(brief.narrative.narrative, /\[TEST LLM/, "the narrative is labelled test text");
  assert.equal(brief.narrative.llmUsed, false);
  assert.equal(brief.narrative.fallbackReason, "test_provider");
  const bareOrgId = randomUUID();
  await seedOrg(bareOrgId, "brief-bare");
  const bare = await asOrg(ctx.app, bareOrgId, (c) => getMorningBrief(c, bareOrgId, { currency: "USD" }));
  assert.equal(bare.narrative.narrative, null, "no provider means no narrative text");
  assert.equal(bare.narrative.llmUsed, false);
  assert.equal(bare.narrative.fallbackReason, "llm_endpoint_not_configured");
});

test("llm: brain_cycle runs green through the scheduler dispatch", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "cycle-sched");
  const result = await asOrg(ctx.app, orgId, (c) => runScheduler(c, orgId, { job: "brain_cycle" }));
  assert.equal(result.job, "brain_cycle");
  assert.equal(result.status, "succeeded", "the dispatch never fails for LLM downtime");
  assert.equal(result.outcome.status, "done");
  assert.equal(result.outcome.outcome.opportunitiesReviewed, 0);
  assert.equal(result.outcome.outcome.llmUsed, false);
});
