-- 0055_ux_delight.sql — Master Spec v1.1 §36/§39: facets, comparison,
-- concierge quiz, shoppable video.
--
-- - ux_compare_lists / ux_compare_items: a guest's product comparison,
--   keyed by the cart session token hash (the same guest identity the
--   cart and the wishlist use). No login. At most 4 products per list
--   (enforced in code — the limit is a UX rule, not a schema fact).
-- - ux_quiz_sessions: one row per concierge quiz run — the answers and
--   the product ids it matched, so the recommendation is auditable.
--   The match itself is computed from the live catalog (category +
--   budget), ranked by verified-review average; nothing is invented.
-- - ux_product_videos: a shoppable video attached to a product. Born
--   'draft' and only a 'published' one renders on the storefront —
--   the owner reviews every video first, mirroring voice_assets
--   (0032). video_url must be https; a video with no URL can never
--   render a dead player.
--
-- Machine rows: 5 (ux_product_videos, mirroring voice_assets).
-- State total 385 -> 390.

CREATE TABLE IF NOT EXISTS ux_compare_lists (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  session_token_hash TEXT NOT NULL CHECK (session_token_hash ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, session_token_hash)
);
CREATE TABLE IF NOT EXISTS ux_compare_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  list_id UUID NOT NULL REFERENCES ux_compare_lists (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (list_id, product_id)
);
CREATE INDEX IF NOT EXISTS ux_compare_items_list_idx ON ux_compare_items (list_id);

CREATE TABLE IF NOT EXISTS ux_quiz_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  session_token_hash TEXT NOT NULL CHECK (session_token_hash ~ '^[0-9a-f]{64}$'),
  recipient TEXT NOT NULL CHECK (recipient IN ('myself', 'someone_else')),
  occasion TEXT NOT NULL CHECK (occasion IN ('birthday', 'wedding', 'festival', 'just_because', 'other')),
  max_price_minor INTEGER CHECK (max_price_minor IS NULL OR max_price_minor >= 0),
  category_slug TEXT,
  result_product_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ux_quiz_sessions_store_idx ON ux_quiz_sessions (store_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ux_product_videos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  video_url TEXT NOT NULL CHECK (video_url LIKE 'https://%'),
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  caption TEXT,
  thumbnail_url TEXT CHECK (thumbnail_url IS NULL OR thumbnail_url LIKE 'https://%'),
  sort_order INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'published', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ux_product_videos_subject_idx ON ux_product_videos (store_id, product_id, status);

ALTER TABLE ux_compare_lists ENABLE ROW LEVEL SECURITY;
ALTER TABLE ux_compare_lists FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ux_compare_lists;
CREATE POLICY org_isolation ON ux_compare_lists FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ux_compare_lists TO commerce_app;

ALTER TABLE ux_compare_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE ux_compare_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ux_compare_items;
CREATE POLICY org_isolation ON ux_compare_items FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ux_compare_items TO commerce_app;

ALTER TABLE ux_quiz_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ux_quiz_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ux_quiz_sessions;
CREATE POLICY org_isolation ON ux_quiz_sessions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ux_quiz_sessions TO commerce_app;

ALTER TABLE ux_product_videos ENABLE ROW LEVEL SECURITY;
ALTER TABLE ux_product_videos FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ux_product_videos;
CREATE POLICY org_isolation ON ux_product_videos FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ux_product_videos TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('ux_product_videos', NULL, 'draft'),
  ('ux_product_videos', 'draft', 'approved'),
  ('ux_product_videos', 'draft', 'rejected'),
  ('ux_product_videos', 'approved', 'published'),
  ('ux_product_videos', 'approved', 'rejected')
ON CONFLICT DO NOTHING;
