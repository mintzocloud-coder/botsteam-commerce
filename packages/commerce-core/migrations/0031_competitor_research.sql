-- 0031_competitor_research.sql — Phase 6 AI Suite workstream F: competitor research.
--
-- Research jobs + findings store: price and assortment tracking for
-- named competitors, change alerts, gap analysis (what they sell
-- that we don't, at what price). The framework ships first with
-- manual entry + the test adapter; live data comes only from sources
-- Harshal approves per source — no scraping against a site's terms,
-- so there is no live connector in this slice.
--
-- - competitors: the named rival (name + website), active/paused
--   is a plain owner flag, not a machine.
-- - competitor_products: the rival's assortment as the owner enters
--   it. product_id links a rival item to OUR product when it is the
--   same item; unlinked items are the gap.
-- - competitor_prices: append-only price observations (manual or
--   test source). A price report compares the latest observation
--   with the previous one — the change is computed, never written
--   by the AI.
-- - competitor_reports: the AI-drafted findings (born draft, owner
--   approves; only a published report counts). The AI writes only
--   the summary prose from the real observations; every number in
--   the findings comes from stored rows.
--
-- The test adapter drafts deterministically ([TEST] text). No keys
-- are involved in this slice.

CREATE TABLE IF NOT EXISTS competitors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  website_url TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS competitors_store_idx ON competitors (store_id);
ALTER TABLE competitors ENABLE ROW LEVEL SECURITY;
ALTER TABLE competitors FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON competitors;
CREATE POLICY org_isolation ON competitors FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON competitors TO commerce_app;

CREATE TABLE IF NOT EXISTS competitor_products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  competitor_id UUID NOT NULL REFERENCES competitors (id) ON DELETE CASCADE,
  product_id UUID REFERENCES products (id) ON DELETE SET NULL,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  price_minor BIGINT,
  currency VARCHAR(3) NOT NULL DEFAULT 'INR',
  url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS competitor_products_competitor_idx ON competitor_products (competitor_id);
ALTER TABLE competitor_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE competitor_products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON competitor_products;
CREATE POLICY org_isolation ON competitor_products FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON competitor_products TO commerce_app;

CREATE TABLE IF NOT EXISTS competitor_prices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  competitor_id UUID NOT NULL REFERENCES competitors (id) ON DELETE CASCADE,
  product_id UUID REFERENCES products (id) ON DELETE SET NULL,
  price_minor BIGINT NOT NULL CHECK (price_minor >= 0),
  currency VARCHAR(3) NOT NULL DEFAULT 'INR',
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'test')),
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS competitor_prices_competitor_idx ON competitor_prices (competitor_id, product_id, observed_at);
ALTER TABLE competitor_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE competitor_prices FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON competitor_prices;
CREATE POLICY org_isolation ON competitor_prices FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON competitor_prices TO commerce_app;

CREATE TABLE IF NOT EXISTS competitor_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  competitor_id UUID NOT NULL REFERENCES competitors (id) ON DELETE CASCADE,
  product_id UUID REFERENCES products (id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('price_check', 'assortment', 'gap')),
  summary TEXT NOT NULL CHECK (char_length(btrim(summary)) BETWEEN 1 AND 10000),
  findings JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'published', 'rejected')),
  ai_job_id UUID REFERENCES ai_jobs (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS competitor_reports_competitor_idx ON competitor_reports (competitor_id);
ALTER TABLE competitor_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE competitor_reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON competitor_reports;
CREATE POLICY org_isolation ON competitor_reports FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON competitor_reports TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('competitor_reports', NULL, 'draft'),
  ('competitor_reports', 'draft', 'approved'),
  ('competitor_reports', 'draft', 'rejected'),
  ('competitor_reports', 'approved', 'published'),
  ('competitor_reports', 'approved', 'rejected')
ON CONFLICT DO NOTHING;
