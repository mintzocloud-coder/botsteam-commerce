-- P2-11 migration: site revisions + store feature flags.
-- Authority for DDL + RLS. packages/commerce-core/src/schema.mjs is the
-- typed mirror; the storefront revisions test asserts they match.
--
-- A site revision is an immutable snapshot of a store's whole site
-- content — every theme (name + tokens + is_active) and every page
-- (slug + title + status) with its blocks nested under the page
-- slug. Revisions are append-only history: a revision is created
-- as a draft from the CURRENT live content, publishing applies its
-- snapshot to the live tables in one transaction, and a rollback
-- creates a NEW revision copying an older snapshot and publishes
-- it at once — the old revisions stay as the audit trail.
-- Status runs on the table-driven machine (draft -> published ->
-- superseded, draft -> archived); 4 rows, bringing the
-- state_transitions total to 84. Exactly one published revision
-- per store (partial unique index).
-- Store flags are typed on/off switches the owner sets per store
-- (key is a lowercase slug). Absent = default behaviour of the
-- feature; in v1 the storefront consults exactly one flag,
-- `contact_form` (off hides the contact form). The engine is
-- general — any key can be stored and read.
CREATE TABLE IF NOT EXISTS site_revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  revision_number INTEGER NOT NULL CHECK (revision_number >= 1),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'superseded', 'archived')),
  snapshot JSONB NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_by UUID REFERENCES organization_members (id) ON DELETE SET NULL,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, revision_number)
);
CREATE UNIQUE INDEX IF NOT EXISTS site_revisions_one_published_per_store ON site_revisions (store_id) WHERE status = 'published';
CREATE INDEX IF NOT EXISTS site_revisions_store_id_idx ON site_revisions (store_id);

CREATE TABLE IF NOT EXISTS store_flags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  key TEXT NOT NULL CHECK (key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, key)
);
CREATE INDEX IF NOT EXISTS store_flags_store_id_idx ON store_flags (store_id);

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('site_revisions', NULL, 'draft'),
  ('site_revisions', 'draft', 'published'),
  ('site_revisions', 'published', 'superseded'),
  ('site_revisions', 'draft', 'archived')
ON CONFLICT DO NOTHING;

DROP TRIGGER IF EXISTS enforce_site_revision_transition ON site_revisions;
CREATE TRIGGER enforce_site_revision_transition BEFORE INSERT OR UPDATE ON site_revisions
  FOR EACH ROW EXECUTE FUNCTION enforce_state_transition();

-- ---- row-level security ----
ALTER TABLE site_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE site_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE store_flags ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_flags FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_isolation ON site_revisions;
CREATE POLICY org_isolation ON site_revisions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

DROP POLICY IF EXISTS org_isolation ON store_flags;
CREATE POLICY org_isolation ON store_flags FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

GRANT USAGE ON SCHEMA public TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON site_revisions, store_flags TO commerce_app;
GRANT SELECT ON state_transitions TO commerce_app;
