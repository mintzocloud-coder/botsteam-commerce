// @botsteam-commerce/commerce-core — Phase 4 v2, system 1:
// Business Memory.
//
// The persistent business knowledge the manager reasons from:
// facts it learned (sales history, decisions, supplier
// performance, failed experiments, successful products, goals).
// Every memory carries a source — which record or run it came
// from — because a memory with no source is a rumour, and the
// manager never reasons from rumours. A confidence 0-100 says
// how sure the record is; an expiry says when the fact stops
// being true (a price, a season, a supplier's terms). Expired
// memories are never returned by recall — they stay in the table
// until the owner deletes them, so nothing is silently lost.

export const MEMORY_KINDS = ["fact", "decision", "lesson", "goal", "supplier_note"];

function memoryError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export async function recordMemory(client, orgId, { storeId = null, kind, title, facts = {}, source, confidence = 50, expiresAt = null }) {
  if (!MEMORY_KINDS.includes(kind)) throw memoryError("unknown_memory_kind", `unknown memory kind: ${kind}`);
  if (typeof title !== "string" || title.trim().length < 1 || title.trim().length > 200) {
    throw memoryError("invalid_memory_title", "a memory needs a title of 1-200 characters");
  }
  if (typeof source !== "string" || source.trim().length < 1 || source.trim().length > 500) {
    throw memoryError("memory_needs_source", "a memory needs a source — which record or run it came from");
  }
  if (!Number.isInteger(confidence) || confidence < 0 || confidence > 100) {
    throw memoryError("invalid_memory_confidence", "confidence must be an integer 0-100");
  }
  if (facts === null || typeof facts !== "object" || Array.isArray(facts)) {
    throw memoryError("invalid_memory_facts", "facts must be a JSON object");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO ai_memories (org_id, store_id, kind, title, facts, source, confidence, expires_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8) RETURNING id, kind, title, facts, source, confidence, expires_at, created_at`,
    [orgId, storeId, kind, title.trim(), JSON.stringify(facts), source.trim(), confidence, expiresAt],
  );
  return row;
}

export async function recallMemories(client, orgId, { storeId = null, kind = null, minConfidence = 0 } = {}) {
  const { rows } = await client.query(
    `SELECT id, store_id, kind, title, facts, source, confidence, expires_at, created_at
     FROM ai_memories
     WHERE ($1::uuid IS NULL OR store_id IS NULL OR store_id = $1::uuid)
       AND ($2::text IS NULL OR kind = $2::text)
       AND confidence >= $3::int
       AND (expires_at IS NULL OR expires_at > now())
     ORDER BY confidence DESC, created_at DESC`,
    [storeId, kind, minConfidence],
  );
  return rows;
}

export async function forgetMemory(client, orgId, memoryId) {
  const { rowCount } = await client.query("DELETE FROM ai_memories WHERE id = $1", [memoryId]);
  if (rowCount === 0) throw memoryError("memory_not_found", "no such memory");
  return { deleted: true };
}

export async function countMemories(client, orgId) {
  const { rows: [row] } = await client.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE expires_at IS NOT NULL AND expires_at <= now())::int AS expired
     FROM ai_memories`,
  );
  return row;
}
