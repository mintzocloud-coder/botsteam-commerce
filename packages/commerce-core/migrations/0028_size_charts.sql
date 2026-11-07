-- 0028_size_charts.sql — Phase 6 AI Suite workstream C: size charts.
--
-- A size chart is the store's own measurements for a category (or
-- one product): rows of size labels with measurements, e.g.
-- M | chest_cm=96, length_cm=68. Wrong sizes are the #1 return
-- reason, so the chart must come from REAL measurements, and the AI
-- draft is a starting point, never the source of truth:
--
-- - size_charts.source is 'manual' or 'ai_draft'. An AI-drafted
--   chart carries the AI's advisory text in ai_draft (which sizes
--   and which measurements to include) — the numbers in the rows
--   are always the owner's own measurements, entered by hand.
-- - A chart is born 'draft' and only a 'published' chart is ever
--   shown on a PDP, via the machine draft -> approved -> published
--   (draft/approved -> rejected). Nothing auto-publishes.
-- - Resolution: a product's own chart (product_size_charts) wins;
--   otherwise the product's category's published chart; otherwise
--   nothing. A category here is a collection of kind 'category'.
--
-- Measurements are a jsonb object of label -> non-negative number
-- (chest_cm, length_cm, waist_cm, ...). The keys carry their own
-- unit, so the renderer never claims a unit the chart did not state.

CREATE TABLE IF NOT EXISTS size_charts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  category_id UUID REFERENCES collections (id) ON DELETE SET NULL,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'ai_draft')),
  ai_draft TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'published', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS size_charts_store_idx ON size_charts (store_id);
CREATE INDEX IF NOT EXISTS size_charts_category_idx ON size_charts (category_id);
ALTER TABLE size_charts ENABLE ROW LEVEL SECURITY;
ALTER TABLE size_charts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON size_charts;
CREATE POLICY org_isolation ON size_charts FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON size_charts TO commerce_app;

CREATE TABLE IF NOT EXISTS size_chart_rows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  chart_id UUID NOT NULL REFERENCES size_charts (id) ON DELETE CASCADE,
  size_label TEXT NOT NULL CHECK (char_length(btrim(size_label)) BETWEEN 1 AND 50),
  measurements JSONB NOT NULL DEFAULT '{}'::jsonb,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS size_chart_rows_chart_idx ON size_chart_rows (chart_id);
ALTER TABLE size_chart_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE size_chart_rows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON size_chart_rows;
CREATE POLICY org_isolation ON size_chart_rows FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON size_chart_rows TO commerce_app;

CREATE TABLE IF NOT EXISTS product_size_charts (
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  chart_id UUID NOT NULL REFERENCES size_charts (id) ON DELETE CASCADE,
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id)
);
ALTER TABLE product_size_charts ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_size_charts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON product_size_charts;
CREATE POLICY org_isolation ON product_size_charts FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON product_size_charts TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('size_charts', NULL, 'draft'),
  ('size_charts', 'draft', 'approved'),
  ('size_charts', 'draft', 'rejected'),
  ('size_charts', 'approved', 'published'),
  ('size_charts', 'approved', 'rejected')
ON CONFLICT DO NOTHING;
