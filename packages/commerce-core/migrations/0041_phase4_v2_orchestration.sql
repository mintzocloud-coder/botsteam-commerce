-- 0041_phase4_v2_orchestration.sql — Phase 4 v2.1 (AI Business
-- Manager): multi-agent orchestration + Integration Registry +
-- Workflow Engine + Decision records.
--
-- The CEO and the 20 department agents work together through a
-- shared event bus: a department publishes an event, the CEO
-- routes it, and the receiving department acts. An event is a
-- fact (who, what, when, the payload) — never a claim that the
-- action already happened. ai_events is append-only.
--
-- ai_workflows is the Workflow Engine: a trigger, conditions and
-- actions, all as data. A workflow runs only the actions it is
-- allowed to: alerts, opportunities and memories. A money action
-- is refused at creation, not at runtime — the module never
-- pretends it ran. 6 new machine rows (state total 209 -> 215):
--   ai_workflows: NULL->draft, draft->active, active->paused,
--     paused->active, active->retired, draft->retired (6)
--
-- ai_integrations is the Integration Registry: every connection
-- the business has, with its real status. A status is only ever
-- what was actually checked: 'connected' means a live check
-- passed (the test provider, the local storefront), and
-- 'needs_credential' means the connection cannot be attempted
-- until Harshal supplies the key — it is never marked connected
-- on a guess. No machine rows: a status is a check result.
--
-- ai_decisions is the Decision Engine's record: for every
-- executed step, what was decided, on what evidence (the numbers
-- at decision time, snapshotted), and what happened. A decision
-- without evidence is refused.

CREATE TABLE IF NOT EXISTS ai_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  department TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (char_length(btrim(event_type)) BETWEEN 1 AND 100),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  related_entity_type TEXT,
  related_entity_id UUID,
  processed BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_events_org_dept_idx ON ai_events (org_id, department, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_events_org_unprocessed_idx ON ai_events (org_id, processed, created_at);
ALTER TABLE ai_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_events;
CREATE POLICY org_isolation ON ai_events FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_events TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_workflows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  trigger TEXT NOT NULL CHECK (trigger IN ('order_placed', 'refund_spike', 'roas_drop', 'opportunity_found', 'risk_high', 'schedule_daily')),
  conditions JSONB NOT NULL DEFAULT '[]'::jsonb,
  actions JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'retired')),
  last_run_at TIMESTAMPTZ,
  last_run_result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_workflows_org_status_idx ON ai_workflows (org_id, status);
ALTER TABLE ai_workflows ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_workflows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_workflows;
CREATE POLICY org_isolation ON ai_workflows FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_workflows TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_integrations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  kind TEXT NOT NULL CHECK (kind IN ('psp', 'supplier', 'marketplace', 'ai_provider', 'search_console', 'merchant_center', 'other')),
  status TEXT NOT NULL DEFAULT 'not_configured' CHECK (status IN ('connected', 'needs_credential', 'not_configured', 'error')),
  scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_check_at TIMESTAMPTZ,
  last_check_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);
CREATE INDEX IF NOT EXISTS ai_integrations_org_kind_idx ON ai_integrations (org_id, kind);
ALTER TABLE ai_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_integrations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_integrations;
CREATE POLICY org_isolation ON ai_integrations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_integrations TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_decisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  execution_id UUID REFERENCES ai_executions (id) ON DELETE SET NULL,
  plan_id UUID REFERENCES ai_action_plans (id) ON DELETE SET NULL,
  opportunity_id UUID REFERENCES ai_opportunities (id) ON DELETE SET NULL,
  department TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (char_length(btrim(decision)) BETWEEN 1 AND 500),
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  outcome TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'confirmed', 'reversed', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_decisions_org_created_idx ON ai_decisions (org_id, created_at DESC);
ALTER TABLE ai_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_decisions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_decisions;
CREATE POLICY org_isolation ON ai_decisions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_decisions TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('ai_workflows', NULL, 'draft'),
  ('ai_workflows', 'draft', 'active'),
  ('ai_workflows', 'active', 'paused'),
  ('ai_workflows', 'paused', 'active'),
  ('ai_workflows', 'active', 'retired'),
  ('ai_workflows', 'draft', 'retired')
ON CONFLICT DO NOTHING;
