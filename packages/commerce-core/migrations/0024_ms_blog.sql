-- 0024_ms_blog.sql — Master Spec Phase 2: blog / guides (SEO & Content).
--
-- posts: one row per blog post or guide, owned by a store. The
-- storefront shows status='published' only; a draft or archived
-- post is a 404 to shoppers. The body is plain text (one blank
-- line = a new paragraph); the renderer escapes it, so a post can
-- never inject markup. published_at is set by the publish action
-- and cleared by unpublish, so the public list can order by the
-- date the post actually went live.
--
-- The machine is documented in state_transitions (the collections
-- precedent — no trigger; a post changing state by a stray UPDATE
-- costs nothing, unlike a live discount). The admin drives
-- transitions only through the seeded pairs.

CREATE TABLE IF NOT EXISTS posts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  slug TEXT NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  body TEXT NOT NULL CHECK (char_length(btrim(body)) >= 1),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, slug)
);
CREATE INDEX IF NOT EXISTS posts_store_status_idx ON posts (store_id, status, published_at DESC);
ALTER TABLE posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE posts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON posts;
CREATE POLICY org_isolation ON posts FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON posts TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('posts', NULL, 'draft'),
  ('posts', 'draft', 'published'),
  ('posts', 'published', 'draft'),
  ('posts', 'published', 'archived'),
  ('posts', 'draft', 'archived')
ON CONFLICT DO NOTHING;
