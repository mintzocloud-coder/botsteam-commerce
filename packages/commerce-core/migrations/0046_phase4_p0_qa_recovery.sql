-- 0046_phase4_p0_qa_recovery.sql — Enterprise P0, module 3:
-- Autonomous QA & Recovery.
--
-- The system probes itself: checkout flow, PSP connectivity, supplier
-- sync freshness, webhook inbox, settlement import, AI job failures,
-- stuck payments (extends P3-06). A probe failure opens an incident
-- with severity, diagnosis (which layer failed, with the evidence),
-- and a safe recovery: idempotent retry, failover to a verified
-- fallback, or a clean rollback — never a blind retry of a money
-- call. Recovery actions are recorded and audited; anything
-- money-moving still needs the authority rules (a bounded-autonomy
-- policy; observe-only or no policy refuses the capture/release).
--
-- 18 new machine rows (state total 253 -> 271):
--   ai_incidents: NULL->open, open->investigating, open->resolved,
--     open->ignored, investigating->recovering, investigating->resolved,
--     investigating->ignored, recovering->resolved, recovering->failed,
--     recovering->investigating, recovering->ignored, failed->investigating,
--     failed->ignored (13)
--   ai_recoveries: NULL->pending, pending->running, pending->cancelled,
--     running->succeeded, running->failed (5)
-- ai_probes is append-only outcome history (pass/fail at a time) —
-- it has no status machine, like ai_events.

CREATE TABLE IF NOT EXISTS ai_incidents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE SET NULL,
  probe TEXT NOT NULL CHECK (probe IN ('checkout_flow', 'psp_connectivity', 'supplier_sync', 'webhook_inbox', 'settlement_import', 'ai_jobs', 'stuck_payments')),
  severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'investigating', 'recovering', 'resolved', 'failed', 'ignored')),
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 300),
  diagnosis JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_incidents_org_status_idx ON ai_incidents (org_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_incidents_org_probe_idx ON ai_incidents (org_id, probe, created_at DESC);
ALTER TABLE ai_incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_incidents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_incidents;
CREATE POLICY org_isolation ON ai_incidents FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_incidents TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_probes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE SET NULL,
  probe TEXT NOT NULL CHECK (probe IN ('checkout_flow', 'psp_connectivity', 'supplier_sync', 'webhook_inbox', 'settlement_import', 'ai_jobs', 'stuck_payments')),
  status TEXT NOT NULL CHECK (status IN ('pass', 'fail')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  incident_id UUID REFERENCES ai_incidents (id) ON DELETE SET NULL,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_probes_org_probe_checked_idx ON ai_probes (org_id, probe, checked_at DESC);
ALTER TABLE ai_probes ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_probes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_probes;
CREATE POLICY org_isolation ON ai_probes FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_probes TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_recoveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  incident_id UUID NOT NULL REFERENCES ai_incidents (id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('retry', 'failover', 'rollback', 'escalate')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')),
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_recoveries_org_incident_idx ON ai_recoveries (org_id, incident_id, created_at DESC);
ALTER TABLE ai_recoveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_recoveries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_recoveries;
CREATE POLICY org_isolation ON ai_recoveries FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_recoveries TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('ai_incidents', NULL, 'open'),
  ('ai_incidents', 'open', 'investigating'),
  ('ai_incidents', 'open', 'resolved'),
  ('ai_incidents', 'open', 'ignored'),
  ('ai_incidents', 'investigating', 'recovering'),
  ('ai_incidents', 'investigating', 'resolved'),
  ('ai_incidents', 'investigating', 'ignored'),
  ('ai_incidents', 'recovering', 'resolved'),
  ('ai_incidents', 'recovering', 'failed'),
  ('ai_incidents', 'recovering', 'investigating'),
  ('ai_incidents', 'recovering', 'ignored'),
  ('ai_incidents', 'failed', 'investigating'),
  ('ai_incidents', 'failed', 'ignored'),
  ('ai_recoveries', NULL, 'pending'),
  ('ai_recoveries', 'pending', 'running'),
  ('ai_recoveries', 'pending', 'cancelled'),
  ('ai_recoveries', 'running', 'succeeded'),
  ('ai_recoveries', 'running', 'failed')
ON CONFLICT DO NOTHING;
