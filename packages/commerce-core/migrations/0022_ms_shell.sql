-- 0022_ms_shell.sql — Master Spec Phase 1 slice 2: announcement bar + wishlist.
--
-- announcements: scheduled, per-store messages for the shell's
-- announcement bar (spec §4.1). A bar shows only when it is
-- published AND inside its window (starts_at/ends_at NULL = open).
-- Dismissal is per-announcement, per-browser (cookie
-- dismiss_ann_<id>); the server hides dismissed bars. No fictional
-- promotions: the copy is the owner's words, and a bar with an
-- expired window never renders.
-- wishlist_items: one row per (store, owner, product). The owner is
-- a SHA-256 hash of the customer session token when signed in, else
-- of the guest cart token — the same hash-only discipline as carts
-- (no raw token ever stored). On sign-in the guest rows merge into
-- the customer hash. Variant is advisory only (the variant choice
-- is made at add-to-cart); the UNIQUE is per product.

CREATE TABLE IF NOT EXISTS announcements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  message TEXT NOT NULL CHECK (char_length(btrim(message)) > 0),
  cta_label TEXT,
  cta_href TEXT,
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS announcements_store_idx ON announcements (store_id, status, sort_order);
ALTER TABLE announcements ENABLE ROW LEVEL SECURITY;
ALTER TABLE announcements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON announcements;
CREATE POLICY org_isolation ON announcements FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON announcements TO commerce_app;

CREATE TABLE IF NOT EXISTS wishlist_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  owner_hash TEXT NOT NULL,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  variant_id UUID REFERENCES product_variants (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, owner_hash, product_id)
);
CREATE INDEX IF NOT EXISTS wishlist_items_owner_idx ON wishlist_items (store_id, owner_hash);
ALTER TABLE wishlist_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE wishlist_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON wishlist_items;
CREATE POLICY org_isolation ON wishlist_items FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON wishlist_items TO commerce_app;

-- Announcements run on the same machine as pages/collections.
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('announcements', NULL, 'draft'),
  ('announcements', 'draft', 'published'),
  ('announcements', 'published', 'draft'),
  ('announcements', 'published', 'archived'),
  ('announcements', 'draft', 'archived')
ON CONFLICT DO NOTHING;
