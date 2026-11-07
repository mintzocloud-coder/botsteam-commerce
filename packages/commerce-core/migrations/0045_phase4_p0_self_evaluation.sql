-- 0045_phase4_p0_self_evaluation.sql — Enterprise P0, module 2:
-- AI Self-Evaluation Engine.
--
-- Every AI forecast and decision is recorded with its prediction; when
-- the actual outcome arrives, accuracy is computed (hit rate, error,
-- calibration) per rule, per department, per time window. A rule whose
-- accuracy falls below its threshold is flagged and its weight is
-- lowered — the system learns which of its own judgements to trust.
-- No accuracy claim without a recorded actual: an unresolved
-- prediction has no accuracy, never a zero and never a guess.
--
-- 10 new machine rows (state total 243 -> 253):
--   ai_predictions: NULL->open, open->resolved, open->expired (3)
--   ai_rule_weights: NULL->trusted, trusted->watch, trusted->flagged,
--     watch->flagged, watch->trusted, flagged->watch, flagged->trusted (7)

CREATE TABLE IF NOT EXISTS ai_predictions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE SET NULL,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('opportunity', 'simulation', 'experiment', 'radar_rule', 'forecast', 'brief_metric')),
  subject_id UUID,
  rule TEXT NOT NULL CHECK (char_length(btrim(rule)) BETWEEN 1 AND 100),
  department TEXT NOT NULL CHECK (char_length(btrim(department)) BETWEEN 1 AND 100),
  predicted_value JSONB NOT NULL,
  actual_value JSONB,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'expired')),
  horizon_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  accuracy JSONB,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_predictions_org_created_idx ON ai_predictions (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_predictions_org_rule_status_idx ON ai_predictions (org_id, rule, status);
-- One open prediction per subject + rule: a re-scan records nothing
-- twice, and a resolved prediction never blocks a fresh one.
CREATE UNIQUE INDEX IF NOT EXISTS ai_predictions_one_open_idx
  ON ai_predictions (org_id, subject_type, subject_id, rule) WHERE status = 'open';
ALTER TABLE ai_predictions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_predictions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_predictions;
CREATE POLICY org_isolation ON ai_predictions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_predictions TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_rule_weights (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  rule TEXT NOT NULL CHECK (char_length(btrim(rule)) BETWEEN 1 AND 100),
  department TEXT NOT NULL CHECK (char_length(btrim(department)) BETWEEN 1 AND 100),
  weight NUMERIC(3, 2) NOT NULL DEFAULT 1.00 CHECK (weight >= 0.10 AND weight <= 1.00),
  status TEXT NOT NULL DEFAULT 'trusted' CHECK (status IN ('trusted', 'watch', 'flagged')),
  last_n INTEGER CHECK (last_n IS NULL OR last_n >= 0),
  last_hit_rate NUMERIC(5, 4) CHECK (last_hit_rate IS NULL OR (last_hit_rate >= 0 AND last_hit_rate <= 1)),
  evaluated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, rule)
);
CREATE INDEX IF NOT EXISTS ai_rule_weights_org_idx ON ai_rule_weights (org_id, rule);
ALTER TABLE ai_rule_weights ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_rule_weights FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_rule_weights;
CREATE POLICY org_isolation ON ai_rule_weights FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_rule_weights TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('ai_predictions', NULL, 'open'),
  ('ai_predictions', 'open', 'resolved'),
  ('ai_predictions', 'open', 'expired'),
  ('ai_rule_weights', NULL, 'trusted'),
  ('ai_rule_weights', 'trusted', 'watch'),
  ('ai_rule_weights', 'trusted', 'flagged'),
  ('ai_rule_weights', 'watch', 'flagged'),
  ('ai_rule_weights', 'watch', 'trusted'),
  ('ai_rule_weights', 'flagged', 'watch'),
  ('ai_rule_weights', 'flagged', 'trusted')
ON CONFLICT DO NOTHING;
