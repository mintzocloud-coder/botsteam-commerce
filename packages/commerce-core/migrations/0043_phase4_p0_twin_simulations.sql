-- 0043_phase4_p0_twin_simulations.sql — Enterprise P0, module 1:
-- Digital Business Twin + Commerce Simulation Lab (shared infra).
--
-- The Twin is a point-in-time copy of the business: a snapshot of the
-- real facts (products, variants, offers, policy, campaigns) taken
-- the moment a simulation runs, so a simulation can always be traced
-- back to the numbers it was computed from. A simulation never
-- changes the business — it only computes outcomes.
--
-- ai_simulations records every run: kind, inputs, the snapshot,
-- outputs, status. The calculators are deterministic and shared:
-- the Twin and the Simulation Lab are the same infrastructure, and
-- the v2.2 Launch Flow calls the Twin before its launch step.
-- An unknown input produces an unknown output, never a guessed one:
-- a simulation with no expected units says "unknown", it does not
-- invent a forecast.
--
-- 5 new machine rows (state total 222 -> 227):
--   ai_simulations: NULL->draft, draft->running, running->done,
--     running->failed, draft->cancelled (5)

CREATE TABLE IF NOT EXISTS ai_simulations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('launch', 'price_change', 'budget_change', 'new_store', 'what_if')),
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  inputs JSONB NOT NULL DEFAULT '{}'::jsonb,
  snapshot JSONB,
  outputs JSONB,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'done', 'failed', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_simulations_org_created_idx ON ai_simulations (org_id, created_at DESC);
ALTER TABLE ai_simulations ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_simulations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_simulations;
CREATE POLICY org_isolation ON ai_simulations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_simulations TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('ai_simulations', NULL, 'draft'),
  ('ai_simulations', 'draft', 'running'),
  ('ai_simulations', 'running', 'done'),
  ('ai_simulations', 'running', 'failed'),
  ('ai_simulations', 'draft', 'cancelled')
ON CONFLICT DO NOTHING;
