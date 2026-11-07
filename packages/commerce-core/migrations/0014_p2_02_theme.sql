-- P2-02 migration: theme tokens + page/block schema.
-- Authority for DDL + RLS. packages/commerce-core/src/schema.mjs is the
-- typed mirror; src/theme.test.mjs asserts they match (drift test).
--
-- The storefront's look and structure are DATA, not code:
--   * themes — one store's look, as tokens (colors, fonts, spacing).
--     At most one ACTIVE theme per store (partial unique index);
--     zero active is allowed and renders with the built-in defaults
--     (see apps/storefront/src/theme.mjs).
--   * pages — a store's URL-addressable pages (slug is lowercase
--     kebab; one slug per store). Status runs on the table-driven
--     machine (draft -> published -> draft/archived, draft ->
--     archived); 5 rows, bringing the state_transitions total to 80.
--   * page_blocks — a page is an ordered list of blocks. One block
--     per position (UNIQUE (page_id, position)); reorder by moving
--     positions in one transaction. Block settings are JSONB and the
--     real fence is the Zod discriminated union in validation.mjs
--     (hero / product_grid / text / image / spacer); the DB only
--     insists the settings are a JSON object.
-- All three tables carry a direct org_id and RLS FORCED.

-- ---- themes ----
CREATE TABLE IF NOT EXISTS themes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(btrim(name)) >= 1 AND length(name) <= 200),
  tokens JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(tokens) = 'object'),
  is_active BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS themes_one_active_per_store ON themes (store_id) WHERE is_active;
CREATE INDEX IF NOT EXISTS themes_store_id_idx ON themes (store_id);

-- ---- pages ----
CREATE TABLE IF NOT EXISTS pages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  slug TEXT NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  title TEXT NOT NULL CHECK (length(btrim(title)) >= 1 AND length(title) <= 200),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, slug)
);
CREATE INDEX IF NOT EXISTS pages_store_id_idx ON pages (store_id);

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('pages', NULL, 'draft'),
  ('pages', 'draft', 'published'),
  ('pages', 'published', 'draft'),
  ('pages', 'published', 'archived'),
  ('pages', 'draft', 'archived')
ON CONFLICT DO NOTHING;

DROP TRIGGER IF EXISTS enforce_state_transition ON pages;
CREATE TRIGGER enforce_state_transition BEFORE UPDATE OF status ON pages
  FOR EACH ROW EXECUTE FUNCTION enforce_state_transition();

-- ---- page_blocks ----
CREATE TABLE IF NOT EXISTS page_blocks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  page_id UUID NOT NULL REFERENCES pages (id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('hero', 'product_grid', 'text', 'image', 'spacer')),
  position INTEGER NOT NULL CHECK (position >= 0),
  settings JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (page_id, position)
);
CREATE INDEX IF NOT EXISTS page_blocks_page_id_idx ON page_blocks (page_id);

-- ---- row-level security ----
ALTER TABLE themes ENABLE ROW LEVEL SECURITY;
ALTER TABLE themes FORCE ROW LEVEL SECURITY;
ALTER TABLE pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE pages FORCE ROW LEVEL SECURITY;
ALTER TABLE page_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_blocks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_isolation ON themes;
CREATE POLICY org_isolation ON themes FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

DROP POLICY IF EXISTS org_isolation ON pages;
CREATE POLICY org_isolation ON pages FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

DROP POLICY IF EXISTS org_isolation ON page_blocks;
CREATE POLICY org_isolation ON page_blocks FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

GRANT USAGE ON SCHEMA public TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON themes, pages, page_blocks TO commerce_app;
GRANT SELECT ON state_transitions TO commerce_app;
