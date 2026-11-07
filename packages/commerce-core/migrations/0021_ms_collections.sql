-- 0021_ms_collections.sql — Master Spec Phase 1 slice 1: collections + categories.
--
-- One taxonomy table serves both routes (spec §2.2, §7): a row of kind
-- 'collection' renders at /collections/[slug], a row of kind 'category'
-- at /categories/[slug]. One kind per route — never two indexable URLs
-- for one entity (SEO_RULES.md). Merchandising is manual in v1:
-- collection_products carries an explicit position (pin = low position);
-- rule-based collections arrive with the promotions work (P4).
-- Status machine mirrors pages (P2-02): draft -> published -> draft /
-- archived, draft -> archived. Products are store-scoped: a product
-- from another store can never be added (the INSERT checks store_id).

CREATE TABLE IF NOT EXISTS collections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('collection', 'category')),
  slug TEXT NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  title TEXT NOT NULL CHECK (char_length(btrim(title)) > 0),
  description TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, kind, slug)
);
CREATE INDEX IF NOT EXISTS collections_store_kind_idx ON collections (store_id, kind);
ALTER TABLE collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE collections FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON collections;
CREATE POLICY org_isolation ON collections FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON collections TO commerce_app;

CREATE TABLE IF NOT EXISTS collection_products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  collection_id UUID NOT NULL REFERENCES collections (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (collection_id, product_id)
);
CREATE INDEX IF NOT EXISTS collection_products_collection_idx ON collection_products (collection_id, position);
ALTER TABLE collection_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE collection_products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON collection_products;
CREATE POLICY org_isolation ON collection_products FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM collections c
    WHERE c.id = collection_products.collection_id
      AND c.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM collections c
    WHERE c.id = collection_products.collection_id
      AND c.org_id::text = current_setting('app.org_id', true)
  ));
GRANT SELECT, INSERT, UPDATE, DELETE ON collection_products TO commerce_app;

-- A product may only join a collection of its own store.
CREATE OR REPLACE FUNCTION check_collection_product_store() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM collections c JOIN products p ON p.store_id = c.store_id
    WHERE c.id = NEW.collection_id AND p.id = NEW.product_id
  ) THEN
    RAISE EXCEPTION 'product does not belong to the collection''s store';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS collection_product_store_check ON collection_products;
CREATE TRIGGER collection_product_store_check BEFORE INSERT OR UPDATE OF collection_id, product_id ON collection_products
  FOR EACH ROW EXECUTE FUNCTION check_collection_product_store();

-- State machine (mirrors pages): initial + 4 edges.
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('collections', NULL, 'draft'),
  ('collections', 'draft', 'published'),
  ('collections', 'published', 'draft'),
  ('collections', 'published', 'archived'),
  ('collections', 'draft', 'archived')
ON CONFLICT DO NOTHING;
