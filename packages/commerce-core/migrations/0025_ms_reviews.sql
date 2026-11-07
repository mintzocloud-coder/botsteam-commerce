-- 0025_ms_reviews.sql — Master Spec Phase 2: verified-purchase reviews.
--
-- reviews: one row per customer's review of one product from one
-- order. A review is born 'pending' and only becomes public when an
-- owner approves it; a rejected review never shows. The
-- verified-purchase rule is enforced in the submit handler, not by
-- a column: the customer must have an order containing the product
-- (any order status — a placed order is a real purchase). The
-- UNIQUE keeps one review per (product, customer, order), so a
-- second purchase of the same product can be reviewed again, but
-- the same purchase cannot be reviewed twice.
--
-- The machine is documented in state_transitions (the posts
-- precedent — no trigger). The admin drives transitions only
-- through the seeded pairs.

CREATE TABLE IF NOT EXISTS reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  customer_id UUID NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  title TEXT CHECK (title IS NULL OR char_length(btrim(title)) BETWEEN 1 AND 200),
  body TEXT NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 5000),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (product_id, customer_id, order_id)
);
CREATE INDEX IF NOT EXISTS reviews_product_status_idx ON reviews (product_id, status, created_at DESC);
ALTER TABLE reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE reviews FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reviews;
CREATE POLICY org_isolation ON reviews FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reviews TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('reviews', NULL, 'pending'),
  ('reviews', 'pending', 'approved'),
  ('reviews', 'pending', 'rejected'),
  ('reviews', 'approved', 'rejected')
ON CONFLICT DO NOTHING;
