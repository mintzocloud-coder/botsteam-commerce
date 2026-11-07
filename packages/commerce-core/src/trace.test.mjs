import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  newTraceId,
  newSpanId,
  isValidTraceId,
  coerceTraceId,
  setTraceId,
  getTraceId,
  recordSpan,
} from "./index.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";

// Real-Postgres tests for P1-12. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
// Test files run serially (root test script: --test-concurrency=1) because
// every file resets the same disposable database.

const TABLES = ["trace_events"];
const EXPECTED_COLUMNS = {
  trace_events: ["id", "org_id", "trace_id", "span_id", "parent_span_id", "service", "operation", "started_at", "ended_at", "duration_ms", "status", "error_code", "attributes", "created_at"],
};

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function insertOrg(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
}

test("p1-12: migration creates trace_events with the expected columns (drift check)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 1, "trace_events must exist");
  assert.equal(rows[0].cols, EXPECTED_COLUMNS.trace_events.join(","), "columns of trace_events");
});

test("p1-12: RLS is enabled AND forced on trace_events; audit_events carries trace_id", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = 'trace_events'",
  );
  assert.equal(rows[0].relrowsecurity, true, "RLS enabled");
  assert.equal(rows[0].relforcerowsecurity, true, "RLS forced");
  const { rows: policies } = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = 'trace_events' AND policyname = 'org_isolation'",
  );
  assert.equal(policies.length, 1, "org_isolation policy on trace_events");
  const { rows: cols } = await ctx.app.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'audit_events' AND column_name = 'trace_id'",
  );
  assert.equal(cols.length, 1, "audit_events.trace_id exists");
});

test("p1-12: trace ids — formats, validation, coerce replaces invalid values", { skip: !hasDb && skipReason }, () => {
  assert.match(newTraceId(), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.match(newSpanId(), /^[0-9a-f]{16}$/);
  assert.equal(isValidTraceId("order-flow-123"), true);
  assert.equal(isValidTraceId(""), false);
  assert.equal(isValidTraceId("x".repeat(129)), false);
  assert.equal(isValidTraceId("bad\nnewline"), false);
  assert.equal(isValidTraceId(undefined), false);
  assert.equal(coerceTraceId("client-trace-1"), "client-trace-1", "a valid client id is kept");
  assert.notEqual(coerceTraceId("bad\nid"), "bad\nid", "an invalid client id is replaced");
  assert.match(coerceTraceId("bad\nid"), /^[0-9a-f-]{36}$/i);
});

test("p1-12: app.trace_id rides the transaction like app.org_id", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "trace-ctx"));
  const seen = await asOrg(ctx.app, orgId, async (client) => {
    await setTraceId(client, "trace-ctx-1");
    return getTraceId(client);
  });
  assert.equal(seen, "trace-ctx-1");
  const unset = await asOrg(ctx.app, orgId, async (client) => getTraceId(client));
  assert.equal(unset, "", "a fresh transaction carries no trace id");
});

test("p1-12: recordSpan — one insert, duration generated, append-only", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, "trace-span"));
  const traceId = newTraceId();
  const spanId = newSpanId();
  const started = new Date("2026-11-07T12:00:00.000Z");
  const ended = new Date("2026-11-07T12:00:01.500Z");
  const inserted = await asOrg(ctx.app, orgId, async (client) => {
    await setTraceId(client, traceId);
    return recordSpan(client, {
      orgId,
      traceId,
      spanId,
      service: "api",
      operation: "POST /v1/carts",
      startedAt: started,
      endedAt: ended,
      status: "ok",
      attributes: { cart_id: randomUUID() },
    });
  });
  assert.equal(inserted.duration_ms, 1500, "duration is generated from the timestamps");
  const row = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT * FROM trace_events WHERE trace_id = $1", [traceId]);
    return rows[0];
  });
  assert.equal(row.span_id, spanId);
  assert.equal(row.service, "api");
  assert.equal(row.operation, "POST /v1/carts");
  assert.equal(row.status, "ok");
  assert.equal(row.attributes.cart_id.length, 36);
  // Spans are facts: an UPDATE raises.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("UPDATE trace_events SET status = 'error' WHERE id = $1", [inserted.id]),
      /append-only/,
    );
  });
  // A duplicate (org, trace, span) is refused.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      recordSpan(client, { orgId, traceId, spanId, service: "api", operation: "POST /v1/carts", startedAt: started, endedAt: ended }),
      /duplicate key/,
    );
  });
});

test("p1-12: RLS isolation — spans are per-org", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  for (const [orgId, slug] of [[orgA, "trace-a"], [orgB, "trace-b"]]) {
    await asOrg(ctx.app, orgId, (c) => insertOrg(c, orgId, slug));
    await asOrg(ctx.app, orgId, async (client) => {
      await recordSpan(client, {
        orgId,
        traceId: newTraceId(),
        spanId: newSpanId(),
        service: "api",
        operation: "GET /health",
        startedAt: new Date(),
        endedAt: new Date(),
      });
    });
  }
  for (const orgId of [orgA, orgB]) {
    const n = await asOrg(ctx.app, orgId, async (client) => {
      const { rows } = await client.query("SELECT COUNT(*)::int AS n FROM trace_events");
      return rows[0].n;
    });
    assert.equal(n, 1, "org sees only its own span");
  }
  const none = await asOrg(ctx.app, null, async (client) => {
    const { rows } = await client.query("SELECT COUNT(*)::int AS n FROM trace_events");
    return rows[0].n;
  });
  assert.equal(none, 0, "unset session sees no spans");
});
