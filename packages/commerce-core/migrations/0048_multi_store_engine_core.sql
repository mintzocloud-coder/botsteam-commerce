-- 0048_multi_store_engine_core.sql — Multi-Store Engine, part 1:
-- lifecycle machine + portfolio dashboard + niche discovery +
-- brand generation + page builder + theme library.
--
-- The store lifecycle is draft → configured → tested → staged →
-- live → (paused | archived). The stores.status CHECK keeps
-- 'active' as a legacy sellable value (existing rows and seeds
-- use it) — the machine governs the new lifecycle, and the
-- checkout probe accepts 'active' or 'live' as sellable.
-- Going live is the owner's explicit yes: it is only ever walked
-- from the admin route by the owner, never from an autonomous
-- path. Archiving is likewise owner-only.
--
-- 18 new machine rows (state total 276 -> 294):
--   stores: NULL->draft, draft->configured, configured->tested,
--     tested->staged, staged->live, live->paused, live->archived,
--     paused->live, paused->archived (9)
--   store_niches: NULL->proposed, proposed->accepted,
--     proposed->rejected (3)
--   store_brand_kits: NULL->draft, draft->approved,
--     approved->applied (3)
--   store_pages: NULL->draft, draft->published,
--     published->draft (3)
-- library_themes and store_theme_assignments are config — no
-- status machine, like the theme builder's themes table.

-- Extend the stores status CHECK with the new lifecycle states.
ALTER TABLE stores DROP CONSTRAINT IF EXISTS stores_status_check;
ALTER TABLE stores ADD CONSTRAINT stores_status_check
  CHECK (status IN ('draft', 'configured', 'tested', 'staged', 'live', 'active', 'paused', 'archived'));

CREATE TABLE IF NOT EXISTS store_niches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE SET NULL,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  category TEXT NOT NULL CHECK (length(btrim(category)) BETWEEN 1 AND 200),
  score NUMERIC(5, 2) NOT NULL CHECK (score >= 0 AND score <= 100),
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'accepted', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS store_niches_org_id_idx ON store_niches (org_id);
ALTER TABLE store_niches ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_niches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON store_niches;
CREATE POLICY org_isolation ON store_niches FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON store_niches TO commerce_app;

CREATE TABLE IF NOT EXISTS store_brand_kits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  names JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(names) = 'array'),
  story TEXT NOT NULL DEFAULT '',
  palette JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(palette) = 'object'),
  voice TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'applied')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS store_brand_kits_org_store_idx ON store_brand_kits (org_id, store_id);
ALTER TABLE store_brand_kits ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_brand_kits FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON store_brand_kits;
CREATE POLICY org_isolation ON store_brand_kits FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON store_brand_kits TO commerce_app;

CREATE TABLE IF NOT EXISTS store_pages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  slug TEXT NOT NULL CHECK (length(btrim(slug)) BETWEEN 1 AND 200),
  title TEXT NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  sections JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(sections) = 'array'),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, slug)
);
CREATE INDEX IF NOT EXISTS store_pages_org_store_idx ON store_pages (org_id, store_id);
ALTER TABLE store_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_pages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON store_pages;
CREATE POLICY org_isolation ON store_pages FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON store_pages TO commerce_app;

CREATE TABLE IF NOT EXISTS library_themes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  tokens JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(tokens) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);
CREATE INDEX IF NOT EXISTS library_themes_org_id_idx ON library_themes (org_id);
ALTER TABLE library_themes ENABLE ROW LEVEL SECURITY;
ALTER TABLE library_themes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON library_themes;
CREATE POLICY org_isolation ON library_themes FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON library_themes TO commerce_app;

CREATE TABLE IF NOT EXISTS store_theme_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  library_theme_id UUID NOT NULL REFERENCES library_themes (id) ON DELETE CASCADE,
  overrides JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(overrides) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id)
);
CREATE INDEX IF NOT EXISTS store_theme_assignments_org_store_idx ON store_theme_assignments (org_id, store_id);
ALTER TABLE store_theme_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_theme_assignments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON store_theme_assignments;
CREATE POLICY org_isolation ON store_theme_assignments FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON store_theme_assignments TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('stores', NULL, 'draft'),
  ('stores', 'draft', 'configured'),
  ('stores', 'configured', 'tested'),
  ('stores', 'tested', 'staged'),
  ('stores', 'staged', 'live'),
  ('stores', 'live', 'paused'),
  ('stores', 'live', 'archived'),
  ('stores', 'paused', 'live'),
  ('stores', 'paused', 'archived'),
  ('store_niches', NULL, 'proposed'),
  ('store_niches', 'proposed', 'accepted'),
  ('store_niches', 'proposed', 'rejected'),
  ('store_brand_kits', NULL, 'draft'),
  ('store_brand_kits', 'draft', 'approved'),
  ('store_brand_kits', 'approved', 'applied'),
  ('store_pages', NULL, 'draft'),
  ('store_pages', 'draft', 'published'),
  ('store_pages', 'published', 'draft')
ON CONFLICT DO NOTHING;
