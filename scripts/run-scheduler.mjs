// Scheduler CLI trigger (Wave 0060): runs the scheduler jobs for one
// org, once, then exits. There is no in-repo scheduler (no
// setInterval / cron / worker anywhere) — this script IS the entry
// point an external scheduler (Cloud Scheduler / cron) calls.
//
//   DATABASE_URL=postgres://... node scripts/run-scheduler.mjs <org-id> [job]
//
// - <org-id> is required (a UUID). [job] is optional: one of
//   notification_flush, stale_outbox_probe, subscription_charges;
//   omitted = run all enabled jobs.
// - Prints one JSON line per job run ({ job, status, outcome }) and
//   exits 0 when every run succeeded or was skipped, 1 otherwise.
// - The subscription_charges job runs through the PSP test provider
//   (same construction as the D2C admin route) — charges never run
//   without a provider.
//
// Fails closed: no DATABASE_URL or no org id, no run.
import pg from "pg";
import { runScheduler, SCHEDULER_JOBS } from "@botsteam-commerce/commerce-core";
import { createTestProvider } from "@botsteam-commerce/psp";

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error("DATABASE_URL is not set — refusing to run the scheduler");
  process.exit(1);
}

const [orgId, job] = process.argv.slice(2);
if (!orgId) {
  console.error("usage: DATABASE_URL=postgres://... node scripts/run-scheduler.mjs <org-id> [job]");
  console.error(`jobs: ${SCHEDULER_JOBS.join(", ")} (omit the job to run all enabled jobs)`);
  process.exit(1);
}
if (job && !SCHEDULER_JOBS.includes(job)) {
  console.error(`unknown job: ${job} (want one of ${SCHEDULER_JOBS.join(", ")})`);
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
try {
  const provider = createTestProvider({ webhookSecret: process.env.PSP_TEST_WEBHOOK_SECRET ?? "scheduler-cli-secret" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    const results = await runScheduler(client, orgId, { job: job ?? null, provider });
    await client.query("COMMIT");
    const list = Array.isArray(results) ? results : [results];
    for (const result of list) console.log(JSON.stringify(result));
    const failed = list.some((r) => r.status === "failed");
    process.exit(failed ? 1 : 0);
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.code === "scheduler_job_already_running") {
      console.error(`refused: ${err.message}`);
      process.exit(2);
    }
    throw err;
  } finally {
    client.release();
  }
} finally {
  await pool.end();
}
