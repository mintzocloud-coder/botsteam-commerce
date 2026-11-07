-- 0052_d2c_extensions.sql — Commerce Models, D2C extensions:
-- real cross-sell/upsell recommendations (from order co-occurrence
-- + contribution margin, measured), automated bundles (owner
-- approves; the bundle_price engine prices them), subscriptions
-- (scheduler + PSP billing), inventory-aware price rules (logged,
-- freezeable).
--
-- 18 new machine rows (state total 335 -> 353):
--   d2c_recommendations:  NULL->draft, draft->active,
--     active->paused, paused->active (4)
--   d2c_bundles:          NULL->draft, draft->pending_approval,
--     pending_approval->approved, pending_approval->rejected,
--     approved->archived, draft->archived (6)
--   d2c_subscriptions:    NULL->active, active->paused,
--     paused->active, active->cancelled, paused->cancelled (5)
--   d2c_price_rules:      NULL->active, active->frozen,
--     frozen->active (3)
-- Recommendation events, subscription orders and price changes
-- carry no status machine.

CREATE TABLE IF NOT EXISTS d2c_recommendations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  source_product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  recommended_product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'cross_sell' CHECK (kind IN ('cross_sell', 'upsell')),
  score NUMERIC(5, 4) NOT NULL CHECK (score >= 0 AND score <= 1),
  orders_together INTEGER NOT NULL DEFAULT 0 CHECK (orders_together >= 0),
  orders_with_source INTEGER NOT NULL DEFAULT 0 CHECK (orders_with_source >= 0),
  contribution_minor BIGINT,
  basis TEXT NOT NULL DEFAULT 'orders' CHECK (basis IN ('orders', 'no_data')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, source_product_id, recommended_product_id, kind)
);
CREATE INDEX IF NOT EXISTS d2c_recommendations_store_idx ON d2c_recommendations (org_id, store_id);
ALTER TABLE d2c_recommendations ENABLE ROW LEVEL SECURITY;
ALTER TABLE d2c_recommendations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON d2c_recommendations;
CREATE POLICY org_isolation ON d2c_recommendations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON d2c_recommendations TO commerce_app;

CREATE TABLE IF NOT EXISTS d2c_recommendation_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  recommendation_id UUID NOT NULL REFERENCES d2c_recommendations (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('shown', 'clicked', 'added', 'purchased')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS d2c_recommendation_events_rec_idx ON d2c_recommendation_events (recommendation_id);
ALTER TABLE d2c_recommendation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE d2c_recommendation_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON d2c_recommendation_events;
CREATE POLICY org_isolation ON d2c_recommendation_events FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON d2c_recommendation_events TO commerce_app;

CREATE TABLE IF NOT EXISTS d2c_bundles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected', 'archived')),
  member_variant_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  set_price_minor BIGINT NOT NULL CHECK (set_price_minor >= 0),
  source TEXT NOT NULL DEFAULT 'auto' CHECK (source IN ('auto', 'manual')),
  promotion_id UUID REFERENCES promotions (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS d2c_bundles_org_store_idx ON d2c_bundles (org_id, store_id);
ALTER TABLE d2c_bundles ENABLE ROW LEVEL SECURITY;
ALTER TABLE d2c_bundles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON d2c_bundles;
CREATE POLICY org_isolation ON d2c_bundles FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON d2c_bundles TO commerce_app;

CREATE TABLE IF NOT EXISTS d2c_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  customer_id UUID NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 1),
  interval TEXT NOT NULL CHECK (interval IN ('weekly', 'monthly', 'quarterly')),
  discount_bps INTEGER NOT NULL DEFAULT 0 CHECK (discount_bps BETWEEN 0 AND 10000),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'cancelled')),
  next_charge_date DATE NOT NULL,
  last_order_id UUID REFERENCES merchant_orders (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS d2c_subscriptions_due_idx ON d2c_subscriptions (org_id, store_id, status, next_charge_date);
ALTER TABLE d2c_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE d2c_subscriptions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON d2c_subscriptions;
CREATE POLICY org_isolation ON d2c_subscriptions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON d2c_subscriptions TO commerce_app;

CREATE TABLE IF NOT EXISTS d2c_subscription_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  subscription_id UUID NOT NULL REFERENCES d2c_subscriptions (id) ON DELETE CASCADE,
  order_id UUID REFERENCES merchant_orders (id) ON DELETE SET NULL,
  charged_minor BIGINT NOT NULL DEFAULT 0 CHECK (charged_minor >= 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'charged', 'failed', 'skipped')),
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS d2c_subscription_orders_sub_idx ON d2c_subscription_orders (subscription_id);
ALTER TABLE d2c_subscription_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE d2c_subscription_orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON d2c_subscription_orders;
CREATE POLICY org_isolation ON d2c_subscription_orders FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON d2c_subscription_orders TO commerce_app;

CREATE TABLE IF NOT EXISTS d2c_price_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('low_stock', 'overstock')),
  threshold_quantity INTEGER NOT NULL CHECK (threshold_quantity >= 0),
  discount_bps INTEGER NOT NULL DEFAULT 0 CHECK (discount_bps BETWEEN 0 AND 10000),
  base_price_minor BIGINT NOT NULL CHECK (base_price_minor >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, variant_id, kind)
);
CREATE INDEX IF NOT EXISTS d2c_price_rules_store_idx ON d2c_price_rules (org_id, store_id);
ALTER TABLE d2c_price_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE d2c_price_rules FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON d2c_price_rules;
CREATE POLICY org_isolation ON d2c_price_rules FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON d2c_price_rules TO commerce_app;

CREATE TABLE IF NOT EXISTS d2c_price_changes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  rule_id UUID REFERENCES d2c_price_rules (id) ON DELETE SET NULL,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  old_price_minor BIGINT NOT NULL CHECK (old_price_minor >= 0),
  new_price_minor BIGINT NOT NULL CHECK (new_price_minor >= 0),
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS d2c_price_changes_variant_idx ON d2c_price_changes (org_id, variant_id);
ALTER TABLE d2c_price_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE d2c_price_changes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON d2c_price_changes;
CREATE POLICY org_isolation ON d2c_price_changes FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON d2c_price_changes TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('d2c_recommendations', NULL, 'draft'),
  ('d2c_recommendations', 'draft', 'active'),
  ('d2c_recommendations', 'active', 'paused'),
  ('d2c_recommendations', 'paused', 'active'),
  ('d2c_bundles', NULL, 'draft'),
  ('d2c_bundles', 'draft', 'pending_approval'),
  ('d2c_bundles', 'pending_approval', 'approved'),
  ('d2c_bundles', 'pending_approval', 'rejected'),
  ('d2c_bundles', 'approved', 'archived'),
  ('d2c_bundles', 'draft', 'archived'),
  ('d2c_subscriptions', NULL, 'active'),
  ('d2c_subscriptions', 'active', 'paused'),
  ('d2c_subscriptions', 'paused', 'active'),
  ('d2c_subscriptions', 'active', 'cancelled'),
  ('d2c_subscriptions', 'paused', 'cancelled'),
  ('d2c_price_rules', NULL, 'active'),
  ('d2c_price_rules', 'active', 'frozen'),
  ('d2c_price_rules', 'frozen', 'active')
ON CONFLICT DO NOTHING;
