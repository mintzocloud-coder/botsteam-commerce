-- 0056_p1_growth.sql — Enterprise P1: Competitor Intelligence Radar,
-- Predictive Demand Engine, Automated Supplier Negotiation, AI Creative
-- Performance Lab, Customer Lifetime Value Engine, Cross-Store
-- Optimization.
--
-- - p1_competitors / p1_competitor_prices / p1_price_events: the Radar.
--   A competitor is observed from a manual entry or a test source
--   first; live scraping only with the owner's yes, so the source
--   column names where every price came from. A move beyond the
--   threshold (500 bps by default) opens a price event, and the
--   observation is also recorded as a forecast prediction
--   (rule 'competitor_price_move') so module 2 can grade the Radar.
-- - p1_demand_forecasts / p1_stockout_warnings: demand from real
--   paid orders (28-day moving average + a same-weekday seasonality
--   factor), never from a guess. A forecast names its inputs and its
--   confidence; a warning names the variant, the days of cover left
--   and the supplier lead time. Cash requirement = forecast units x
--   landed cost, exposed for the Cash Flow Manager.
-- - p1_negotiations / p1_negotiation_steps: every negotiation step
--   recorded. The adapter channel is gated on the supplier adapter's
--   verified capabilities (the same rule as place_supplier_order);
--   email/manual are owner-driven. Accepting terms needs the owner's
--   approval and the target price must clear the variant margin
--   floor. A counter-offer is a step, not a status — the status stays
--   'proposed' while terms move.
-- - p1_creatives / p1_creative_variants / p1_creative_results: the
--   Lab. A winner needs MIN_SAMPLES_PER_VARIANT (100) impressions on
--   every variant it is compared against — the same rule as the
--   Experimentation Lab. Activating a creative needs the owner's
--   approval and an 'ads' budget with remaining cap.
-- - p1_clv_cohorts / p1_churn_signals: CLV by first-order-month
--   cohort, from real orders only. Reports show cohorts, never buyer
--   PII; a churn signal names the customer internally (owner data)
--   and the signal, never an invented reason.
-- - p1_allocations / p1_store_scores: cross-store reallocation is a
--   plan, ranked by measured contribution per unit — never a guess.
--   The owner approves before money moves; execution records the
--   decision, and the physical transfer stays the owner's action.
--
-- Machine rows: 30 (price_events 3, demand_forecasts 2,
-- stockout_warnings 4, negotiations 6, creatives 7, churn_signals 3,
-- allocations 5). State total 390 -> 420.

CREATE TABLE IF NOT EXISTS p1_competitors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  source TEXT NOT NULL CHECK (source IN ('manual', 'test', 'live')),
  url TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, name)
);
CREATE INDEX IF NOT EXISTS p1_competitors_store_idx ON p1_competitors (store_id, status);

CREATE TABLE IF NOT EXISTS p1_competitor_prices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  competitor_id UUID NOT NULL REFERENCES p1_competitors (id) ON DELETE CASCADE,
  product_id UUID REFERENCES products (id) ON DELETE SET NULL,
  observed_price_minor INTEGER NOT NULL CHECK (observed_price_minor >= 0),
  currency CHAR(3) NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('manual', 'test', 'live')),
  note TEXT,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS p1_competitor_prices_subject_idx ON p1_competitor_prices (competitor_id, product_id, observed_at DESC);

CREATE TABLE IF NOT EXISTS p1_price_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  competitor_id UUID NOT NULL REFERENCES p1_competitors (id) ON DELETE CASCADE,
  product_id UUID REFERENCES products (id) ON DELETE SET NULL,
  old_price_minor INTEGER NOT NULL CHECK (old_price_minor >= 0),
  new_price_minor INTEGER NOT NULL CHECK (new_price_minor >= 0),
  delta_bps INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'dismissed')),
  prediction_id UUID REFERENCES ai_predictions (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS p1_price_events_store_idx ON p1_price_events (store_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS p1_demand_forecasts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  horizon_days INTEGER NOT NULL CHECK (horizon_days BETWEEN 1 AND 90),
  forecast_units NUMERIC NOT NULL CHECK (forecast_units >= 0),
  daily_rate NUMERIC NOT NULL CHECK (daily_rate >= 0),
  confidence_bps INTEGER NOT NULL CHECK (confidence_bps BETWEEN 0 AND 10000),
  method TEXT NOT NULL CHECK (method IN ('moving_average', 'seasonal')),
  inputs JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS p1_demand_forecasts_subject_idx ON p1_demand_forecasts (store_id, variant_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS p1_stockout_warnings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  days_of_cover NUMERIC NOT NULL CHECK (days_of_cover >= 0),
  lead_time_days INTEGER CHECK (lead_time_days IS NULL OR lead_time_days >= 0),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS p1_stockout_warnings_subject_idx ON p1_stockout_warnings (store_id, variant_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS p1_negotiations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  variant_id UUID REFERENCES product_variants (id) ON DELETE SET NULL,
  channel TEXT NOT NULL CHECK (channel IN ('adapter', 'email', 'manual')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'proposed', 'accepted', 'rejected', 'expired')),
  terms JSONB NOT NULL DEFAULT '{}'::jsonb,
  approved_by UUID REFERENCES organization_members (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS p1_negotiations_supplier_idx ON p1_negotiations (supplier_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS p1_negotiation_steps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  negotiation_id UUID NOT NULL REFERENCES p1_negotiations (id) ON DELETE CASCADE,
  actor TEXT NOT NULL CHECK (actor IN ('owner', 'ai_ceo', 'supplier')),
  message TEXT NOT NULL CHECK (char_length(btrim(message)) BETWEEN 1 AND 2000),
  terms JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS p1_negotiation_steps_neg_idx ON p1_negotiation_steps (negotiation_id, created_at);

CREATE TABLE IF NOT EXISTS p1_creatives (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('ad', 'landing')),
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  owner_approved BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS p1_creatives_store_idx ON p1_creatives (store_id, kind, status);

CREATE TABLE IF NOT EXISTS p1_creative_variants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  creative_id UUID NOT NULL REFERENCES p1_creatives (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  content JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (creative_id, name)
);

CREATE TABLE IF NOT EXISTS p1_creative_results (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES p1_creative_variants (id) ON DELETE CASCADE,
  impressions INTEGER NOT NULL CHECK (impressions >= 0),
  clicks INTEGER NOT NULL CHECK (clicks >= 0),
  conversions INTEGER NOT NULL CHECK (conversions >= 0),
  spend_minor INTEGER NOT NULL CHECK (spend_minor >= 0),
  period_start DATE NOT NULL,
  period_end DATE NOT NULL CHECK (period_end >= period_start),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (variant_id, period_start, period_end)
);
CREATE INDEX IF NOT EXISTS p1_creative_results_variant_idx ON p1_creative_results (variant_id, period_start);

CREATE TABLE IF NOT EXISTS p1_clv_cohorts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  cohort_key TEXT NOT NULL CHECK (cohort_key ~ '^[0-9]{4}-[0-9]{2}$'),
  customers_count INTEGER NOT NULL CHECK (customers_count >= 0),
  total_revenue_minor INTEGER NOT NULL CHECK (total_revenue_minor >= 0),
  avg_clv_minor INTEGER NOT NULL CHECK (avg_clv_minor >= 0),
  churn_rate_bps INTEGER NOT NULL CHECK (churn_rate_bps BETWEEN 0 AND 10000),
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, cohort_key)
);
CREATE INDEX IF NOT EXISTS p1_clv_cohorts_store_idx ON p1_clv_cohorts (store_id, cohort_key);

CREATE TABLE IF NOT EXISTS p1_churn_signals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  customer_id UUID NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  signal TEXT NOT NULL CHECK (signal IN ('inactive_90d', 'declining')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'actioned', 'dismissed')),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, customer_id, signal)
);
CREATE INDEX IF NOT EXISTS p1_churn_signals_store_idx ON p1_churn_signals (store_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS p1_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  from_store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  to_store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  units INTEGER NOT NULL CHECK (units >= 1),
  expected_contribution_minor INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'approved', 'rejected', 'executed')),
  plan JSONB NOT NULL DEFAULT '{}'::jsonb,
  approved_by UUID REFERENCES organization_members (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (from_store_id <> to_store_id)
);
CREATE INDEX IF NOT EXISTS p1_allocations_product_idx ON p1_allocations (product_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS p1_store_scores (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL CHECK (period_end >= period_start),
  contribution_per_unit_minor INTEGER NOT NULL,
  orders_count INTEGER NOT NULL CHECK (orders_count >= 0),
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, period_start, period_end)
);
CREATE INDEX IF NOT EXISTS p1_store_scores_store_idx ON p1_store_scores (store_id, period_start DESC);

ALTER TABLE p1_competitors ENABLE ROW LEVEL SECURITY;
ALTER TABLE p1_competitors FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p1_competitors;
CREATE POLICY org_isolation ON p1_competitors FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p1_competitors TO commerce_app;

ALTER TABLE p1_competitor_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE p1_competitor_prices FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p1_competitor_prices;
CREATE POLICY org_isolation ON p1_competitor_prices FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p1_competitor_prices TO commerce_app;

ALTER TABLE p1_price_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE p1_price_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p1_price_events;
CREATE POLICY org_isolation ON p1_price_events FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p1_price_events TO commerce_app;

ALTER TABLE p1_demand_forecasts ENABLE ROW LEVEL SECURITY;
ALTER TABLE p1_demand_forecasts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p1_demand_forecasts;
CREATE POLICY org_isolation ON p1_demand_forecasts FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p1_demand_forecasts TO commerce_app;

ALTER TABLE p1_stockout_warnings ENABLE ROW LEVEL SECURITY;
ALTER TABLE p1_stockout_warnings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p1_stockout_warnings;
CREATE POLICY org_isolation ON p1_stockout_warnings FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p1_stockout_warnings TO commerce_app;

ALTER TABLE p1_negotiations ENABLE ROW LEVEL SECURITY;
ALTER TABLE p1_negotiations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p1_negotiations;
CREATE POLICY org_isolation ON p1_negotiations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p1_negotiations TO commerce_app;

ALTER TABLE p1_negotiation_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE p1_negotiation_steps FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p1_negotiation_steps;
CREATE POLICY org_isolation ON p1_negotiation_steps FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p1_negotiation_steps TO commerce_app;

ALTER TABLE p1_creatives ENABLE ROW LEVEL SECURITY;
ALTER TABLE p1_creatives FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p1_creatives;
CREATE POLICY org_isolation ON p1_creatives FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p1_creatives TO commerce_app;

ALTER TABLE p1_creative_variants ENABLE ROW LEVEL SECURITY;
ALTER TABLE p1_creative_variants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p1_creative_variants;
CREATE POLICY org_isolation ON p1_creative_variants FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p1_creative_variants TO commerce_app;

ALTER TABLE p1_creative_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE p1_creative_results FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p1_creative_results;
CREATE POLICY org_isolation ON p1_creative_results FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p1_creative_results TO commerce_app;

ALTER TABLE p1_clv_cohorts ENABLE ROW LEVEL SECURITY;
ALTER TABLE p1_clv_cohorts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p1_clv_cohorts;
CREATE POLICY org_isolation ON p1_clv_cohorts FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p1_clv_cohorts TO commerce_app;

ALTER TABLE p1_churn_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE p1_churn_signals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p1_churn_signals;
CREATE POLICY org_isolation ON p1_churn_signals FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p1_churn_signals TO commerce_app;

ALTER TABLE p1_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE p1_allocations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p1_allocations;
CREATE POLICY org_isolation ON p1_allocations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p1_allocations TO commerce_app;

ALTER TABLE p1_store_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE p1_store_scores FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p1_store_scores;
CREATE POLICY org_isolation ON p1_store_scores FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p1_store_scores TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('p1_price_events', NULL, 'open'),
  ('p1_price_events', 'open', 'acknowledged'),
  ('p1_price_events', 'open', 'dismissed'),
  ('p1_demand_forecasts', NULL, 'active'),
  ('p1_demand_forecasts', 'active', 'superseded'),
  ('p1_stockout_warnings', NULL, 'open'),
  ('p1_stockout_warnings', 'open', 'acknowledged'),
  ('p1_stockout_warnings', 'open', 'resolved'),
  ('p1_stockout_warnings', 'acknowledged', 'resolved'),
  ('p1_negotiations', NULL, 'draft'),
  ('p1_negotiations', 'draft', 'proposed'),
  ('p1_negotiations', 'proposed', 'accepted'),
  ('p1_negotiations', 'proposed', 'rejected'),
  ('p1_negotiations', 'draft', 'expired'),
  ('p1_negotiations', 'proposed', 'expired'),
  ('p1_creatives', NULL, 'draft'),
  ('p1_creatives', 'draft', 'active'),
  ('p1_creatives', 'active', 'paused'),
  ('p1_creatives', 'paused', 'active'),
  ('p1_creatives', 'active', 'archived'),
  ('p1_creatives', 'paused', 'archived'),
  ('p1_creatives', 'draft', 'archived'),
  ('p1_churn_signals', NULL, 'open'),
  ('p1_churn_signals', 'open', 'actioned'),
  ('p1_churn_signals', 'open', 'dismissed'),
  ('p1_allocations', NULL, 'proposed'),
  ('p1_allocations', 'proposed', 'approved'),
  ('p1_allocations', 'proposed', 'rejected'),
  ('p1_allocations', 'approved', 'executed'),
  ('p1_allocations', 'approved', 'rejected')
ON CONFLICT DO NOTHING;
