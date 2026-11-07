-- 0042_phase4_v2_authority_cashflow_launch.sql — Phase 4 v2.2
-- (AI Business Manager): Authority & Budget Control depth,
-- Cash Flow Manager depth, and the 9-step launch flow.
--
-- ai_budget_checks is append-only: every time the burn is
-- checked, the numbers at that moment are recorded — the check
-- is a fact, not a claim. ai_cashflow_snapshots is the same for
-- cash: expected vs received, the cash in the window, the daily
-- burn and the runway in days (null when there is no burn to
-- divide by — a runway from zero burn would be a lie).
--
-- ai_launch_flows is the 9-step autonomous product launch flow
-- (§5 of the design doc): research, supplier, profit, risk,
-- store, marketing, launch, monitor, optimize. Each step keeps
-- its own status and result inside the steps JSONB, and the flow
-- walks the machine. 7 new machine rows (state total 215 -> 222):
--   ai_launch_flows: NULL->draft, draft->running, running->paused,
--     paused->running, running->done, running->failed,
--     draft->cancelled (7)
--
-- The launch step never publishes without the owner's yes: step 7
-- records "needs the owner's yes" and opens an alert when the
-- policy does not allow an autonomous launch. No step invents a
-- live action — a step that needs an API that is not connected
-- records that, and the flow stops.

CREATE TABLE IF NOT EXISTS ai_budget_checks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  daily_budget_minor BIGINT NOT NULL,
  spent_minor BIGINT NOT NULL,
  exceeded BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_budget_checks_org_created_idx ON ai_budget_checks (org_id, created_at DESC);
ALTER TABLE ai_budget_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_budget_checks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_budget_checks;
CREATE POLICY org_isolation ON ai_budget_checks FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_budget_checks TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_cashflow_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  expected_minor BIGINT NOT NULL,
  received_minor BIGINT NOT NULL,
  cash_minor BIGINT NOT NULL,
  daily_burn_minor BIGINT NOT NULL,
  runway_days INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_cashflow_snapshots_org_created_idx ON ai_cashflow_snapshots (org_id, created_at DESC);
ALTER TABLE ai_cashflow_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_cashflow_snapshots FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_cashflow_snapshots;
CREATE POLICY org_isolation ON ai_cashflow_snapshots FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_cashflow_snapshots TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_launch_flows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE SET NULL,
  product_id UUID REFERENCES products (id) ON DELETE SET NULL,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'paused', 'done', 'failed', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_launch_flows_org_status_idx ON ai_launch_flows (org_id, status);
ALTER TABLE ai_launch_flows ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_launch_flows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_launch_flows;
CREATE POLICY org_isolation ON ai_launch_flows FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_launch_flows TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('ai_launch_flows', NULL, 'draft'),
  ('ai_launch_flows', 'draft', 'running'),
  ('ai_launch_flows', 'running', 'paused'),
  ('ai_launch_flows', 'paused', 'running'),
  ('ai_launch_flows', 'running', 'done'),
  ('ai_launch_flows', 'running', 'failed'),
  ('ai_launch_flows', 'draft', 'cancelled')
ON CONFLICT DO NOTHING;
