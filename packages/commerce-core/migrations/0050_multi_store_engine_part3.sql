-- 0050_multi_store_engine_part3.sql — Multi-Store Engine, part 3:
-- per-store marketing budgets + customer-isolation probes.
-- (Per-store finances reuse the Truth Engine's ai_daily_truth /
-- ai_supplier_truth + ai_reconciliation_runs; the cross-store
-- intelligence reads those tables plus ai_incidents, store_qa_runs
-- and the budgets below — no new finance table.)
--
-- 4 new machine rows (state total 302 -> 306):
--   store_marketing_budgets: NULL->draft, draft->active,
--     active->paused, paused->active (4)
-- store_isolation_probes is a verification record, not a workflow
-- — no status machine.

CREATE TABLE IF NOT EXISTS store_marketing_budgets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('ads', 'influencer', 'email', 'other')),
  cap_minor BIGINT NOT NULL CHECK (cap_minor >= 0),
  period TEXT NOT NULL DEFAULT 'monthly' CHECK (period IN ('daily', 'weekly', 'monthly')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, channel, period)
);
CREATE INDEX IF NOT EXISTS store_marketing_budgets_org_store_idx ON store_marketing_budgets (org_id, store_id);
ALTER TABLE store_marketing_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_marketing_budgets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON store_marketing_budgets;
CREATE POLICY org_isolation ON store_marketing_budgets FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON store_marketing_budgets TO commerce_app;

CREATE TABLE IF NOT EXISTS store_isolation_probes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  other_store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  result TEXT NOT NULL CHECK (result IN ('pass', 'fail')),
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS store_isolation_probes_org_store_idx ON store_isolation_probes (org_id, store_id);
ALTER TABLE store_isolation_probes ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_isolation_probes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON store_isolation_probes;
CREATE POLICY org_isolation ON store_isolation_probes FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON store_isolation_probes TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('store_marketing_budgets', NULL, 'draft'),
  ('store_marketing_budgets', 'draft', 'active'),
  ('store_marketing_budgets', 'active', 'paused'),
  ('store_marketing_budgets', 'paused', 'active')
ON CONFLICT DO NOTHING;
