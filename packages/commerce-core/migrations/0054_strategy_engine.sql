-- 0054 Commerce Models, AI Commerce Strategy Engine (COMMERCE_MODELS.md §5).
--
-- One engine, one question per product × market: which selling model
-- makes the most money here, and what blocks the others? Every input
-- is real, read from the live reports — never invented, never a
-- guessed margin:
--   landed cost = primary offer cost + freight + tax + PSP fees
--     (freight/tax from the store's shipping + tax rules for the
--     market; PSP fees averaged from complete order margins);
--   CAC = campaign spend ÷ paid units over the last 30 days
--     (no paid units in the window means CAC is unknown, never zero);
--   contribution = revenue − landed cost per unit.
-- An input that is unknown is treated as 0 in the arithmetic (the
-- Twin's convention) and named in the evaluation's unknowns — the
-- number is a lower bound, and the page says so. A model that cannot
-- run names its binding constraint instead of a number.
-- The recommendation is a plan, not an action: execution follows the
-- approval rules. The engine's own accuracy is graded by the
-- Self-Evaluation Engine — the evaluation records a `forecast`
-- prediction (rule `strategy_recommendation`, department ai_ceo) for
-- the recommended model's expected contribution per unit, and grading
-- resolves it against the realised per-unit contribution of paid
-- orders in that market since the evaluation.
CREATE TABLE IF NOT EXISTS strategy_evaluations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  country CHAR(2) NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  currency CHAR(3) NOT NULL,
  inputs JSONB NOT NULL DEFAULT '{}'::jsonb,
  unknowns JSONB NOT NULL DEFAULT '[]'::jsonb,
  recommended_model TEXT CHECK (recommended_model IS NULL OR recommended_model IN ('d2c', 'b2b_wholesale', 'multi_vendor', 'reseller', 'affiliate', 'subscription', 'gifting', 'agent')),
  recommendation_reason TEXT,
  prediction_id UUID REFERENCES ai_predictions (id) ON DELETE SET NULL,
  graded_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'computed', 'graded')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS strategy_model_scores (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  evaluation_id UUID NOT NULL REFERENCES strategy_evaluations (id) ON DELETE CASCADE,
  model TEXT NOT NULL CHECK (model IN ('d2c', 'b2b_wholesale', 'multi_vendor', 'reseller', 'affiliate', 'subscription', 'gifting', 'agent')),
  applicable BOOLEAN NOT NULL DEFAULT false,
  expected_contribution_minor INTEGER,
  expected_order_total_minor INTEGER,
  typical_quantity INTEGER CHECK (typical_quantity IS NULL OR typical_quantity >= 1),
  binding_constraint TEXT,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  rank INTEGER CHECK (rank IS NULL OR rank >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, evaluation_id, model)
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'strategy_evaluations' AND policyname = 'org_isolation') THEN
    CREATE POLICY org_isolation ON strategy_evaluations USING (org_id = current_setting('app.org_id', true)::uuid) WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'strategy_model_scores' AND policyname = 'org_isolation') THEN
    CREATE POLICY org_isolation ON strategy_model_scores USING (org_id = current_setting('app.org_id', true)::uuid) WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);
  END IF;
END $$;
ALTER TABLE strategy_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE strategy_evaluations FORCE ROW LEVEL SECURITY;
ALTER TABLE strategy_model_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE strategy_model_scores FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON strategy_evaluations TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON strategy_model_scores TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('strategy_evaluations', NULL, 'draft'),
  ('strategy_evaluations', 'draft', 'computed'),
  ('strategy_evaluations', 'computed', 'graded');
