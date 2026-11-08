-- 0061_bi_wave1.sql — Wave 0061: BI Wave 1 (Blueprint §51/§44/§47).
-- Profit Leakage Detection, Catalog Quality Scoring, Supplier Risk
-- Intelligence. All three engines are read-and-aggregate: they
-- record findings, never change prices, orders, suppliers, or
-- campaigns. Actions they propose go through the AI Manager
-- opportunity/plan/approval flow.
--
-- - bi_profit_leaks: one row per detected leak instance, per store
--   per day. Status machine NULL -> detected -> acknowledged /
--   resolved; acknowledged -> resolved. Idempotency is enforced by
--   UNIQUE (org, store, leak_date, leak_type, reference_type,
--   reference_id) — the same leak detected twice records once.
--   Leak types: refund, chargeback, below_floor_discount,
--   unrecovered_psp_fee, supplier_cost_drift,
--   zero_conversion_ad_spend. Amounts are integer minor units.
-- - bi_leak_thresholds: owner-adjustable alert thresholds per leak
--   type per store. No machine.
-- - bi_catalog_scores: one scored row per product per day: score
--   0-100 plus the per-dimension breakdown in dimensions JSONB
--   (never a single opaque number). No machine.
-- - bi_supplier_risk_scores: one scored row per supplier per store
--   per day: risk_score 0-100 plus contributing factors in factors
--   JSONB (on-time, defect, refund rates, concentration share,
--   cost drift). No machine.
-- - Scheduler job CHECKs on scheduler_runs / scheduler_jobs are
--   widened to admit the three new jobs the engines register:
--   profit_leakage_detect, catalog_quality_recompute,
--   supplier_risk_score. (Constraint names verified against the
--   live test DB: scheduler_runs_job_check, scheduler_jobs_job_check.)
--
-- Machine rows: 4 (bi_profit_leaks). State total 502 -> 506.

CREATE TABLE IF NOT EXISTS bi_profit_leaks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  leak_date DATE NOT NULL,
  leak_type TEXT NOT NULL CHECK (leak_type IN ('refund', 'chargeback', 'below_floor_discount', 'unrecovered_psp_fee', 'supplier_cost_drift', 'zero_conversion_ad_spend')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  currency CHAR(3) NOT NULL,
  reference_type TEXT CHECK (reference_type IN ('order', 'refund', 'chargeback', 'promotion', 'supplier_offer', 'ad_campaign')),
  reference_id UUID,
  details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  status TEXT NOT NULL DEFAULT 'detected' CHECK (status IN ('detected', 'acknowledged', 'resolved')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, leak_date, leak_type, reference_type, reference_id)
);
CREATE INDEX IF NOT EXISTS bi_profit_leaks_org_idx ON bi_profit_leaks (org_id, store_id, leak_date DESC);
CREATE INDEX IF NOT EXISTS bi_profit_leaks_status_idx ON bi_profit_leaks (org_id, status, created_at DESC);
ALTER TABLE bi_profit_leaks ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_profit_leaks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_profit_leaks;
CREATE POLICY org_isolation ON bi_profit_leaks FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_profit_leaks TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_leak_thresholds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  leak_type TEXT NOT NULL CHECK (leak_type IN ('refund', 'chargeback', 'below_floor_discount', 'unrecovered_psp_fee', 'supplier_cost_drift', 'zero_conversion_ad_spend')),
  threshold_minor BIGINT NOT NULL CHECK (threshold_minor >= 0),
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, leak_type)
);
CREATE INDEX IF NOT EXISTS bi_leak_thresholds_org_idx ON bi_leak_thresholds (org_id, store_id);
ALTER TABLE bi_leak_thresholds ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_leak_thresholds FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_leak_thresholds;
CREATE POLICY org_isolation ON bi_leak_thresholds FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_leak_thresholds TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_catalog_scores (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  score_date DATE NOT NULL,
  score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
  dimensions JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(dimensions) = 'object'),
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, product_id, score_date)
);
CREATE INDEX IF NOT EXISTS bi_catalog_scores_org_idx ON bi_catalog_scores (org_id, store_id, score_date DESC, score ASC);
ALTER TABLE bi_catalog_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_catalog_scores FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_catalog_scores;
CREATE POLICY org_isolation ON bi_catalog_scores FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_catalog_scores TO commerce_app;

CREATE TABLE IF NOT EXISTS bi_supplier_risk_scores (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  score_date DATE NOT NULL,
  risk_score INTEGER NOT NULL CHECK (risk_score BETWEEN 0 AND 100),
  factors JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(factors) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, supplier_id, score_date)
);
CREATE INDEX IF NOT EXISTS bi_supplier_risk_scores_org_idx ON bi_supplier_risk_scores (org_id, store_id, score_date DESC, risk_score DESC);
ALTER TABLE bi_supplier_risk_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_supplier_risk_scores FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON bi_supplier_risk_scores;
CREATE POLICY org_isolation ON bi_supplier_risk_scores FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON bi_supplier_risk_scores TO commerce_app;

ALTER TABLE scheduler_runs DROP CONSTRAINT IF EXISTS scheduler_runs_job_check;
ALTER TABLE scheduler_runs ADD CONSTRAINT scheduler_runs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score'));
ALTER TABLE scheduler_jobs DROP CONSTRAINT IF EXISTS scheduler_jobs_job_check;
ALTER TABLE scheduler_jobs ADD CONSTRAINT scheduler_jobs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score'));

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('bi_profit_leaks', NULL, 'detected'),
  ('bi_profit_leaks', 'detected', 'acknowledged'),
  ('bi_profit_leaks', 'detected', 'resolved'),
  ('bi_profit_leaks', 'acknowledged', 'resolved')
ON CONFLICT DO NOTHING;
