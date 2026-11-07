// @botsteam-commerce/commerce-core — trace IDs.
//
// One trace ID threads a request through everything it touched:
// the API echoes it on the response, the database carries it as
// transaction-local app.trace_id, spans record what happened and
// how long it took, and audit rows stamp it so the story can be
// replayed from one value.
//
// Rules:
//   * A trace ID is opaque correlation data — never a secret, never
//     a credential. Client-supplied values are validated (printable
//     ASCII, 1..128 chars); an invalid one is replaced, never
//     rejected — a bad trace ID is not the client's business error.
//   * Span attributes must NEVER contain secrets, tokens, PAN, CVV,
//     or full card numbers. A span records WHAT happened and HOW
//     LONG, never the credentials it used.
import { randomUUID, randomBytes } from "node:crypto";
import { traceSpanSchema } from "./validation.mjs";

/** Mint a fresh trace ID (a UUID). */
export function newTraceId() {
  return randomUUID();
}

/** Mint a fresh span ID (16 hex chars). */
export function newSpanId() {
  return randomBytes(8).toString("hex");
}

/** A client-supplied trace ID is usable only if it is printable ASCII, 1..128 chars. */
export function isValidTraceId(value) {
  return typeof value === "string" && value.length >= 1 && value.length <= 128 && /^[\x20-\x7e]+$/.test(value);
}

/** Return the supplied trace ID when valid, else mint a fresh one. */
export function coerceTraceId(value) {
  return isValidTraceId(value) ? value : newTraceId();
}

/** Carry the trace ID into the transaction (like app.org_id). */
export async function setTraceId(client, traceId) {
  await client.query("SELECT set_config('app.trace_id', $1, true)", [traceId]);
}

/** Read the trace ID carried by the transaction ('' when unset). */
export async function getTraceId(client) {
  const { rows } = await client.query("SELECT current_setting('app.trace_id', true) AS trace_id");
  return rows[0].trace_id;
}

/**
 * Record one complete span (started_at + ended_at together).
 * Spans are append-only — there is no update path.
 */
export async function recordSpan(client, span) {
  const parsed = traceSpanSchema.parse(span);
  const { rows } = await client.query(
    `INSERT INTO trace_events (org_id, trace_id, span_id, parent_span_id, service, operation, started_at, ended_at, status, error_code, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
     RETURNING id, duration_ms`,
    [
      parsed.orgId,
      parsed.traceId,
      parsed.spanId,
      parsed.parentSpanId ?? null,
      parsed.service,
      parsed.operation,
      parsed.startedAt,
      parsed.endedAt ?? null,
      parsed.status,
      parsed.errorCode ?? null,
      JSON.stringify(parsed.attributes),
    ],
  );
  return rows[0];
}
