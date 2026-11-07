-- 0023_p4_promotions.sql — Master Spec Phase 2: promotions / bundles engine (P4).
--
-- promotions: one row per offer. code NULL = automatic (applies
-- whenever it is eligible); a code = a coupon the customer types
-- at the cart. kind is the offer type; the rules table carries the
-- targets and the numbers. A promotion only ever discounts — it
-- never raises a price, and the engine caps every discount at the
-- line's margin floor (the variant's lowest supplier offer cost,
-- when a cost is known) so a promotion can never sell below cost.
-- promotion_rules: one promotion, many rules. scope 'cart' has no
-- target (the whole cart); 'product' targets a product; 'collection'
-- / 'category' target a collection row of that kind (the kind
-- column on collections disambiguates). discount_bps is parts per
-- 10,000 (2500 = 25%); discount_minor is a flat amount.
-- promotion_usages: one row per order that used a promotion — the
-- caps (max_uses, max_uses_per_customer) count these rows. A usage
-- is written by placeOrder, in the same transaction as the order.
-- carts.coupon_code: the coupon the guest typed, uppercased, so it
-- survives the cart -> checkout hop (priceCheckout reads it from
-- the cart, never from the request).

CREATE TABLE IF NOT EXISTS promotions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  code TEXT CHECK (code IS NULL OR code ~ '^[A-Z0-9][A-Z0-9-]{0,49}$'),
  name TEXT NOT NULL CHECK (char_length(btrim(name)) > 0),
  kind TEXT NOT NULL CHECK (kind IN ('percentage_discount', 'fixed_discount', 'threshold_discount', 'buy_x_get_y', 'bundle_price')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  priority INTEGER NOT NULL DEFAULT 0,
  stackable BOOLEAN NOT NULL DEFAULT false,
  max_uses INTEGER CHECK (max_uses IS NULL OR max_uses > 0),
  max_uses_per_customer INTEGER CHECK (max_uses_per_customer IS NULL OR max_uses_per_customer > 0),
  min_subtotal_minor INTEGER CHECK (min_subtotal_minor IS NULL OR min_subtotal_minor >= 0),
  currency CHAR(3) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, code),
  CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS promotions_store_idx ON promotions (store_id, status, priority DESC);
ALTER TABLE promotions ENABLE ROW LEVEL SECURITY;
ALTER TABLE promotions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON promotions;
CREATE POLICY org_isolation ON promotions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON promotions TO commerce_app;

CREATE TABLE IF NOT EXISTS promotion_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  promotion_id UUID NOT NULL REFERENCES promotions (id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('product', 'collection', 'category', 'cart')),
  target_id UUID,
  discount_bps INTEGER CHECK (discount_bps IS NULL OR (discount_bps >= 0 AND discount_bps <= 10000)),
  discount_minor INTEGER CHECK (discount_minor IS NULL OR discount_minor >= 0),
  buy_qty INTEGER CHECK (buy_qty IS NULL OR buy_qty > 0),
  get_qty INTEGER CHECK (get_qty IS NULL OR get_qty > 0),
  get_discount_bps INTEGER CHECK (get_discount_bps IS NULL OR (get_discount_bps >= 0 AND get_discount_bps <= 10000)),
  bundle_price_minor INTEGER CHECK (bundle_price_minor IS NULL OR bundle_price_minor >= 0)
);
CREATE INDEX IF NOT EXISTS promotion_rules_promotion_idx ON promotion_rules (promotion_id);
ALTER TABLE promotion_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE promotion_rules FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON promotion_rules;
CREATE POLICY org_isolation ON promotion_rules FOR ALL TO PUBLIC
  USING (EXISTS (SELECT 1 FROM promotions p WHERE p.id = promotion_rules.promotion_id AND p.org_id::text = current_setting('app.org_id', true)))
  WITH CHECK (EXISTS (SELECT 1 FROM promotions p WHERE p.id = promotion_rules.promotion_id AND p.org_id::text = current_setting('app.org_id', true)));
GRANT SELECT, INSERT, UPDATE, DELETE ON promotion_rules TO commerce_app;

CREATE TABLE IF NOT EXISTS promotion_usages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  promotion_id UUID NOT NULL REFERENCES promotions (id) ON DELETE CASCADE,
  order_id UUID REFERENCES merchant_orders (id) ON DELETE SET NULL,
  customer_id UUID REFERENCES customers (id) ON DELETE SET NULL,
  used_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS promotion_usages_promotion_idx ON promotion_usages (promotion_id);
CREATE INDEX IF NOT EXISTS promotion_usages_customer_idx ON promotion_usages (promotion_id, customer_id);
ALTER TABLE promotion_usages ENABLE ROW LEVEL SECURITY;
ALTER TABLE promotion_usages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON promotion_usages;
CREATE POLICY org_isolation ON promotion_usages FOR ALL TO PUBLIC
  USING (EXISTS (SELECT 1 FROM promotions p WHERE p.id = promotion_usages.promotion_id AND p.org_id::text = current_setting('app.org_id', true)))
  WITH CHECK (EXISTS (SELECT 1 FROM promotions p WHERE p.id = promotion_usages.promotion_id AND p.org_id::text = current_setting('app.org_id', true)));
GRANT SELECT, INSERT, UPDATE, DELETE ON promotion_usages TO commerce_app;

ALTER TABLE carts ADD COLUMN IF NOT EXISTS coupon_code TEXT;

-- The machine is enforced in the database, not just documented:
-- a promotion is born 'draft' and only the seeded transitions
-- may move it (collections/announcements document their machines
-- without a trigger; promotions enforce theirs, because a live
-- discount changing state by a stray UPDATE would cost money).
DROP TRIGGER IF EXISTS enforce_promotion_transition ON promotions;
CREATE TRIGGER enforce_promotion_transition BEFORE INSERT OR UPDATE OF status ON promotions
  FOR EACH ROW EXECUTE FUNCTION enforce_state_transition();
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('promotions', NULL, 'draft'),
  ('promotions', 'draft', 'active'),
  ('promotions', 'active', 'paused'),
  ('promotions', 'paused', 'active'),
  ('promotions', 'active', 'archived'),
  ('promotions', 'draft', 'archived')
ON CONFLICT DO NOTHING;
