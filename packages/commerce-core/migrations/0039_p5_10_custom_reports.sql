-- 0039_p5_10_custom_reports.sql — P5-10 custom semantic reports.
--
-- A custom report is the owner's saved definition: a base kind
-- (one of the five report pages) plus a column selection and
-- filters, stored as JSONB config. The definition holds no data —
-- the export always re-runs the base report live, so a saved
-- report can never go stale or show another org's rows. No machine
-- rows: this is config, so the state total stays 204.

CREATE TABLE IF NOT EXISTS custom_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  kind TEXT NOT NULL CHECK (kind IN ('funnel', 'products', 'finance', 'cohorts', 'quality', 'ai')),
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);
CREATE INDEX IF NOT EXISTS custom_reports_org_id_idx ON custom_reports (org_id);
ALTER TABLE custom_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE custom_reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON custom_reports;
CREATE POLICY org_isolation ON custom_reports FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON custom_reports TO commerce_app;
