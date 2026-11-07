-- P2-10 migration: redirects (owner-managed URL redirects).
-- Authority for DDL + RLS. packages/commerce-core/src/schema.mjs is the
-- typed mirror; the storefront seo test asserts they match (drift test).
--
-- A redirect maps one store path to another (internal paths only —
-- both must start with '/'; no open redirect to an outside host).
-- source_path is unique per store; status 301 (permanent, cached)
-- or 302 (temporary). The storefront checks this table before its
-- own routing, so a renamed product/page keeps its old URL working.
-- No state machine: redirects are created and deleted, never walked.
CREATE TABLE IF NOT EXISTS redirects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  source_path TEXT NOT NULL CHECK (source_path LIKE '/%'),
  target_path TEXT NOT NULL CHECK (target_path LIKE '/%'),
  status_code INTEGER NOT NULL DEFAULT 301 CHECK (status_code IN (301, 302)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, source_path),
  CHECK (source_path <> target_path)
);
CREATE INDEX IF NOT EXISTS redirects_store_id_idx ON redirects (store_id);

-- ---- row-level security ----
ALTER TABLE redirects ENABLE ROW LEVEL SECURITY;
ALTER TABLE redirects FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_isolation ON redirects;
CREATE POLICY org_isolation ON redirects FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

GRANT USAGE ON SCHEMA public TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON redirects TO commerce_app;
