// @botsteam-commerce/commerce-core — Scheduler entry point (Wave 0060,
// Blueprint §61/§69 reorder).
//
// There is NO in-repo scheduler (no setInterval / cron / worker
// anywhere in the repo), and this module does not pretend otherwise:
// it is an explicit, honest run entry point. A run is triggered by
// the admin "Run now" button or the `scripts/run-scheduler.mjs` CLI;
// external scheduling (Cloud Scheduler / cron) is a later ops step.
//
// Each run inserts a scheduler_runs row (status 'running'), runs the
// job, then updates the row to 'succeeded'/'failed' with finished_at
// + outcome JSONB. The partial unique index on open runs per
// (org, job) refuses a second concurrent run of the same job — that
// surfaces as `scheduler_job_already_running`, never a crash.
//
// The thirty-five jobs:
// - notification_flush: flushNotificationQueue (test provider sends
//   are recorded, never real).
// - stale_outbox_probe: the existing webhook_inbox probe from
//   ai-qa.mjs (unapplied payment events + stale outbox rows) —
//   reused, not duplicated.
// - subscription_charges: runSubscriptionCharges from d2c.mjs. It
//   needs a PSP provider, which the caller passes in (the admin
//   route and the CLI build the test provider the same way the D2C
//   admin route does). Without a provider the run is recorded as
//   failed — charges never run without a provider.
// - profit_leakage_detect (Wave 0061): detectProfitLeaks per store
//   for today, in each store's default_currency. Read-only: records
//   leak rows + alerts, changes nothing else.
// - catalog_quality_recompute (Wave 0061): scoreCatalog per store
//   for today. Read-only: records score rows.
// - supplier_risk_score (Wave 0061): scoreSupplierRisk per store
//   for today. Read-only: records score rows + alerts; never
//   suspends a supplier.
// - dunning_retry (Wave 0062): runDunningRetry — one dunning
//   attempt per stuck payment (capture / retry-ready / confirm /
//   cancel-stale), respecting the bounded-autonomy money gate;
//   max 3 retries per order, then needs_manual_review. Customer
//   notices are QUEUED only, never actually sent.
// - promise_accuracy_recompute (Wave 0062):
//   recomputePromiseOutcomes — flips pending promises whose
//   order now has a delivered fulfilment to on_time / late from
//   the recorded delivery date. Read-only apart from the
//   outcome stamp itself.
// - abandoned_cart_mark (Wave 0063): markAbandonedCarts —
//   stale active carts with items flip to 'abandoned' with one
//   retention_events row each. Read-only apart from the status
//   flip and the event row.
// - winback_send (Wave 0063): sendWinbackBatch — detects fresh
//   churn signals and queues one winback offer per open signal
//   (default offer: loyalty points; never a discount the
//   scheduler invents). Messages are QUEUED only, never sent.
// - replenishment_remind (Wave 0063):
//   queueReplenishmentReminders — reminders ahead of a
//   subscription's next charge date or a repeat buyer's computed
//   reorder date. Reminders only, never a charge.
// - usage_metering_rollup (Wave 0064): runUsageMeteringRollup —
//   one saas_usage_daily row per tenant for today, from live
//   counts. Read-only apart from the rollup row itself.
// - saas_trial_expiry (Wave 0064): runSaasTrialExpiry — trialing
//   subscriptions past trial_ends_at activate (with a provider
//   ref) plus a first DRAFT invoice, or cancel without one. No
//   charge is ever attempted.
// - health_scoreboard (Wave 0065): runHealthScoreboard — composite
//   health score per store for today + KPI-vs-threshold breach
//   check with deduped ai_alerts. Read-only apart from the score
//   rows, breach rows and alerts themselves.
// - lifecycle_recompute (Wave 0065): recomputeLifecycle — stage
//   assignment per product from real signals, one legal step at a
//   time. Read-only apart from the stage rows.
// - sentiment_recompute (Wave 0065): recomputeSentiment — lexicon
//   scores over new reviews + per-product daily aggregates.
//   Scores are labelled model-scored; no auto-actions.
// - trend_recompute (Wave 0065): recomputeTrends — internal-demand
//   signals from search events, order lines and quiz sessions.
//   No external feed, no scraping.
// - market_ranking_recompute (Wave 0065):
//   recomputeMarketRankings — cross-country ranking reusing
//   evaluateProductMarket, one ranking per active product.
// - returns_prevention_recompute (Wave 0065):
//   recomputeReturnsPrevention — per-product/per-reason return
//   rates + prevention recommendations. Read-only apart from the
//   recommendation rows.
// - brain_cycle (Wave 0069): runBrainCycle — health scoreboard +
//   one drafted suggestion per top open opportunity. Drafting
//   only: never a money step, approval, or plan execution, and
//   never fails because the LLM is down (rules fallback).
// - whatsapp_cart_recovery_sweep (Wave 0072):
//   runWhatsappCartRecoverySweep — WhatsApp recovery reminders
//   for abandoned carts with an opted-in phone. Messages are
//   QUEUED only, never sent (no WhatsApp transport exists).
//
// - supplier_feed_refresh (Wave 0073):
//   runSupplierFeedRefresh — refreshes all active supplier feeds
//   for the org (RSS/Atom/JSON/sitemap diff-upserts). A failed
//   fetch records a failed run and deletes nothing; no live
//   supplier call is ever made beyond fetching a public feed.
// - telegram_update_poll (Wave 0075):
//   runTelegramUpdatePoll — long-poll Telegram getUpdates ONLY
//   when no webhook is configured (a configured webhook skips
//   with reason telegram_poll_skipped_webhook_configured). No
//   bot or no resolvable token skips fail-closed; the job never
//   fails the run. Offset lives in telegram_bots.last_update_id.
// - tracking_poll (Wave 0074):
//   runTrackingPoll — advance carrier='test' fulfillments one
//   scripted step per run; real poll carriers without a
//   configured row are skipped with a named reason, never a job
//   failure. Terminal fulfillments are never polled.
// - ndr_escalation_scan (Wave 0074):
//   runNdrEscalationScan — open NDR cases past their 48h SLA
//   that were never escalated get one ai_alerts row each and an
//   escalated_at stamp. No notification is queued — there is no
//   real recipient address to send to.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, errors are Error objects with a `.code` property.

import { z } from "zod";
import { flushNotificationQueue, queueNotification } from "./notifications.mjs";
import { runProbe } from "./ai-qa.mjs";
import { runSubscriptionCharges } from "./d2c.mjs";
import { detectProfitLeaks } from "./bi-leakage.mjs";
import { scoreCatalog } from "./bi-catalog-quality.mjs";
import { scoreSupplierRisk } from "./bi-supplier-risk.mjs";
import { runDunningRetry } from "./cx-dunning.mjs";
import { recomputePromiseOutcomes } from "./cx-promises.mjs";
import { markAbandonedCarts, sendWinbackBatch, queueReplenishmentReminders } from "./cx-retention.mjs";
import { runUsageMeteringRollup, runSaasTrialExpiry } from "./saas-billing.mjs";
import { runHealthScoreboard } from "./bi-health.mjs";
import { recomputeLifecycle } from "./bi-lifecycle.mjs";
import { recomputeReturnsPrevention } from "./bi-returns-prevention.mjs";
import { recomputeSentiment } from "./bi-sentiment.mjs";
import { recomputeTrends } from "./bi-trend.mjs";
import { recomputeMarketRankings } from "./bi-market-expansion.mjs";
import { evaluateSlos } from "./reliability-slo.mjs";
import { scanOpsAlerts } from "./reliability-ops-alerts.mjs";
import { runRestoreDrill, drillOwnerPool, endDrillOwnerPool } from "./reliability-dr.mjs";
import { relayOutbox } from "./reliability-dlq.mjs";
import { dryRunRetention } from "./reliability-retention.mjs";
// Wave 0067: preorder capture sweep, B2B collections scan,
// EDI document poll, substitute expiry sweep.
import { sweepPreorderCaptures } from "./preorder.mjs";
import { scanB2bCollections } from "./b2b-depth.mjs";
import { pollEdiDocuments } from "./b2b-edi.mjs";
import { expireSubstituteProposals } from "./substitutes.mjs";
import { runBrainCycle } from "./llm.mjs";
import { getVoiceSuggestions } from "./voice.mjs";
import { runWhatsappCartRecoverySweep } from "./whatsapp.mjs";
import { runSupplierFeedRefresh } from "./supplier-fallbacks.mjs";
import { runTelegramUpdatePoll } from "./telegram.mjs";
import { runTrackingPoll } from "./shipments.mjs";
import { runNdrEscalationScan } from "./ndr.mjs";

function schedulerError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// - voice_suggestion_digest (Wave 0068):
//   runVoiceSuggestionDigest — when the org has spoken voice
//   suggestions still waiting for an owner decision, queue ONE
//   digest notification (test provider: recorded, never sent)
//   summarising the count + the oldest suggestion's age. With no
//   spoken suggestions, nothing is queued. At most one digest per
//   day (idempotency key carries the date), so a second run the
//   same day reports notified: false and queues nothing new.

export const SCHEDULER_JOBS = ["notification_flush", "stale_outbox_probe", "subscription_charges", "profit_leakage_detect", "catalog_quality_recompute", "supplier_risk_score", "dunning_retry", "promise_accuracy_recompute", "abandoned_cart_mark", "winback_send", "replenishment_remind", "usage_metering_rollup", "saas_trial_expiry", "health_scoreboard", "lifecycle_recompute", "sentiment_recompute", "trend_recompute", "market_ranking_recompute", "returns_prevention_recompute", "slo_evaluate", "ops_alerting_scan", "dr_restore_drill", "outbox_relay", "retention_enforce", "preorder_capture_sweep", "b2b_collections_scan", "edi_document_poll", "substitute_expiry_sweep", "brain_cycle", "whatsapp_cart_recovery_sweep", "supplier_feed_refresh", "voice_suggestion_digest", "telegram_update_poll", "tracking_poll", "ndr_escalation_scan"];

const jobSchema = z.enum(SCHEDULER_JOBS);
const listRunsSchema = z.object({
  job: z.enum(SCHEDULER_JOBS).nullable().optional(),
  limit: z.number().int().min(1).max(100).default(20),
});

/** Ensure the thirty-five scheduler_jobs rows exist for the org (enabled by default). */
async function ensureSchedulerJobs(client, orgId) {
  for (const job of SCHEDULER_JOBS) {
    await client.query(
      `INSERT INTO scheduler_jobs (org_id, job) VALUES ($1, $2)
       ON CONFLICT (org_id, job) DO NOTHING`,
      [orgId, job],
    );
  }
}

/** All scheduler jobs for the org, with their enablement + last run. */
export async function listSchedulerJobs(client, orgId) {
  await ensureSchedulerJobs(client, orgId);
  const { rows } = await client.query(
    "SELECT id, org_id, job, enabled, last_run_at, created_at, updated_at FROM scheduler_jobs WHERE org_id = $1 ORDER BY job",
    [orgId],
  );
  return rows;
}

/** Enable or disable one job. Disabled jobs are skipped by runScheduler. */
export async function setSchedulerJobEnabled(client, orgId, job, enabled) {
  const parsedJob = jobSchema.parse(job);
  const parsedEnabled = z.boolean().parse(enabled);
  const { rows: [row] } = await client.query(
    `INSERT INTO scheduler_jobs (org_id, job, enabled) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, job) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()
     RETURNING *`,
    [orgId, parsedJob, parsedEnabled],
  );
  return row;
}

/** Wave 0068: digest for spoken voice suggestions awaiting an
 * owner decision. With none, nothing is queued ({ suggestions: 0,
 * notified: false }). With N, ONE notification is queued via
 * queueNotification (test provider: recorded, never sent)
 * summarising the count + the oldest suggestion's age, and the
 * run reports { suggestions: N, notified: true }. At most one
 * digest per day: the idempotency key carries the date, so a
 * repeat run the same day reports notified: false and queues
 * nothing new. */
async function runVoiceSuggestionDigest(client, orgId) {
  const spoken = await getVoiceSuggestions(client, orgId);
  if (spoken.length === 0) {
    return { suggestions: 0, notified: false };
  }
  // getVoiceSuggestions orders newest first, so the oldest is last.
  const oldest = spoken[spoken.length - 1];
  const oldestAgeHours = Math.round(((Date.now() - new Date(oldest.createdAt).getTime()) / 3600000) * 10) / 10;
  const date = new Date().toISOString().slice(0, 10);
  const idempotencyKey = `voice-suggestion-digest:${date}`;
  const { rows: [already] } = await client.query(
    "SELECT id FROM notifications WHERE org_id = $1 AND idempotency_key = $2",
    [orgId, idempotencyKey],
  );
  if (already) {
    return { suggestions: spoken.length, notified: false, oldestAgeHours };
  }
  await queueNotification(client, orgId, {
    channel: "email",
    template: "voice_suggestion_digest",
    recipient: "owner",
    payload: { suggestions: spoken.length, oldestCreatedAt: oldest.createdAt, oldestAgeHours },
    idempotencyKey,
    provider: "test",
  });
  return { suggestions: spoken.length, notified: true, oldestAgeHours };
}

async function runJob(client, orgId, job, { provider, fetchImpl = null, resolveSecret = null } = {}) {  if (job === "notification_flush") {
    return flushNotificationQueue(client, orgId, {});
  }
  if (job === "stale_outbox_probe") {
    const probe = await runProbe(client, orgId, "webhook_inbox");
    return { probe: probe.probe, status: probe.status, evidence: probe.evidence, incidentId: probe.incidentId };
  }
  if (job === "subscription_charges") {
    if (!provider) {
      throw schedulerError(
        "subscription_charges_provider_required",
        "subscription charges need a PSP provider — pass one to runScheduler; charges never run without a provider",
      );
    }
    const results = await runSubscriptionCharges(client, orgId, { provider });
    return {
      total: results.length,
      charged: results.filter((r) => r.status === "charged").length,
      failed: results.filter((r) => r.status === "failed").length,
      skipped: results.filter((r) => r.status === "skipped").length,
      results,
    };
  }
  if (job === "profit_leakage_detect" || job === "catalog_quality_recompute" || job === "supplier_risk_score") {
    const date = new Date().toISOString().slice(0, 10);
    const { rows: stores } = await client.query(
      "SELECT id, default_currency FROM stores WHERE org_id = $1 ORDER BY created_at",
      [orgId],
    );
    const results = [];
    for (const store of stores) {
      if (job === "profit_leakage_detect") {
        const detected = await detectProfitLeaks(client, orgId, { storeId: store.id, date, currency: store.default_currency });
        results.push({ storeId: store.id, leaks: detected.leaks.length, totalMinor: detected.totalMinor });
      } else if (job === "catalog_quality_recompute") {
        const scored = await scoreCatalog(client, orgId, { storeId: store.id, date });
        results.push({ storeId: store.id, scored: scored.scored, averageScore: scored.averageScore });
      } else {
        const scored = await scoreSupplierRisk(client, orgId, { storeId: store.id, date });
        results.push({ storeId: store.id, scored: scored.scored, alertsOpened: scored.alertsOpened });
      }
    }
    return { stores: stores.length, results };
  }
  if (job === "dunning_retry") {
    // The PSP provider drives money-moving captures; without one
    // those attempts record needs_manual_review instead of
    // failing — the gate, not the job, decides.
    return runDunningRetry(client, orgId, { provider: provider ?? null });
  }
  if (job === "promise_accuracy_recompute") {
    return recomputePromiseOutcomes(client, orgId);
  }
  if (job === "abandoned_cart_mark") {
    return markAbandonedCarts(client, orgId, {});
  }
  if (job === "winback_send") {
    return sendWinbackBatch(client, orgId, {});
  }
  if (job === "replenishment_remind") {
    return queueReplenishmentReminders(client, orgId, {});
  }
  if (job === "usage_metering_rollup") {
    return runUsageMeteringRollup(client, orgId);
  }
  if (job === "saas_trial_expiry") {
    return runSaasTrialExpiry(client, orgId);
  }
  if (job === "health_scoreboard") {
    return runHealthScoreboard(client, orgId, {});
  }
  if (job === "lifecycle_recompute" || job === "returns_prevention_recompute") {
    // Both engines require a storeId (requireId) — run per store,
    // BI Wave 1 pattern. No stores means an empty result, never a
    // failed run.
    const { rows: stores } = await client.query(
      "SELECT id FROM stores WHERE org_id = $1 ORDER BY created_at",
      [orgId],
    );
    const results = [];
    for (const store of stores) {
      if (job === "lifecycle_recompute") {
        results.push(await recomputeLifecycle(client, orgId, { storeId: store.id }));
      } else {
        results.push(await recomputeReturnsPrevention(client, orgId, { storeId: store.id }));
      }
    }
    return { stores: stores.length, results };
  }
  if (job === "sentiment_recompute") {
    return recomputeSentiment(client, orgId, {});
  }
  if (job === "trend_recompute") {
    return recomputeTrends(client, orgId, {});
  }
  if (job === "market_ranking_recompute") {
    return recomputeMarketRankings(client, orgId, {});
  }
  // --- Wave 0066: reliability jobs ---
  if (job === "slo_evaluate") {
    return evaluateSlos(client, orgId, {});
  }
  if (job === "ops_alerting_scan") {
    return scanOpsAlerts(client, orgId, {});
  }
  if (job === "dr_restore_drill") {
    // The drill needs a CREATEDB-capable connection, which the app
    // pool does not have: provision DRILL_DATABASE_URL (a
    // connection string for a CREATEDB user) to run real drills.
    // Without it the drill fails closed with
    // drill_owner_connection_missing and records that, never a
    // silent pass.
    const owner = drillOwnerPool();
    try {
      return await runRestoreDrill(client, orgId, { owner });
    } finally {
      await endDrillOwnerPool(owner);
    }
  }
  if (job === "outbox_relay") {
    // Registered outbox consumers, by destination. Today NO
    // consumer is registered anywhere: the only destinations
    // written (order-capture, refunds) are 'supplier-fulfillment'
    // and no consumer for it exists, so the relay fails those
    // rows with the named reason no_registered_consumer and they
    // exhaust retries into the DLQ, re-driveable by the owner
    // once a consumer is registered. No consumer is invented.
    const deliver = async ({ destination }) => {
      const error = new Error(`no registered consumer for outbox destination ${destination}`);
      error.code = "no_registered_consumer";
      throw error;
    };
    return relayOutbox(client, orgId, { deliver });
  }
  if (job === "retention_enforce") {
    // Produces the dry-run report (counts per data class under
    // the owner's enabled policies). Deletion/anonymization is
    // NEVER automatic: the owner executes a specific dry-run row
    // from the admin retention page.
    return dryRunRetention(client, orgId);
  }
  if (job === "preorder_capture_sweep") {
    // Captures due charge-on-ship preorder holds (available_from
    // reached). Needs the PSP provider, like subscription_charges:
    // without one the run is recorded as failed — captures never
    // run without a provider.
    if (!provider) {
      throw schedulerError(
        "preorder_capture_sweep_provider_required",
        "preorder capture sweep needs a PSP provider — pass one to runScheduler; captures never run without a provider",
      );
    }
    return sweepPreorderCaptures(client, orgId, provider);
  }
  if (job === "b2b_collections_scan") {
    // Opens/updates collections cases for newly overdue B2B
    // receivables (aging buckets from real PO due dates).
    return scanB2bCollections(client, orgId);
  }
  if (job === "edi_document_poll") {
    // No live EDI partner exists: records no_partner_configured
    // and writes nothing — never fakes a partner exchange.
    return pollEdiDocuments(client, orgId);
  }
  if (job === "substitute_expiry_sweep") {
    // Expires stale substitute proposals (accepted-but-undecided
    // past the expiry window).
    return expireSubstituteProposals(client, orgId);
  }
  if (job === "brain_cycle") {
    // Wave 0069: one LLM brain cycle — health scoreboard + drafted
    // suggestions. runBrainCycle never throws for LLM downtime (it
    // falls back to rules text and marks the cycle done), so the
    // dispatch needs no extra guard here.
    return runBrainCycle(client, orgId, {});
  }
  if (job === "whatsapp_cart_recovery_sweep") {
    // Wave 0072: WhatsApp recovery reminders for abandoned carts
    // with an opted-in phone. QUEUED only, never sent — no
    // WhatsApp transport exists in this wave.
    return runWhatsappCartRecoverySweep(client, orgId, {});
  }
  if (job === "supplier_feed_refresh") {
    // Wave 0073: refresh all active supplier feeds for the org.
    // Diff-upserts only; a failed fetch records a failed run and
    // deletes nothing.
    return runSupplierFeedRefresh(client, orgId, {});
  }
  if (job === "voice_suggestion_digest") {
    // Wave 0068: one digest notification for the org's spoken
    // voice suggestions still awaiting an owner decision. QUEUED
    // only, never sent (test provider records it).
    return runVoiceSuggestionDigest(client, orgId);
  }
  if (job === "telegram_update_poll") {
    // Wave 0075: long-poll Telegram getUpdates when no webhook
    // is configured. The poll itself never throws for a missing
    // bot / token / transport — it skips with a named reason.
    // runScheduler accepts optional fetchImpl / resolveSecret
    // via opts, so tests and the CLI can inject a stub fetch
    // and a vault resolver.
    return runTelegramUpdatePoll(client, orgId, { fetchImpl: fetchImpl ?? null, resolveSecret: resolveSecret ?? null });
  }
  if (job === "tracking_poll") {
    // Wave 0074: advance test-carrier shipments one scripted
    // step; real poll carriers without a configured row are
    // skipped with a named reason — the job never throws for
    // missing config.
    return runTrackingPoll(client, orgId, {});
  }
  if (job === "ndr_escalation_scan") {
    // Wave 0074: escalate open NDR cases past their 48h SLA
    // (one ai_alerts row each). The scan never throws for
    // missing config — with no overdue cases it escalates none.
    return runNdrEscalationScan(client, orgId, {});
  }
  throw schedulerError("invalid_scheduler_job", `unknown scheduler job: ${job}`);
}

async function runOneJob(client, orgId, job, opts = {}) {
  const parsedJob = jobSchema.parse(job);
  await ensureSchedulerJobs(client, orgId);
  const { rows: [jobRow] } = await client.query(
    "SELECT enabled FROM scheduler_jobs WHERE org_id = $1 AND job = $2",
    [orgId, parsedJob],
  );
  if (jobRow && jobRow.enabled === false) {
    return { job: parsedJob, status: "skipped", outcome: { skipped: true, reason: "job disabled" }, runId: null };
  }
  let run;
  try {
    const { rows: [inserted] } = await client.query(
      "INSERT INTO scheduler_runs (org_id, job, status) VALUES ($1, $2, 'running') RETURNING *",
      [orgId, parsedJob],
    );
    run = inserted;
  } catch (err) {
    if (err.code === "23505") {
      throw schedulerError(
        "scheduler_job_already_running",
        `scheduler job ${parsedJob} already has a run in progress for this org`,
      );
    }
    throw err;
  }
  let outcome;
  let status;
  try {
    outcome = await runJob(client, orgId, parsedJob, opts);
    status = "succeeded";
  } catch (err) {
    status = "failed";
    outcome = { error: err.code ?? "scheduler_job_error", message: err.message };
  }
  await client.query(
    "UPDATE scheduler_runs SET status = $1, finished_at = now(), outcome = $2::jsonb WHERE id = $3",
    [status, JSON.stringify(outcome), run.id],
  );
  await client.query(
    "UPDATE scheduler_jobs SET last_run_at = now(), updated_at = now() WHERE org_id = $1 AND job = $2",
    [orgId, parsedJob],
  );
  return { job: parsedJob, status, outcome, runId: run.id };
}

/**
 * Run one job, or all enabled jobs when `job` is omitted. A single
 * job returns `{ job, status, outcome, runId }`; running all returns
 * an array of one such result per job (disabled jobs report
 * `status: 'skipped'` with `runId: null` and write no run row). A job that fails is
 * recorded as failed and returned, not thrown — the other jobs
 * still run. A concurrent run of the same job throws
 * `scheduler_job_already_running`.
 *
 * `provider` is the PSP provider for the subscription_charges and
 * preorder_capture_sweep jobs; without it those jobs record a
 * failed run (charges/captures never run without a provider).
 * `fetchImpl` / `resolveSecret` are for telegram_update_poll
 * (Wave 0075): an injectable fetch and vault resolver for the
 * Telegram long-poll; without them the poll skips fail-closed.
 */
export async function runScheduler(client, orgId, { job = null, provider = null, fetchImpl = null, resolveSecret = null } = {}) {
  if (job !== null && job !== undefined) {
    return runOneJob(client, orgId, job, { provider, fetchImpl, resolveSecret });
  }
  await ensureSchedulerJobs(client, orgId);
  const results = [];
  for (const next of SCHEDULER_JOBS) {
    results.push(await runOneJob(client, orgId, next, { provider, fetchImpl, resolveSecret }));
  }
  return results;
}

/** Scheduler run records, newest first. */
export async function listSchedulerRuns(client, orgId, input = {}) {
  const { job, limit } = listRunsSchema.parse(input ?? {});
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (job) {
    params.push(job);
    conditions.push(`job = $${params.length}`);
  }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT id, org_id, job, status, started_at, finished_at, outcome, created_at
     FROM scheduler_runs WHERE ${conditions.join(" AND ")}
     ORDER BY started_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows;
}
