-- 0065_bi_wave2.sql — Wave 0065: BI Wave 2 (Blueprint §49/§51/§52).
--
-- Health scoreboard + KPI thresholds/breaches; product lifecycle
-- stages + EOL actions; lexicon sentiment over reviews; incubator
-- pipeline + gates; internal-demand trend signals; market-expansion
-- rankings; price experiments (price as a first-class Lab metric);
-- portfolio capital budgets + allocations; returns-prevention
-- recommendations.
--
-- - bi_health_scores: one composite health score per (org, store,
--   day). components is the named breakdown (probe pass/total,
--   open incidents + worst severity, stale outbox/inbox counts,
--   data-quality flags). A score row is a computed fact, never a
--   claim about live uptime — the probes it aggregates are the
--   evidence. No machine (facts, not a workflow).
-- - bi_kpi_thresholds: owner-set thresholds per KPI. store_id NULL
--   = org-wide. kpi is one of the six named KPIs; comparison is
--   'gt' (breach when actual > threshold, e.g. refund rate) or
--   'lt' (breach when actual < threshold, e.g. ad ROAS floor).
--   No machine (config).
-- - bi_kpi_breaches: one row per open breach. Machine
--   open -> acknowledged -> resolved, open -> resolved. A breach
--   is deduped while open (the engine upserts, never duplicates).
-- - bi_lifecycle_stages: current stage per product. Machine
--   new -> growing -> mature -> declining -> end_of_life, with
--   growing -> declining and mature -> end_of_life shortcuts.
--   evidence is the named signals that assigned the stage
--   (demand trend, sales velocity, stockout/return rates,
--   catalog quality score) — never an unexplained assignment.
-- - bi_lifecycle_actions: end-of-life actions (delist /
--   liquidate / return_to_supplier). Machine requested ->
--   approved / rejected; approved -> executed / cancelled.
--   Execution goes through existing delist/archive paths, never
--   a silent delete; approval is the existing approval flow.
-- - bi_review_sentiment: per-review lexicon score. method is
--   'lexicon_v1' (transparent word-list scorer, documented in
--   bi-sentiment.mjs); score -1..1; label positive / neutral /
--   negative. Scores are labelled model-scored, never presented
--   as verified customer sentiment. No machine (facts).
-- - bi_sentiment_scores: per-product daily aggregates
--   (distribution + trend). No machine (facts).
-- - bi_incubator_ideas: one incubator entity per idea. Machine
--   idea -> validating -> launching -> graduated / killed,
--   validating -> killed, idea -> killed. Parallel active
--   incubations are capped (owner-set, default 3) at idea
--   acceptance. launch_flow_id binds the 9-step launch flow.
-- - bi_incubator_gates: gate history (validate / launch /
--   graduate / kill) with decision + evidence + decider. No
--   machine (append-only history).
-- - bi_trend_signals: internal-demand signals only
--   (search_submitted events, order lines by category, quiz
--   signals). kind is search_term | category; direction +
--   velocity are computed from real internal data. Labelled as
--   internal-demand signal, never market truth. No external
--   trend sources exist; live scraping is refused as policy.
--   No machine (facts).
-- - bi_market_rankings: cross-country ranking per day, reusing
--   evaluateProductMarket per market (no second scorer).
--   readiness + checklist are real checks (payment eligibility,
--   shipping rule, tax rule, policy published, supplier ships
--   there), stored as JSONB. No machine (facts).
-- - bi_price_experiments: price A vs B per variant. Machine
--   draft -> running -> concluded / cancelled;
--   concluded -> applied / discarded. results carries revenue +
--   conversion + margin per arm (margin via computeOrderMargin,
--   never revenue alone). floor_checked records the
--   conclude-time margin-floor guardrail: a winning arm below
--   the floor can NEVER be applied.
-- - bi_portfolio_budgets: unified capital-budget object per org
--   per period. Machine draft -> pending_approval -> approved /
--   rejected; approved -> executing -> completed;
--   approved -> cancelled. One approval covers the whole
--   allocation (the unified approval this wave adds).
-- - bi_portfolio_allocations: per-bucket allocations under a
--   budget (bucket store | product | campaign). status
--   planned -> allocated -> executed. No machine of its own
--   (the budget carries the workflow).
-- - bi_return_recommendations: prevention recommendations from
--   per-product/per-reason return rates, reusing the wave-0062
--   reason taxonomy and the wave-0063 per-size return rates.
--   Machine open -> accepted / dismissed;
--   accepted -> implemented.
--
-- Machine rows: 40 (4 bi_kpi_breaches + 7 bi_lifecycle_stages +
-- 5 bi_lifecycle_actions + 7 bi_incubator_ideas +
-- 6 bi_price_experiments + 7 bi_portfolio_budgets +
-- 4 bi_return_recommendations).
-- State total 588 -> 628. No sequences.
-- ALTERs: scheduler job CHECKs widened for the six new jobs
-- (health_scoreboard, lifecycle_recompute, sentiment_recompute,
-- trend_recompute, market_ranking_recompute,
-- returns_prevention_recompute).

CREATE TABLE IF NOT EXISTS bi_health_scores (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  score_date DATE NOT NULL,
  score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
  components JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(components) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, store_id, score_date)
);
CREATE INDEX IF NOT EXISTS bi_health_scores_org_idx ON bi_health_scores (org_id, store_id, score_date DESC);
ALTER TABLE bi_health_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_health_scores FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_health_scores;
CREATE POLICY org_isolation ON bi_health_scores FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_health_scores TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_kpi_thresholds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  kpi TEXT NOT NULL CHECK (kpi IN ('refund_rate_bps', 'chargeback_rate_bps', 'stockout_count', 'failed_payment_rate_bps', 'ad_roas_bps', 'order_cancellation_rate_bps')),
  threshold_value NUMERIC NOT NULL,
  comparison TEXT NOT NULL CHECK (comparison IN ('gt', 'lt')),
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, store_id, kpi)
);
CREATE INDEX IF NOT EXISTS bi_kpi_thresholds_org_idx ON bi_kpi_thresholds (org_id, store_id, kpi);
ALTER TABLE bi_kpi_thresholds ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_kpi_thresholds FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_kpi_thresholds;
CREATE POLICY org_isolation ON bi_kpi_thresholds FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_kpi_thresholds TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_kpi_breaches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  kpi TEXT NOT NULL CHECK (kpi IN ('refund_rate_bps', 'chargeback_rate_bps', 'stockout_count', 'failed_payment_rate_bps', 'ad_roas_bps', 'order_cancellation_rate_bps')),
  threshold_value NUMERIC NOT NULL,
  actual_value NUMERIC NOT NULL,
  breach_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  resolved_at TIMESTAMPTZ,
  resolved_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bi_kpi_breaches_org_idx ON bi_kpi_breaches (org_id, store_id, status, breach_date DESC);
ALTER TABLE bi_kpi_breaches ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_kpi_breaches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_kpi_breaches;
CREATE POLICY org_isolation ON bi_kpi_breaches FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_kpi_breaches TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_lifecycle_stages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  stage TEXT NOT NULL DEFAULT 'new' CHECK (stage IN ('new', 'growing', 'mature', 'declining', 'end_of_life')),
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, product_id)
);
CREATE INDEX IF NOT EXISTS bi_lifecycle_stages_org_idx ON bi_lifecycle_stages (org_id, store_id, stage);
ALTER TABLE bi_lifecycle_stages ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_lifecycle_stages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_lifecycle_stages;
CREATE POLICY org_isolation ON bi_lifecycle_stages FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_lifecycle_stages TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_lifecycle_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('delist', 'liquidate', 'return_to_supplier')),
  reason TEXT NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
  status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'rejected', 'executed', 'cancelled')),
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bi_lifecycle_actions_org_idx ON bi_lifecycle_actions (org_id, store_id, product_id, status);
ALTER TABLE bi_lifecycle_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_lifecycle_actions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_lifecycle_actions;
CREATE POLICY org_isolation ON bi_lifecycle_actions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_lifecycle_actions TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_review_sentiment (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  review_id UUID NOT NULL REFERENCES reviews (id) ON DELETE CASCADE,
  score NUMERIC NOT NULL CHECK (score BETWEEN -1 AND 1),
  label TEXT NOT NULL CHECK (label IN ('positive', 'neutral', 'negative')),
  method TEXT NOT NULL DEFAULT 'lexicon_v1',
  words_matched JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(words_matched) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, review_id)
);
CREATE INDEX IF NOT EXISTS bi_review_sentiment_org_idx ON bi_review_sentiment (org_id, store_id, product_id, label);
ALTER TABLE bi_review_sentiment ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_review_sentiment FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_review_sentiment;
CREATE POLICY org_isolation ON bi_review_sentiment FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_review_sentiment TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_sentiment_scores (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  score_date DATE NOT NULL,
  avg_score NUMERIC NOT NULL CHECK (avg_score BETWEEN -1 AND 1),
  positive_count INTEGER NOT NULL DEFAULT 0 CHECK (positive_count >= 0),
  neutral_count INTEGER NOT NULL DEFAULT 0 CHECK (neutral_count >= 0),
  negative_count INTEGER NOT NULL DEFAULT 0 CHECK (negative_count >= 0),
  review_count INTEGER NOT NULL DEFAULT 0 CHECK (review_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, store_id, product_id, score_date)
);
CREATE INDEX IF NOT EXISTS bi_sentiment_scores_org_idx ON bi_sentiment_scores (org_id, store_id, product_id, score_date DESC);
ALTER TABLE bi_sentiment_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_sentiment_scores FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_sentiment_scores;
CREATE POLICY org_isolation ON bi_sentiment_scores FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_sentiment_scores TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_incubator_ideas (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE SET NULL,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  niche TEXT NOT NULL CHECK (char_length(btrim(niche)) BETWEEN 1 AND 200),
  status TEXT NOT NULL DEFAULT 'idea' CHECK (status IN ('idea', 'validating', 'launching', 'graduated', 'killed')),
  niche_score NUMERIC CHECK (niche_score IS NULL OR niche_score BETWEEN 0 AND 100),
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
  launch_flow_id UUID REFERENCES ai_launch_flows (id) ON DELETE SET NULL,
  decision JSONB CHECK (decision IS NULL OR jsonb_typeof(decision) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bi_incubator_ideas_org_idx ON bi_incubator_ideas (org_id, status, created_at DESC);
ALTER TABLE bi_incubator_ideas ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_incubator_ideas FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_incubator_ideas;
CREATE POLICY org_isolation ON bi_incubator_ideas FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_incubator_ideas TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_incubator_gates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  idea_id UUID NOT NULL REFERENCES bi_incubator_ideas (id) ON DELETE CASCADE,
  gate TEXT NOT NULL CHECK (gate IN ('validate', 'launch', 'graduate', 'kill')),
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
  decided_by TEXT,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bi_incubator_gates_org_idx ON bi_incubator_gates (org_id, idea_id, decided_at DESC);
ALTER TABLE bi_incubator_gates ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_incubator_gates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_incubator_gates;
CREATE POLICY org_isolation ON bi_incubator_gates FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_incubator_gates TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_trend_signals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  signal_date DATE NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('search_term', 'category')),
  term TEXT NOT NULL CHECK (char_length(btrim(term)) BETWEEN 1 AND 200),
  score NUMERIC NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('up', 'down', 'flat')),
  velocity NUMERIC NOT NULL DEFAULT 0,
  sample_size INTEGER NOT NULL DEFAULT 0 CHECK (sample_size >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, signal_date, kind, term)
);
CREATE INDEX IF NOT EXISTS bi_trend_signals_org_idx ON bi_trend_signals (org_id, store_id, signal_date DESC, score DESC);
ALTER TABLE bi_trend_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_trend_signals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_trend_signals;
CREATE POLICY org_isolation ON bi_trend_signals FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_trend_signals TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_market_rankings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  product_id UUID REFERENCES products (id) ON DELETE CASCADE,
  ranking_date DATE NOT NULL,
  country TEXT NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  score NUMERIC NOT NULL,
  readiness JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(readiness) = 'object'),
  checklist JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(checklist) = 'object'),
  rank INTEGER NOT NULL CHECK (rank >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, product_id, ranking_date, country)
);
CREATE INDEX IF NOT EXISTS bi_market_rankings_org_idx ON bi_market_rankings (org_id, ranking_date DESC, rank);
ALTER TABLE bi_market_rankings ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_market_rankings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_market_rankings;
CREATE POLICY org_isolation ON bi_market_rankings FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_market_rankings TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_price_experiments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  price_a_minor INTEGER NOT NULL CHECK (price_a_minor > 0),
  price_b_minor INTEGER NOT NULL CHECK (price_b_minor > 0),
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'concluded', 'cancelled', 'applied', 'discarded')),
  winner TEXT CHECK (winner IS NULL OR winner IN ('a', 'b')),
  results JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(results) = 'object'),
  floor_checked BOOLEAN NOT NULL DEFAULT false,
  concluded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bi_price_experiments_org_idx ON bi_price_experiments (org_id, store_id, variant_id, status);
ALTER TABLE bi_price_experiments ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_price_experiments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_price_experiments;
CREATE POLICY org_isolation ON bi_price_experiments FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_price_experiments TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_portfolio_budgets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  total_minor INTEGER NOT NULL CHECK (total_minor >= 0),
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected', 'executing', 'completed', 'cancelled')),
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (period_end >= period_start)
);
CREATE INDEX IF NOT EXISTS bi_portfolio_budgets_org_idx ON bi_portfolio_budgets (org_id, period_start, status);
ALTER TABLE bi_portfolio_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_portfolio_budgets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_portfolio_budgets;
CREATE POLICY org_isolation ON bi_portfolio_budgets FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_portfolio_budgets TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_portfolio_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  budget_id UUID NOT NULL REFERENCES bi_portfolio_budgets (id) ON DELETE CASCADE,
  bucket TEXT NOT NULL CHECK (bucket IN ('store', 'product', 'campaign')),
  target_id UUID,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'allocated', 'executed')),
  executed_amount_minor INTEGER NOT NULL DEFAULT 0 CHECK (executed_amount_minor >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bi_portfolio_allocations_org_idx ON bi_portfolio_allocations (org_id, budget_id, bucket);
ALTER TABLE bi_portfolio_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_portfolio_allocations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_portfolio_allocations;
CREATE POLICY org_isolation ON bi_portfolio_allocations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_portfolio_allocations TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_return_recommendations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  product_id UUID REFERENCES products (id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 200),
  rate_bps INTEGER NOT NULL CHECK (rate_bps BETWEEN 0 AND 10000),
  orders_count INTEGER NOT NULL DEFAULT 0 CHECK (orders_count >= 0),
  returns_count INTEGER NOT NULL DEFAULT 0 CHECK (returns_count >= 0),
  recommendation TEXT NOT NULL CHECK (char_length(btrim(recommendation)) BETWEEN 1 AND 1000),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'dismissed', 'implemented')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, store_id, product_id, reason)
);
CREATE INDEX IF NOT EXISTS bi_return_recommendations_org_idx ON bi_return_recommendations (org_id, store_id, status, rate_bps DESC);
ALTER TABLE bi_return_recommendations ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_return_recommendations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_return_recommendations;
CREATE POLICY org_isolation ON bi_return_recommendations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_return_recommendations TO commerce_app;

-- State-machine edges for the seven new machines (40 rows).
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('bi_kpi_breaches', NULL, 'open'),
  ('bi_kpi_breaches', 'open', 'acknowledged'),
  ('bi_kpi_breaches', 'open', 'resolved'),
  ('bi_kpi_breaches', 'acknowledged', 'resolved'),
  ('bi_lifecycle_stages', NULL, 'new'),
  ('bi_lifecycle_stages', 'new', 'growing'),
  ('bi_lifecycle_stages', 'growing', 'mature'),
  ('bi_lifecycle_stages', 'mature', 'declining'),
  ('bi_lifecycle_stages', 'declining', 'end_of_life'),
  ('bi_lifecycle_stages', 'growing', 'declining'),
  ('bi_lifecycle_stages', 'mature', 'end_of_life'),
  ('bi_lifecycle_actions', NULL, 'requested'),
  ('bi_lifecycle_actions', 'requested', 'approved'),
  ('bi_lifecycle_actions', 'requested', 'rejected'),
  ('bi_lifecycle_actions', 'approved', 'executed'),
  ('bi_lifecycle_actions', 'approved', 'cancelled'),
  ('bi_incubator_ideas', NULL, 'idea'),
  ('bi_incubator_ideas', 'idea', 'validating'),
  ('bi_incubator_ideas', 'validating', 'launching'),
  ('bi_incubator_ideas', 'launching', 'graduated'),
  ('bi_incubator_ideas', 'launching', 'killed'),
  ('bi_incubator_ideas', 'validating', 'killed'),
  ('bi_incubator_ideas', 'idea', 'killed'),
  ('bi_price_experiments', NULL, 'draft'),
  ('bi_price_experiments', 'draft', 'running'),
  ('bi_price_experiments', 'running', 'concluded'),
  ('bi_price_experiments', 'running', 'cancelled'),
  ('bi_price_experiments', 'concluded', 'applied'),
  ('bi_price_experiments', 'concluded', 'discarded'),
  ('bi_portfolio_budgets', NULL, 'draft'),
  ('bi_portfolio_budgets', 'draft', 'pending_approval'),
  ('bi_portfolio_budgets', 'pending_approval', 'approved'),
  ('bi_portfolio_budgets', 'pending_approval', 'rejected'),
  ('bi_portfolio_budgets', 'approved', 'executing'),
  ('bi_portfolio_budgets', 'executing', 'completed'),
  ('bi_portfolio_budgets', 'approved', 'cancelled'),
  ('bi_return_recommendations', NULL, 'open'),
  ('bi_return_recommendations', 'open', 'accepted'),
  ('bi_return_recommendations', 'open', 'dismissed'),
  ('bi_return_recommendations', 'accepted', 'implemented')
ON CONFLICT DO NOTHING;

-- New scheduler jobs (Wave 0065): the JS registry (scheduler.mjs
-- SCHEDULER_JOBS) lists them; without the widened CHECKs
-- ensureSchedulerJobs throws and runScheduler fails for ALL jobs
-- (same failure mode as Waves 0063/0064).
ALTER TABLE scheduler_runs DROP CONSTRAINT IF EXISTS scheduler_runs_job_check;
ALTER TABLE scheduler_runs ADD CONSTRAINT scheduler_runs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute'));
ALTER TABLE scheduler_jobs DROP CONSTRAINT IF EXISTS scheduler_jobs_job_check;
ALTER TABLE scheduler_jobs ADD CONSTRAINT scheduler_jobs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute'));
