-- 0040_phase4_v2_memory_experiments.sql — Phase 4 v2 (AI Business
-- Manager): Business Memory + Experimentation Lab.
--
-- ai_memories is the persistent business knowledge the manager
-- reasons from: facts it learned (sales history, decisions,
-- supplier performance, failed experiments, successful products,
-- goals), each with a kind, a source (which record or run it came
-- from — never "the model said so"), a confidence 0-100, and an
-- optional expiry. A memory with no source is refused. Memories
-- are store-scoped and org-scoped (RLS FORCED, as everywhere).
-- No machine rows: a memory is a fact, not a state machine.
--
-- ai_experiments is the controlled-test ledger: a hypothesis, two
-- variants, a traffic split, and the observed outcomes. The
-- conclusion is computed from the observed counts only — a winner
-- is never declared on too few samples (the module says so in
-- plain language). 5 new machine rows (state total 204 -> 209):
--   ai_experiments: NULL->draft, draft->running, running->concluded,
--     running->cancelled, draft->cancelled (5)

CREATE TABLE IF NOT EXISTS ai_memories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('fact', 'decision', 'lesson', 'goal', 'supplier_note')),
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  facts JSONB NOT NULL DEFAULT '{}'::jsonb,
  source TEXT NOT NULL CHECK (char_length(btrim(source)) BETWEEN 1 AND 500),
  confidence INTEGER NOT NULL DEFAULT 50 CHECK (confidence BETWEEN 0 AND 100),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_memories_org_kind_idx ON ai_memories (org_id, kind, created_at DESC);
ALTER TABLE ai_memories ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_memories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_memories;
CREATE POLICY org_isolation ON ai_memories FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_memories TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_experiments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  hypothesis TEXT NOT NULL CHECK (char_length(btrim(hypothesis)) BETWEEN 1 AND 1000),
  variant_a JSONB NOT NULL DEFAULT '{}'::jsonb,
  variant_b JSONB NOT NULL DEFAULT '{}'::jsonb,
  traffic_split_b INTEGER NOT NULL DEFAULT 50 CHECK (traffic_split_b BETWEEN 0 AND 100),
  metric TEXT NOT NULL DEFAULT 'conversion' CHECK (metric IN ('conversion', 'revenue_per_visitor', 'click_through')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'concluded', 'cancelled')),
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_experiments_org_status_idx ON ai_experiments (org_id, status);
ALTER TABLE ai_experiments ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_experiments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_experiments;
CREATE POLICY org_isolation ON ai_experiments FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_experiments TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_experiment_outcomes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  experiment_id UUID NOT NULL REFERENCES ai_experiments (id) ON DELETE CASCADE,
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  variant TEXT NOT NULL CHECK (variant IN ('a', 'b')),
  visitors INTEGER NOT NULL DEFAULT 0 CHECK (visitors >= 0),
  conversions INTEGER NOT NULL DEFAULT 0 CHECK (conversions >= 0),
  revenue_minor INTEGER NOT NULL DEFAULT 0 CHECK (revenue_minor >= 0),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_experiment_outcomes_exp_idx ON ai_experiment_outcomes (experiment_id, variant);
ALTER TABLE ai_experiment_outcomes ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_experiment_outcomes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_experiment_outcomes;
CREATE POLICY org_isolation ON ai_experiment_outcomes FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_experiment_outcomes TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('ai_experiments', NULL, 'draft'),
  ('ai_experiments', 'draft', 'running'),
  ('ai_experiments', 'running', 'concluded'),
  ('ai_experiments', 'running', 'cancelled'),
  ('ai_experiments', 'draft', 'cancelled')
ON CONFLICT DO NOTHING;
