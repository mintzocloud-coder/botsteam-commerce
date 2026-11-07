-- 0049_multi_store_engine_part2.sql — Multi-Store Engine, part 2:
-- domain/SSL verification + per-store PSP config + SEO checklist
-- + policy generation + per-store QA runs + staging/publish/
-- rollback (via site_revisions).
--
-- 8 new machine rows (state total 294 -> 302):
--   store_psp_configs: NULL->draft, draft->active,
--     active->disabled, disabled->active (4)
--   store_policies: NULL->draft, draft->approved,
--     approved->published, published->draft (4)
-- store_domain_status, store_seo_checks and store_qa_runs are
-- verification records, not workflows — no status machine.
-- The ai_incidents / ai_probes probe CHECK gains 'store_qa': a
-- failed per-store QA suite opens an incident with the evidence,
-- the same way the org probes do.

CREATE TABLE IF NOT EXISTS store_domain_status (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  domain_id UUID NOT NULL REFERENCES domains (id) ON DELETE CASCADE,
  mapping_verified BOOLEAN NOT NULL DEFAULT false,
  cert_status TEXT NOT NULL DEFAULT 'unknown' CHECK (cert_status IN ('pending', 'issued', 'failed', 'unknown')),
  cert_verified_at TIMESTAMPTZ,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (domain_id)
);
CREATE INDEX IF NOT EXISTS store_domain_status_org_store_idx ON store_domain_status (org_id, store_id);
ALTER TABLE store_domain_status ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_domain_status FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON store_domain_status;
CREATE POLICY org_isolation ON store_domain_status FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON store_domain_status TO commerce_app;

CREATE TABLE IF NOT EXISTS store_psp_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (length(btrim(provider)) BETWEEN 1 AND 50),
  mode TEXT NOT NULL DEFAULT 'test' CHECK (mode IN ('test', 'live')),
  vault_ref TEXT NOT NULL CHECK (vault_ref LIKE 'vault://%'),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, provider)
);
CREATE INDEX IF NOT EXISTS store_psp_configs_org_store_idx ON store_psp_configs (org_id, store_id);
ALTER TABLE store_psp_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_psp_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON store_psp_configs;
CREATE POLICY org_isolation ON store_psp_configs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON store_psp_configs TO commerce_app;

CREATE TABLE IF NOT EXISTS store_seo_checks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  item TEXT NOT NULL CHECK (item IN ('title', 'description', 'sitemap', 'structured_data')),
  status TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('pass', 'fail', 'unknown')),
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, item)
);
CREATE INDEX IF NOT EXISTS store_seo_checks_org_store_idx ON store_seo_checks (org_id, store_id);
ALTER TABLE store_seo_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_seo_checks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON store_seo_checks;
CREATE POLICY org_isolation ON store_seo_checks FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON store_seo_checks TO commerce_app;

CREATE TABLE IF NOT EXISTS store_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('privacy', 'returns', 'shipping', 'terms')),
  body TEXT NOT NULL DEFAULT '',
  facts JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'published')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, kind)
);
CREATE INDEX IF NOT EXISTS store_policies_org_store_idx ON store_policies (org_id, store_id);
ALTER TABLE store_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_policies FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON store_policies;
CREATE POLICY org_isolation ON store_policies FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON store_policies TO commerce_app;

CREATE TABLE IF NOT EXISTS store_qa_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('pass', 'fail')),
  checks JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(checks) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS store_qa_runs_org_store_idx ON store_qa_runs (org_id, store_id);
ALTER TABLE store_qa_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_qa_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON store_qa_runs;
CREATE POLICY org_isolation ON store_qa_runs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON store_qa_runs TO commerce_app;

-- The per-store QA suite opens incidents like the org probes do.
ALTER TABLE ai_incidents DROP CONSTRAINT IF EXISTS ai_incidents_probe_check;
ALTER TABLE ai_incidents ADD CONSTRAINT ai_incidents_probe_check
  CHECK (probe IN ('checkout_flow', 'psp_connectivity', 'supplier_sync', 'webhook_inbox', 'settlement_import', 'ai_jobs', 'stuck_payments', 'store_qa'));
ALTER TABLE ai_probes DROP CONSTRAINT IF EXISTS ai_probes_probe_check;
ALTER TABLE ai_probes ADD CONSTRAINT ai_probes_probe_check
  CHECK (probe IN ('checkout_flow', 'psp_connectivity', 'supplier_sync', 'webhook_inbox', 'settlement_import', 'ai_jobs', 'stuck_payments', 'store_qa'));

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('store_psp_configs', NULL, 'draft'),
  ('store_psp_configs', 'draft', 'active'),
  ('store_psp_configs', 'active', 'disabled'),
  ('store_psp_configs', 'disabled', 'active'),
  ('store_policies', NULL, 'draft'),
  ('store_policies', 'draft', 'approved'),
  ('store_policies', 'approved', 'published'),
  ('store_policies', 'published', 'draft')
ON CONFLICT DO NOTHING;
