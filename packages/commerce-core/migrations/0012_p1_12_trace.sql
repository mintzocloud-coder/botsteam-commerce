-- P1-12 migration: observability — trace IDs.
-- Authority for DDL + RLS. packages/commerce-core/src/schema.mjs is the
-- typed mirror; src/trace.test.mjs asserts they match (drift test).
--
-- A trace ID is the thread that ties one request to everything it
-- touched. The API accepts a client-supplied X-Trace-Id (or mints
-- one), echoes it on every response, carries it into the database
-- as transaction-local app.trace_id, records one span per
-- authenticated request, and stamps it on the audit rows the
-- request wrote. When something goes wrong, the trace ID is the
-- one value the operator pastes into a query to see the whole story.
--
-- trace_events is a span log, append-only like audit_events: a span
-- is recorded COMPLETE (one INSERT with started_at + ended_at) once
-- the unit of work finishes. A long-running worker records its span
-- when the work finishes (or records a 'started' span and a
-- 'finished' span as separate rows sharing one span_id in P2).
-- duration_ms is GENERATED from the timestamps — never written.
--
-- Spans are recorded ONLY for authenticated requests (org known).
-- Anonymous requests (health, 401s) still get a trace ID in the
-- response header, but no database span — keeping the span table
-- strictly tenant-scoped (org_id NOT NULL, RLS FORCED) is worth
-- more than logging anonymous probes.
--
-- Scrubbing rule: attributes JSONB must NEVER contain secrets,
-- tokens, PAN, CVV, or full card numbers. A span records WHAT
-- happened and HOW LONG it took, never the credentials it used.

-- ---- trace_events ----
CREATE TABLE IF NOT EXISTS trace_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  trace_id TEXT NOT NULL CHECK (length(trace_id) >= 1 AND length(trace_id) <= 128),
  span_id TEXT NOT NULL CHECK (length(span_id) >= 1 AND length(span_id) <= 64),
  parent_span_id TEXT,
  service TEXT NOT NULL CHECK (length(service) > 0),
  operation TEXT NOT NULL CHECK (length(operation) > 0),
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  duration_ms INTEGER GENERATED ALWAYS AS (
    CASE WHEN ended_at IS NULL THEN NULL
    ELSE CAST(EXTRACT(EPOCH FROM (ended_at - started_at)) * 1000 AS INTEGER) END
  ) STORED,
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error')),
  error_code TEXT,
  attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, trace_id, span_id)
);
CREATE INDEX IF NOT EXISTS trace_events_org_trace_idx ON trace_events (org_id, trace_id);
CREATE INDEX IF NOT EXISTS trace_events_trace_started_idx ON trace_events (trace_id, started_at);

-- Spans are facts: never edited, never deleted.
CREATE OR REPLACE FUNCTION prevent_trace_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'trace_events are append-only: spans are never edited or deleted';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS prevent_trace_change ON trace_events;
CREATE TRIGGER prevent_trace_change BEFORE UPDATE OR DELETE ON trace_events
  FOR EACH ROW EXECUTE FUNCTION prevent_trace_change();

-- ---- audit_events: stamp the trace that caused the row ----
ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS trace_id TEXT;

-- ---- row-level security ----
ALTER TABLE trace_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE trace_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_isolation ON trace_events;
CREATE POLICY org_isolation ON trace_events FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

GRANT USAGE ON SCHEMA public TO commerce_app;
GRANT SELECT, INSERT ON trace_events TO commerce_app;
GRANT SELECT, INSERT ON audit_events TO commerce_app;
