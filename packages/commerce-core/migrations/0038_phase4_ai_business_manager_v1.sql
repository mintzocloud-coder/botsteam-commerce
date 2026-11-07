-- 0038_phase4_ai_business_manager_v1.sql — Phase 4 v1 (AI E-commerce
-- Business Manager, docs/commerce/AI_BUSINESS_MANAGER.md).
--
-- The manager is ONE orchestration engine, not 20 services:
-- ai_agents are the department specialists (20 departments, §1),
-- ai_policies carry the authority mode (observe_only /
-- supervised_autonomy LAUNCH / bounded_autonomy) and the limits
-- the owner sets (margin floor, daily ad budget, pricing bounds,
-- approved suppliers, allowed regions). ai_opportunities are
-- scored proposals (demand, profitability, reliability,
-- saturation, risk); ai_action_plans are their steps;
-- ai_executions run the steps through a durable state machine
-- with an idempotency key per plan + step; ai_approvals are the
-- human-override gate — a money step in supervised mode runs
-- ONLY with an approved approval; ai_financial_snapshots are
-- DETERMINISTIC (computed from the P5 dashboard, never generated
-- by a model); ai_alerts are the proactive-reporting channel.
--
-- 33 new machine rows (state total 171 -> 204):
--   ai_agents: NULL->active, active->paused, paused->active,
--     active->retired (4)
--   ai_opportunities: NULL->new, new->researching,
--     researching->approved, researching->rejected,
--     approved->planned, planned->executing, executing->done,
--     executing->failed, approved->rejected (9)
--   ai_action_plans: NULL->draft, draft->approved, draft->rejected,
--     approved->executing, executing->done, executing->failed,
--     failed->approved (retry after the owner approves) (7)
--   ai_executions: NULL->queued, queued->running, running->succeeded,
--     running->failed, failed->queued, failed->dead (6)
--   ai_approvals: NULL->pending, pending->approved,
--     pending->rejected (3)
--   ai_alerts: NULL->open, open->acknowledged, open->resolved,
--     acknowledged->resolved (4)
-- ai_policies and ai_financial_snapshots have no machine (config
-- and append-only snapshots). The remaining §8 tables
-- (ai_memories, ai_experiments, ai_events) are v2.

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('ai_agents', NULL, 'active'),
  ('ai_agents', 'active', 'paused'),
  ('ai_agents', 'paused', 'active'),
  ('ai_agents', 'active', 'retired'),
  ('ai_opportunities', NULL, 'new'),
  ('ai_opportunities', 'new', 'researching'),
  ('ai_opportunities', 'researching', 'approved'),
  ('ai_opportunities', 'researching', 'rejected'),
  ('ai_opportunities', 'approved', 'planned'),
  ('ai_opportunities', 'planned', 'executing'),
  ('ai_opportunities', 'executing', 'done'),
  ('ai_opportunities', 'executing', 'failed'),
  ('ai_opportunities', 'approved', 'rejected'),
  ('ai_action_plans', NULL, 'draft'),
  ('ai_action_plans', 'draft', 'approved'),
  ('ai_action_plans', 'draft', 'rejected'),
  ('ai_action_plans', 'approved', 'executing'),
  ('ai_action_plans', 'executing', 'done'),
  ('ai_action_plans', 'executing', 'failed'),
  ('ai_action_plans', 'failed', 'approved'),
  ('ai_executions', NULL, 'queued'),
  ('ai_executions', 'queued', 'running'),
  ('ai_executions', 'running', 'succeeded'),
  ('ai_executions', 'running', 'failed'),
  ('ai_executions', 'failed', 'queued'),
  ('ai_executions', 'failed', 'dead'),
  ('ai_approvals', NULL, 'pending'),
  ('ai_approvals', 'pending', 'approved'),
  ('ai_approvals', 'pending', 'rejected'),
  ('ai_alerts', NULL, 'open'),
  ('ai_alerts', 'open', 'acknowledged'),
  ('ai_alerts', 'open', 'resolved'),
  ('ai_alerts', 'acknowledged', 'resolved');

CREATE TABLE IF NOT EXISTS ai_agents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  department TEXT NOT NULL CHECK (department IN (
    'ai_ceo', 'market_research', 'product_discovery', 'supplier_manager',
    'product_launch', 'pricing_manager', 'inventory_manager', 'store_designer',
    'seo_manager', 'marketing_manager', 'creative_studio', 'cro_manager',
    'bundle_manager', 'order_manager', 'customer_service', 'finance_manager',
    'retention_manager', 'compliance_manager', 'analytics_manager', 'operations_manager'
  )),
  model TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'retired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, department)
);
CREATE INDEX IF NOT EXISTS ai_agents_org_id_idx ON ai_agents (org_id);
ALTER TABLE ai_agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_agents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_agents;
CREATE POLICY org_isolation ON ai_agents FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_agents TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  authority_mode TEXT NOT NULL DEFAULT 'supervised_autonomy'
    CHECK (authority_mode IN ('observe_only', 'supervised_autonomy', 'bounded_autonomy')),
  margin_floor_bps INTEGER NOT NULL DEFAULT 1000 CHECK (margin_floor_bps >= 0),
  daily_ad_budget_minor INTEGER NOT NULL DEFAULT 0 CHECK (daily_ad_budget_minor >= 0),
  price_min_bps INTEGER NOT NULL DEFAULT 0 CHECK (price_min_bps >= 0),
  price_max_bps INTEGER NOT NULL DEFAULT 20000 CHECK (price_max_bps >= price_min_bps),
  approved_suppliers JSONB NOT NULL DEFAULT '[]'::jsonb,
  allowed_regions JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, authority_mode)
);
CREATE INDEX IF NOT EXISTS ai_policies_org_id_idx ON ai_policies (org_id);
ALTER TABLE ai_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_policies FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_policies;
CREATE POLICY org_isolation ON ai_policies FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_policies TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_opportunities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  title TEXT NOT NULL,
  scores JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'researching', 'approved', 'rejected', 'planned', 'executing', 'done', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_opportunities_org_status_idx ON ai_opportunities (org_id, status);
ALTER TABLE ai_opportunities ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_opportunities FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_opportunities;
CREATE POLICY org_isolation ON ai_opportunities FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_opportunities TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_action_plans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  opportunity_id UUID REFERENCES ai_opportunities (id) ON DELETE SET NULL,
  steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'rejected', 'executing', 'done', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_action_plans_org_id_idx ON ai_action_plans (org_id);
ALTER TABLE ai_action_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_action_plans FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_action_plans;
CREATE POLICY org_isolation ON ai_action_plans FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_action_plans TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_executions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  plan_id UUID NOT NULL REFERENCES ai_action_plans (id) ON DELETE CASCADE,
  step_index INTEGER NOT NULL CHECK (step_index >= 0),
  step_kind TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'dead')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  idempotency_key TEXT NOT NULL,
  result JSONB,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS ai_executions_plan_id_idx ON ai_executions (plan_id);
ALTER TABLE ai_executions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_executions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_executions;
CREATE POLICY org_isolation ON ai_executions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_executions TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  execution_id UUID REFERENCES ai_executions (id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  risk TEXT NOT NULL DEFAULT 'high' CHECK (risk IN ('low', 'medium', 'high')),
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_approvals_org_status_idx ON ai_approvals (org_id, status);
ALTER TABLE ai_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_approvals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_approvals;
CREATE POLICY org_isolation ON ai_approvals FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_approvals TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_financial_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  currency CHAR(3) NOT NULL,
  revenue_minor INTEGER NOT NULL,
  orders_paid INTEGER NOT NULL,
  realized_margin_minor INTEGER NOT NULL,
  refund_rate NUMERIC(10, 6) NOT NULL DEFAULT 0,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, period_start, period_end, currency)
);
CREATE INDEX IF NOT EXISTS ai_financial_snapshots_org_id_idx ON ai_financial_snapshots (org_id);
ALTER TABLE ai_financial_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_financial_snapshots FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_financial_snapshots;
CREATE POLICY org_isolation ON ai_financial_snapshots FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_financial_snapshots TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  trigger TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_alerts_org_status_idx ON ai_alerts (org_id, status);
ALTER TABLE ai_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_alerts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_alerts;
CREATE POLICY org_isolation ON ai_alerts FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_alerts TO commerce_app;
