// @botsteam-commerce/commerce-core — Scheduler entry point tests (Wave 0060).
// Real-Postgres tests. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test_c node --test packages/commerce-core/src/scheduler.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import { queueNotification } from "./notifications.mjs";
import {
  runScheduler, listSchedulerRuns, setSchedulerJobEnabled, listSchedulerJobs,
} from "./scheduler.mjs";
import {
  createVoiceSession, speakVoiceSuggestion, submitVoiceTranscript,
} from "./voice.mjs";
import { createActionPlan, setPolicy } from "./ai-manager.mjs";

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
  });
}

const testProvider = () => createTestProvider({ webhookSecret: "scheduler-test-secret" });

test("scheduler: run-all with a provider runs all thirty-five jobs and records success", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "run-all");
  await asOrg(ctx.app, orgId, (c) => queueNotification(c, orgId, {
    template: "order_confirmation", recipient: "buyer@example.test",
    payload: {}, idempotencyKey: "sched-flush-1",
  }));
  const results = await asOrg(ctx.app, orgId, (c) => runScheduler(c, orgId, { provider: testProvider() }));
  assert.equal(results.length, 35, "one result per job");
  assert.deepEqual(results.map((r) => r.job), ["notification_flush", "stale_outbox_probe", "subscription_charges", "profit_leakage_detect", "catalog_quality_recompute", "supplier_risk_score", "dunning_retry", "promise_accuracy_recompute", "abandoned_cart_mark", "winback_send", "replenishment_remind", "usage_metering_rollup", "saas_trial_expiry", "health_scoreboard", "lifecycle_recompute", "sentiment_recompute", "trend_recompute", "market_ranking_recompute", "returns_prevention_recompute", "slo_evaluate", "ops_alerting_scan", "dr_restore_drill", "outbox_relay", "retention_enforce", "preorder_capture_sweep", "b2b_collections_scan", "edi_document_poll", "substitute_expiry_sweep", "brain_cycle", "whatsapp_cart_recovery_sweep", "supplier_feed_refresh", "voice_suggestion_digest", "telegram_update_poll", "tracking_poll", "ndr_escalation_scan"]);
  for (const r of results) assert.equal(r.status, "succeeded", `${r.job} succeeds`);
  assert.deepEqual(results[0].outcome, { attempted: 1, sent: 1, failed: 0, skippedNeedsCredential: 0 }, "flush outcome is the flush result");
  assert.equal(results[1].outcome.status, "pass", "empty outbox/inbox probe passes");
  assert.equal(results[2].outcome.total, 0, "no due subscriptions to charge");
  assert.deepEqual(results[3].outcome, { stores: 0, results: [] }, "no stores, so no leaks detected");
  assert.deepEqual(results[4].outcome, { stores: 0, results: [] }, "no stores, so no catalog scored");
  assert.deepEqual(results[5].outcome, { stores: 0, results: [] }, "no stores, so no supplier risk scored");
  assert.equal(results[6].outcome.processed, 0, "no stuck payments, so no dunning processed");
  assert.deepEqual(results[7].outcome, { checked: 0, updated: 0, onTime: 0, late: 0 }, "no promises, so nothing recomputed");
  assert.deepEqual(results[8].outcome, { marked: [], skippedDisabledStores: [] }, "no stores, so no carts marked abandoned");
  assert.deepEqual(results[9].outcome, { stores: 0, sent: [], skipped: [] }, "no stores, so no winback sent");
  assert.deepEqual(results[10].outcome, { sent: [], skipped: [] }, "no stores, so no replenishment reminders");
  assert.deepEqual(results[11].outcome, { tenants: 0, results: [] }, "no tenants, so no metering rollup");
  assert.deepEqual(results[12].outcome, { processed: 0, activated: [], cancelled: [], failed: [] }, "no lapsed trials, so no trial expiry");
  assert.deepEqual(results[13].outcome, { stores: [], scores: [], breaches: [] }, "no stores, so no health scores");
  assert.deepEqual(results[14].outcome, { stores: 0, results: [] }, "no stores, so no lifecycle recomputed");
  assert.equal(results[15].outcome.scored, 0, "no reviews, so no sentiment scored");
  assert.deepEqual(results[15].outcome.products, [], "no reviews, so no sentiment aggregates");
  assert.equal(results[16].outcome.stores, 0, "no stores, so no trend signals");
  assert.equal(results[16].outcome.signals, 0, "no stores, so no trend signals");
  assert.equal(results[17].outcome.products, 0, "no stores, so no market rankings");
  assert.equal(results[17].outcome.rankingCount, 0, "no stores, so no market rankings");
  assert.deepEqual(results[18].outcome, { stores: 0, results: [] }, "no stores, so no returns prevention recomputed");
  assert.deepEqual(results[19].outcome.measurements, [], "no SLOs, so no measurements");
  assert.deepEqual(results[19].outcome.breaches, [], "no SLOs, so no breaches");
  assert.deepEqual(results[20].outcome.findings, [], "nothing open, so no ops findings");
  assert.equal(results[21].outcome.status, "failed", "drill fails closed without a DRILL_DATABASE_URL owner connection");
  assert.equal(results[21].outcome.failureReason, "drill_owner_connection_missing", "drill records the named fail-closed reason");
  assert.deepEqual(results[22].outcome, { claimed: 0, sent: 0, failed: 0, dead: 0 }, "no pending outbox rows, so nothing relayed");
  assert.equal(results[23].outcome.status, "dry_run", "retention job produces a dry-run report");
  assert.deepEqual(results[23].outcome.report.perClass, {}, "no enabled retention policies, so nothing counted");
  assert.deepEqual(results[24].outcome, { captured: [], failed: [] }, "no due preorder holds, so nothing captured");
  assert.deepEqual(results[25].outcome, { outcome: "ok", scanned: 0, opened: 0, updated: 0, paidButCaseOpen: 0, note: null }, "no overdue POs, so no collections cases");
  assert.equal(results[26].outcome.outcome, "no_partner_configured", "no EDI partner, so the poll writes nothing");
  assert.equal(results[26].outcome.received, 0);
  assert.deepEqual(results[27].outcome, { expired: 0, ids: [] }, "no stale substitute proposals, so nothing expired");
  assert.equal(results[28].outcome.status, "done", "brain cycle completes with no opportunities to draft for");
  assert.equal(results[28].outcome.outcome.opportunitiesReviewed, 0, "no opportunities, so nothing drafted");
  assert.equal(results[28].outcome.outcome.llmUsed, false, "no LLM configured, so no LLM used");
  assert.deepEqual(results[29].outcome, { sent: [], queued: [], skipped: [] }, "no stores, so no WhatsApp cart recovery queued");
  assert.deepEqual(results[30].outcome, { feeds: 0, refreshed: [], failed: [] }, "no supplier feeds, so nothing refreshed");
  assert.deepEqual(results[31].outcome, { suggestions: 0, notified: false }, "no spoken voice suggestions, so no digest queued");
  assert.deepEqual(results[32].outcome, { skipped: true, reason: "telegram_not_configured", processed: 0 }, "no Telegram bot, so the poll skips fail-closed");
  assert.deepEqual(results[33].outcome, { polled: 0, advanced: 0, skipped: [] }, "no shipments to poll, so nothing advances");
  assert.deepEqual(results[34].outcome, { escalated: [] }, "no overdue NDR cases, so nothing escalates");
  const runs = await asOrg(ctx.app, orgId, (c) => listSchedulerRuns(c, orgId, { limit: 100 }));
  assert.equal(runs.length, 35, "one run record per job");
  for (const run of runs) {
    assert.equal(run.status, "succeeded");
    assert.ok(run.started_at, "started_at stamped");
    assert.ok(run.finished_at, "finished_at stamped");
    assert.equal(typeof run.outcome, "object");
  }
  const jobs = await asOrg(ctx.app, orgId, (c) => listSchedulerJobs(c, orgId));
  assert.equal(jobs.length, 35);
  for (const job of jobs) {
    assert.equal(job.enabled, true, "all thirty-five jobs enabled by default");
    assert.ok(job.last_run_at, `${job.job} last_run_at stamped`);
  }
});

test("scheduler: a single job runs alone and records its outcome", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "single");
  const result = await asOrg(ctx.app, orgId, (c) => runScheduler(c, orgId, { job: "stale_outbox_probe" }));
  assert.equal(result.job, "stale_outbox_probe");
  assert.equal(result.status, "succeeded");
  assert.equal(result.outcome.status, "pass");
  const runs = await asOrg(ctx.app, orgId, (c) => listSchedulerRuns(c, orgId, { job: "stale_outbox_probe" }));
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, "succeeded");
});

test("scheduler: a disabled job is skipped and writes no run row", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "disabled");
  await asOrg(ctx.app, orgId, async (c) => {
    const row = await setSchedulerJobEnabled(c, orgId, "stale_outbox_probe", false);
    assert.equal(row.enabled, false);
  });
  const result = await asOrg(ctx.app, orgId, (c) => runScheduler(c, orgId, { job: "stale_outbox_probe" }));
  assert.deepEqual(result, { job: "stale_outbox_probe", status: "skipped", outcome: { skipped: true, reason: "job disabled" }, runId: null });
  const runs = await asOrg(ctx.app, orgId, (c) => listSchedulerRuns(c, orgId, { job: "stale_outbox_probe" }));
  assert.equal(runs.length, 0, "a skipped job writes no run record");
  // Run-all skips the disabled job but runs the others (with a provider, all others succeed).
  const all = await asOrg(ctx.app, orgId, (c) => runScheduler(c, orgId, { provider: testProvider() }));
  assert.equal(all.find((r) => r.job === "stale_outbox_probe").status, "skipped");
  assert.equal(all.find((r) => r.job === "notification_flush").status, "succeeded");
  assert.equal(all.find((r) => r.job === "subscription_charges").status, "succeeded");
  // Re-enable and it runs again.
  await asOrg(ctx.app, orgId, (c) => setSchedulerJobEnabled(c, orgId, "stale_outbox_probe", true));
  const again = await asOrg(ctx.app, orgId, (c) => runScheduler(c, orgId, { job: "stale_outbox_probe" }));
  assert.equal(again.status, "succeeded");
});

test("scheduler: a second concurrent run of the same job is refused, never a crash", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "concurrent");
  // A committed 'running' row stands in for the other run in flight.
  await asOrg(ctx.app, orgId, (c) => c.query(
    "INSERT INTO scheduler_runs (org_id, job, status) VALUES ($1, 'notification_flush', 'running')",
    [orgId],
  ));
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      runScheduler(c, orgId, { job: "notification_flush" }),
      (err) => err.code === "scheduler_job_already_running",
    );
  });
  // The other job is unaffected by the open run.
  const other = await asOrg(ctx.app, orgId, (c) => runScheduler(c, orgId, { job: "stale_outbox_probe" }));
  assert.equal(other.status, "succeeded");
});

test("scheduler: subscription_charges without a provider records a failed run — charges never run provider-less", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "no-provider");
  const result = await asOrg(ctx.app, orgId, (c) => runScheduler(c, orgId, { job: "subscription_charges" }));
  assert.equal(result.status, "failed", "the failure is recorded, not thrown");
  assert.equal(result.outcome.error, "subscription_charges_provider_required");
  const runs = await asOrg(ctx.app, orgId, (c) => listSchedulerRuns(c, orgId, { job: "subscription_charges" }));
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, "failed");
  assert.ok(runs[0].finished_at, "a failed run still finishes");
  // The failed run does not block a later run: with a provider it succeeds.
  const again = await asOrg(ctx.app, orgId, (c) => runScheduler(c, orgId, { job: "subscription_charges", provider: testProvider() }));
  assert.equal(again.status, "succeeded");
});

test("scheduler: an unknown job fails Zod validation", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "bad-job");
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      runScheduler(c, orgId, { job: "send_everything" }),
      (err) => Array.isArray(err.issues),
    );
    await assert.rejects(
      setSchedulerJobEnabled(c, orgId, "send_everything", true),
      (err) => Array.isArray(err.issues),
    );
  });
});

test("scheduler: voice_suggestion_digest queues one digest for spoken suggestions, none when there are none", { skip: !hasDb && skipReason }, async () => {
  // No spoken suggestions: nothing queued.
  const emptyOrg = randomUUID();
  await seedOrg(emptyOrg, "voice-digest-empty");
  const empty = await asOrg(ctx.app, emptyOrg, (c) => runScheduler(c, emptyOrg, { job: "voice_suggestion_digest" }));
  assert.equal(empty.status, "succeeded");
  assert.deepEqual(empty.outcome, { suggestions: 0, notified: false });
  const emptyNotes = await asOrg(ctx.app, emptyOrg, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM notifications WHERE org_id = $1 AND template = 'voice_suggestion_digest'", [emptyOrg]);
    return rows[0].n;
  });
  assert.equal(emptyNotes, 0, "no digest queued with no spoken suggestions");

  // One spoken suggestion: one queued digest summarising it.
  const orgId = randomUUID();
  await seedOrg(orgId, "voice-digest");
  let suggestionId;
  await asOrg(ctx.app, orgId, async (c) => {
    await setPolicy(c, orgId, { authorityMode: "supervised_autonomy" });
    const plan = await createActionPlan(c, orgId, {
      steps: [{ kind: "create_alert", payload: { trigger: "voice_digest_test", message: "Digest alert" } }],
    });
    const session = await createVoiceSession(c, orgId, { language: "hi" });
    await submitVoiceTranscript(c, orgId, { sessionId: session.id, transcript: "koi suggestion batao" });
    const spoken = await speakVoiceSuggestion(c, orgId, { sessionId: session.id, planId: plan.id });
    suggestionId = spoken.suggestionId;
  });
  assert.ok(suggestionId, "a spoken suggestion is seeded");
  const first = await asOrg(ctx.app, orgId, (c) => runScheduler(c, orgId, { job: "voice_suggestion_digest" }));
  assert.equal(first.status, "succeeded");
  assert.equal(first.outcome.suggestions, 1, "one spoken suggestion counted");
  assert.equal(first.outcome.notified, true, "the digest is queued");
  assert.equal(typeof first.outcome.oldestAgeHours, "number", "the oldest suggestion's age is reported");
  const queued = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query(
      "SELECT template, recipient, provider, status, payload FROM notifications WHERE org_id = $1 AND template = 'voice_suggestion_digest'",
      [orgId],
    );
    return rows;
  });
  assert.equal(queued.length, 1, "exactly one digest notification is queued");
  assert.equal(queued[0].recipient, "owner");
  assert.equal(queued[0].provider, "test", "the test provider records it, never sends");
  assert.equal(queued[0].status, "queued", "queued, not sent");
  assert.equal(queued[0].payload.suggestions, 1, "the digest summarises the count");
  assert.equal(typeof queued[0].payload.oldestAgeHours, "number", "the digest summarises the oldest age");
  // A repeat run the same day queues nothing new.
  const second = await asOrg(ctx.app, orgId, (c) => runScheduler(c, orgId, { job: "voice_suggestion_digest" }));
  assert.equal(second.status, "succeeded");
  assert.equal(second.outcome.suggestions, 1);
  assert.equal(second.outcome.notified, false, "already digested today — no second notification");
  const stillOne = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM notifications WHERE org_id = $1 AND template = 'voice_suggestion_digest'", [orgId]);
    return rows[0].n;
  });
  assert.equal(stillOne, 1, "still exactly one digest notification");
});
