-- 0033_ad_optimisation.sql — Phase 6 AI Suite workstream I: ad optimisation.
--
-- Recommendations engine over campaign metrics. Phase 3 P5
-- analytics does not exist yet, so this slice works on the metrics
-- the owner enters (pasted from the Meta/Google dashboards) plus
-- the test adapter — live sync needs ad platform accounts + keys,
-- BLOCKED_EXTERNAL until Harshal connects them.
--
-- - ad_campaigns: the campaign on a platform (meta / google /
--   other), with its daily budget as a fact, never changed by the
--   engine.
-- - ad_metrics: one row per campaign per day (upsert — the owner
--   corrects a day's numbers). Spend, impressions, clicks,
--   conversions, revenue, all in minor units / counts.
-- - ad_recommendations: what the engine suggests. The rules are
--   COMPUTED from stored metrics, never written by the AI:
--   spending with zero conversions -> underperforming; CTR below 1%
--   on 1000+ impressions -> creative; ROAS above 3 -> budget_shift
--   ("consider raising the budget" — the engine never changes a
--   budget itself). Kind 'ad_copy' is the one AI-written piece:
--   drafted ad copy from the product's real facts (published A+
--   content when it exists), test-tagged. Every recommendation is
--   born 'draft'; the owner approves, rejects, or marks it 'applied'
--   after applying it by hand on the platform — we never touch the
--   platform, never spend, never raise a budget, never launch
--   anything without Harshal's explicit yes + an approved limit.
--
-- The test adapter drafts deterministically ([TEST] text). No keys
-- are involved in this slice.

CREATE TABLE IF NOT EXISTS ad_campaigns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('meta', 'google', 'other')),
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'ended')),
  daily_budget_minor BIGINT,
  currency VARCHAR(3) NOT NULL DEFAULT 'INR',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ad_campaigns_store_idx ON ad_campaigns (store_id);
ALTER TABLE ad_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE ad_campaigns FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ad_campaigns;
CREATE POLICY org_isolation ON ad_campaigns FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ad_campaigns TO commerce_app;

CREATE TABLE IF NOT EXISTS ad_metrics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  campaign_id UUID NOT NULL REFERENCES ad_campaigns (id) ON DELETE CASCADE,
  metric_date DATE NOT NULL,
  spend_minor BIGINT NOT NULL DEFAULT 0 CHECK (spend_minor >= 0),
  impressions BIGINT NOT NULL DEFAULT 0 CHECK (impressions >= 0),
  clicks BIGINT NOT NULL DEFAULT 0 CHECK (clicks >= 0),
  conversions BIGINT NOT NULL DEFAULT 0 CHECK (conversions >= 0),
  revenue_minor BIGINT NOT NULL DEFAULT 0 CHECK (revenue_minor >= 0),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'test')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, metric_date)
);
CREATE INDEX IF NOT EXISTS ad_metrics_campaign_idx ON ad_metrics (campaign_id, metric_date);
ALTER TABLE ad_metrics ENABLE ROW LEVEL SECURITY;
ALTER TABLE ad_metrics FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ad_metrics;
CREATE POLICY org_isolation ON ad_metrics FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ad_metrics TO commerce_app;

CREATE TABLE IF NOT EXISTS ad_recommendations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  campaign_id UUID REFERENCES ad_campaigns (id) ON DELETE CASCADE,
  product_id UUID REFERENCES products (id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('budget_shift', 'bid', 'creative', 'underperforming', 'ad_copy')),
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  rationale TEXT NOT NULL CHECK (char_length(btrim(rationale)) BETWEEN 1 AND 2000),
  suggested_action TEXT NOT NULL CHECK (char_length(btrim(suggested_action)) BETWEEN 1 AND 5000),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'rejected', 'applied')),
  ai_job_id UUID REFERENCES ai_jobs (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ad_recommendations_campaign_idx ON ad_recommendations (campaign_id);
ALTER TABLE ad_recommendations ENABLE ROW LEVEL SECURITY;
ALTER TABLE ad_recommendations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ad_recommendations;
CREATE POLICY org_isolation ON ad_recommendations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ad_recommendations TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('ad_recommendations', NULL, 'draft'),
  ('ad_recommendations', 'draft', 'approved'),
  ('ad_recommendations', 'draft', 'rejected'),
  ('ad_recommendations', 'approved', 'applied'),
  ('ad_recommendations', 'approved', 'rejected')
ON CONFLICT DO NOTHING;
