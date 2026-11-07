// @botsteam-commerce/ai — job + content lifecycle (Phase 6 workstream A).
//
// Jobs and contents walk the seeded state machines only. A transition
// that has no seeded pair returns null (the caller turns it into a 404
// or a 409); it never throws, never writes, and never invents an edge.
// The provider is validated at creation: only KNOWN_PROVIDERS can be
// queued, so a job for a provider with no adapter and no vault ref
// cannot exist. Running a job (calling the provider and storing its
// output) is the caller's job — this module owns the rows and the
// machine, not the model call.

import { aiContentInsertSchema, aiJobInsertSchema } from "../../commerce-core/src/validation.mjs";
import { KNOWN_PROVIDERS } from "./index.mjs";

function aiError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Queue a generation job. Born 'queued'. Unknown provider = refused. */
export async function createAiJob(client, orgId, input) {
  const parsed = aiJobInsertSchema.parse(input);
  if (!KNOWN_PROVIDERS.includes(parsed.provider)) {
    throw aiError("unknown_provider", `provider '${parsed.provider}' is not registered`);
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO ai_jobs (org_id, store_id, kind, provider, status, input)
     VALUES ($1, $2, $3, $4, 'queued', $5::jsonb)
     RETURNING id, kind, provider, status`,
    [orgId, parsed.storeId ?? null, parsed.kind, parsed.provider, JSON.stringify(parsed.input)],
  );
  return row;
}

async function transition(client, table, entity, id, toStatus, extra = {}) {
  const { rows: [row] } = await client.query(`SELECT id, status FROM ${table} WHERE id = $1`, [id]);
  if (!row) return null;
  const { rows: [edge] } = await client.query(
    "SELECT 1 FROM state_transitions WHERE entity = $1 AND from_status IS NOT DISTINCT FROM $2 AND to_status = $3",
    [entity, row.status, toStatus],
  );
  if (!edge) return null;
  const sets = ["status = $1", "updated_at = now()"];
  const values = [toStatus];
  if (extra.output !== undefined) {
    values.push(JSON.stringify(extra.output));
    sets.push(`output = $${values.length}::jsonb`);
  }
  if (extra.error !== undefined) {
    values.push(extra.error);
    sets.push(`error = $${values.length}`);
  }
  if (extra.costMinor !== undefined) {
    values.push(extra.costMinor);
    sets.push(`cost_minor = $${values.length}`);
  }
  values.push(id);
  const { rows: [updated] } = await client.query(
    `UPDATE ${table} SET ${sets.join(", ")} WHERE id = $${values.length} RETURNING id, status`,
    values,
  );
  return updated;
}

/**
 * Move a job along the machine. `extra` may carry output (on
 * succeeded), error (on failed) and costMinor (what the provider
 * charged). Returns the job, or null when the edge does not exist or
 * the job is not this org's.
 */
export async function transitionAiJob(client, jobId, toStatus, extra = {}) {
  return transition(client, "ai_jobs", "ai_jobs", jobId, toStatus, extra);
}

/** Create a generated artefact. Born 'draft' — never live. */
export async function createAiContent(client, orgId, input) {
  const parsed = aiContentInsertSchema.parse(input);
  const { rows: [row] } = await client.query(
    `INSERT INTO ai_contents (org_id, store_id, kind, subject_type, subject_id, job_id, body, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'draft')
     RETURNING id, kind, subject_type, status`,
    [orgId, parsed.storeId ?? null, parsed.kind, parsed.subjectType, parsed.subjectId ?? null, parsed.jobId ?? null, JSON.stringify(parsed.body)],
  );
  return row;
}

/**
 * Move a content along the machine (draft -> approved -> published,
 * draft/approved -> rejected). Returns the content, or null when the
 * edge does not exist or the content is not this org's.
 */
export async function transitionAiContent(client, contentId, toStatus) {
  return transition(client, "ai_contents", "ai_contents", contentId, toStatus);
}
