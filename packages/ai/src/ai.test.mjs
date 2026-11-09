import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../commerce-core/src/db-setup.mjs";
import { createTestProvider, runProviderConformance, assertProviderShape } from "./index.mjs";
import { createAiJob, transitionAiJob, createAiContent, transitionAiContent } from "./jobs.mjs";

// Real-Postgres tests for Phase 6 workstream A (migration 0026): the AI
// generation service — provider interface + test adapter + job/content
// machines. No live model is ever called: the test provider is
// deterministic and every output is tagged [TEST].

let ctx;
let orgId;
let storeId;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "ai-org", "AI Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "ai-brand", "AI Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "ai-store", "AI Store"],
    );
    storeId = store.id;
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

test("ai: migration drift — exact columns, RLS forced, org_isolation, 6 + 5 machine rows (841 total)", { skip: !hasDb && skipReason }, async () => {
  const { rows: jobCols } = await ctx.app.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'ai_jobs' ORDER BY ordinal_position",
  );
  assert.deepEqual(jobCols.map((r) => r.column_name), [
    "id", "org_id", "store_id", "kind", "provider", "status", "input",
    "output", "error", "cost_minor", "created_at", "updated_at",
  ]);
  const { rows: contentCols } = await ctx.app.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'ai_contents' ORDER BY ordinal_position",
  );
  assert.deepEqual(contentCols.map((r) => r.column_name), [
    "id", "org_id", "store_id", "kind", "subject_type", "subject_id",
    "job_id", "body", "status", "created_at", "updated_at",
  ]);
  for (const table of ["ai_jobs", "ai_contents"]) {
    const { rows: rls } = await ctx.app.query(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1",
      [table],
    );
    assert.equal(rls[0].relrowsecurity, true, `${table} RLS enabled`);
    assert.equal(rls[0].relforcerowsecurity, true, `${table} RLS forced`);
    const { rows: policies } = await ctx.app.query(
      "SELECT policyname FROM pg_policies WHERE tablename = $1",
      [table],
    );
    assert.deepEqual(policies.map((r) => r.policyname), ["org_isolation"], `${table} policy`);
  }
  const { rows: jobMachine } = await ctx.owner.query(
    "SELECT from_status, to_status FROM state_transitions WHERE entity = 'ai_jobs' ORDER BY from_status NULLS FIRST, to_status",
  );
  assert.deepEqual(jobMachine.map((r) => [r.from_status, r.to_status]), [
    [null, "queued"], ["queued", "cancelled"], ["queued", "running"],
    ["running", "cancelled"], ["running", "failed"], ["running", "succeeded"],
  ]);
  const { rows: contentMachine } = await ctx.owner.query(
    "SELECT from_status, to_status FROM state_transitions WHERE entity = 'ai_contents' ORDER BY from_status NULLS FIRST, to_status",
  );
  assert.deepEqual(contentMachine.map((r) => [r.from_status, r.to_status]), [
    [null, "draft"], ["approved", "published"], ["approved", "rejected"],
    ["draft", "approved"], ["draft", "rejected"],
  ]);
  const { rows: total } = await ctx.owner.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total[0].n, 841, "115 (Phase 2) + 6 (0026 ai_jobs) + 5 (0026 ai_contents) + 2 (0027 invoices) + 5 (0028 size_charts) + 5 (0030 translations) + 5 (0031 competitor_reports) + 5 (0032 voice_assets) + 5 (0033 ad_recommendations) + 4 (0034 chargebacks) + 3 (0035 settlement_batches) + 11 (0036 supplier_capabilities) + 32 (0038 ai manager: 4 agents + 9 opportunities + 7 plans + 6 executions + 3 approvals + 4 alerts) + 5 (0040 ai_experiments) + 6 (0041 ai_workflows) + 7 (0042 ai_launch_flows) + 5 (0043 ai_simulations) + 16 (0044 excel import: 12 import_jobs + 4 import_job_rows) + 10 (0045 self-evaluation: 3 ai_predictions + 7 ai_rule_weights) + 18 (0046 qa: 13 ai_incidents + 5 ai_recoveries) + 5 (0047 truth: 5 ai_reconciliation_runs) = 353 + 8 (0049 multi-store part 2: 4 store_psp_configs + 4 store_policies) + 4 (0050 multi-store part 3: 4 store_marketing_budgets) + 29 (0051 B2B core: 5 companies + 4 price lists + 7 RFQs + 6 quotations + 7 POs) + 18 (0052 D2C extensions: 4 recommendations + 6 bundles + 5 subscriptions + 3 price rules) + 29 (0053 multi-vendor: 5 vendors + 5 vendor offers + 2 vendor commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders) + 3 (0054 strategy engine: 3 strategy_evaluations) + 5 (0055 ux delight: 5 ux_product_videos) + 30 (0056 p1 growth: 30 machine rows across 7 p1 entities) + 28 (0057 p2 growth: 6 brand_checks + 6 supplier_quality + 5 profit_allocations + 4 lab_scenarios + 7 tenants) + 22 (0058 agentic commerce: 7 agent_sessions + 6 checkout_sessions + 4 delegated_tokens + 5 order_webhooks) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("ai: the test provider passes conformance and is deterministic", { skip: !hasDb && skipReason }, async () => {
  const provider = createTestProvider();
  const checks = await runProviderConformance(provider);
  assert.equal(checks.length, 6);
  for (const [method, output] of checks) {
    assert.equal(output.provider, "test", `${method} provider`);
    assert.equal(output.test, true, `${method} tagged test`);
  }
  assert.match(checks[0][1].text, /^\[TEST\] /);
  assert.match(checks[4][1].text, /^\[TEST\] /);
  assert.match(checks[5][1].text, /^\[TEST:hi\] /);
  assert.match(checks[1][1].url, /^data:image\/svg\+xml/);
  assert.equal(checks[2][1].storyboard.length, 3);
  assert.equal(checks[3][1].audioBase64, null);
  // Same input, same output — determinism is the contract.
  const again = await provider.generateText({ prompt: "Write a product tagline for a cotton tent." });
  assert.deepEqual(again, checks[0][1]);
  const imageAgain = await provider.generateImage({ prompt: "A cotton tent at sunrise", width: 512, height: 512 });
  assert.deepEqual(imageAgain, checks[1][1]);
  // An incomplete provider is refused by the shape check.
  assert.throws(() => assertProviderShape({ generateText: async () => ({}) }), /missing method: generateImage/);
});

test("ai: a job walks queued -> running -> succeeded; wrong moves are refused", { skip: !hasDb && skipReason }, async () => {
  const job = await asOrg(ctx.app, orgId, async (c) => {
    return createAiJob(c, orgId, { storeId, kind: "text", provider: "test", input: { prompt: "Tagline, please." } });
  });
  assert.equal(job.status, "queued");
  // Queued cannot jump to succeeded — no edge.
  const jump = await asOrg(ctx.app, orgId, async (c) => transitionAiJob(c, job.id, "succeeded"));
  assert.equal(jump, null);
  const running = await asOrg(ctx.app, orgId, async (c) => transitionAiJob(c, job.id, "running"));
  assert.equal(running.status, "running");
  const output = await createTestProvider().generateText({ prompt: "Tagline, please." });
  const done = await asOrg(ctx.app, orgId, async (c) =>
    transitionAiJob(c, job.id, "succeeded", { output, costMinor: 0 }),
  );
  assert.equal(done.status, "succeeded");
  const { rows: [stored] } = await asOrg(ctx.app, orgId, async (c) => {
    const r = await c.query("SELECT output, cost_minor FROM ai_jobs WHERE id = $1", [job.id]);
    return r;
  });
  assert.equal(stored.output.text, "[TEST] Tagline, please.");
  assert.equal(stored.cost_minor, 0);
  // A failed job records its error.
  const failing = await asOrg(ctx.app, orgId, async (c) => {
    return createAiJob(c, orgId, { storeId, kind: "image", provider: "test", input: { prompt: "A tent" } });
  });
  await asOrg(ctx.app, orgId, async (c) => transitionAiJob(c, failing.id, "running"));
  const failed = await asOrg(ctx.app, orgId, async (c) =>
    transitionAiJob(c, failing.id, "failed", { error: "provider timed out" }),
  );
  assert.equal(failed.status, "failed");
  // A job for an unregistered provider cannot be created at all —
  // the Zod enum refuses it before any row is written.
  await assert.rejects(
    asOrg(ctx.app, orgId, async (c) =>
      createAiJob(c, orgId, { storeId, kind: "text", provider: "azure-openai", input: { prompt: "x" } }),
    ),
    (err) => err?.issues?.[0]?.path?.[0] === "provider",
  );
});

test("ai: content is born draft and goes live only through approve -> publish", { skip: !hasDb && skipReason }, async () => {
  const job = await asOrg(ctx.app, orgId, async (c) => {
    return createAiJob(c, orgId, { storeId, kind: "text", provider: "test", input: { prompt: "A+ draft" } });
  });
  const content = await asOrg(ctx.app, orgId, async (c) => {
    return createAiContent(c, orgId, {
      storeId, kind: "a_plus", subjectType: "product", subjectId: randomUUID(), jobId: job.id,
      body: { headline: "[TEST] Four-person cotton tent" },
    });
  });
  assert.equal(content.status, "draft");
  // Draft cannot jump to published — no edge.
  const jump = await asOrg(ctx.app, orgId, async (c) => transitionAiContent(c, content.id, "published"));
  assert.equal(jump, null);
  const approved = await asOrg(ctx.app, orgId, async (c) => transitionAiContent(c, content.id, "approved"));
  assert.equal(approved.status, "approved");
  const published = await asOrg(ctx.app, orgId, async (c) => transitionAiContent(c, content.id, "published"));
  assert.equal(published.status, "published");
  // Published cannot go back to approved.
  const back = await asOrg(ctx.app, orgId, async (c) => transitionAiContent(c, content.id, "approved"));
  assert.equal(back, null);
  // A rejected draft stays rejected.
  const second = await asOrg(ctx.app, orgId, async (c) => {
    return createAiContent(c, orgId, {
      storeId, kind: "translation", subjectType: "product", subjectId: randomUUID(),
      body: { text: "[TEST:hi] Tent" },
    });
  });
  const rejected = await asOrg(ctx.app, orgId, async (c) => transitionAiContent(c, second.id, "rejected"));
  assert.equal(rejected.status, "rejected");
});

test("ai: another org sees neither jobs nor contents, and cannot move them", { skip: !hasDb && skipReason }, async () => {
  const otherOrg = randomUUID();
  await asOrg(ctx.app, otherOrg, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [otherOrg, "ai-other", "AI Other"]);
  });
  const job = await asOrg(ctx.app, orgId, async (c) => {
    return createAiJob(c, orgId, { storeId, kind: "text", provider: "test", input: { prompt: "Secret." } });
  });
  const { rows: seen } = await asOrg(ctx.app, otherOrg, async (c) => {
    const r = await c.query("SELECT id FROM ai_jobs WHERE id = $1", [job.id]);
    return r;
  });
  assert.equal(seen.length, 0);
  const moved = await asOrg(ctx.app, otherOrg, async (c) => transitionAiJob(c, job.id, "running"));
  assert.equal(moved, null);
});
