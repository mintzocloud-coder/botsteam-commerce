-- 0053 Commerce Models, multi-vendor / reseller / affiliate / wholesale
-- dropshipping / corporate gifting / omnichannel (COMMERCE_MODELS.md §4).
--
-- A vendor sells ON the store (a supplier sells TO the platform — the
-- two are different accounts). A vendor lists products through their
-- own offers (cost + the price they sell at); an order's lines split
-- per vendor, and the vendor's commission comes from the realised
-- margin on their lines only. Vendors never see each other's data:
-- every table below is RLS ENABLED + FORCED with org_isolation, and
-- the vendor's rows are scoped by (org_id, vendor_id).
--
-- A reseller buys stock to resell: reseller price lists + MOQ, and
-- their orders are tracked per reseller. An affiliate brings a
-- customer: first-touch attribution by link, recorded at order time,
-- commission from the realised margin on the whole order. Wholesale
-- dropshipping fulfils an approved B2B purchase order direct from
-- the supplier (verified create_order capability + the B2B approval
-- chain); the tracking flows back to the company. A corporate gift
-- order is one bulk order for a company with a recipient list, one
-- fulfilment per recipient, and one invoice for the company.
-- Omnichannel is one inventory + one order book: every order carries
-- a channel (web / agent / pos / manual) and a source; stock is
-- shared and reservations are counted in inventory_records, never
-- double-counted.
CREATE TABLE IF NOT EXISTS mv_vendors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  email TEXT NOT NULL CHECK (char_length(email) BETWEEN 3 AND 320),
  commission_bps INTEGER NOT NULL CHECK (commission_bps BETWEEN 0 AND 10000),
  payout_ref TEXT CHECK (payout_ref IS NULL OR payout_ref LIKE 'vault://%'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'rejected', 'suspended')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, email)
);
CREATE TABLE IF NOT EXISTS mv_vendor_offers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  vendor_id UUID NOT NULL REFERENCES mv_vendors (id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  cost_minor INTEGER NOT NULL CHECK (cost_minor >= 0),
  price_minor INTEGER NOT NULL CHECK (price_minor > 0),
  currency CHAR(3) NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, vendor_id, variant_id)
);
-- One active offer per variant across all vendors: the active offer
-- is the listing, and its price is the storefront price while active.
CREATE UNIQUE INDEX IF NOT EXISTS mv_vendor_offers_one_active_per_variant
  ON mv_vendor_offers (variant_id) WHERE status = 'active';
CREATE TABLE IF NOT EXISTS mv_vendor_commissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  vendor_id UUID NOT NULL REFERENCES mv_vendors (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  order_line_id UUID NOT NULL REFERENCES merchant_order_lines (id) ON DELETE CASCADE,
  revenue_minor INTEGER NOT NULL CHECK (revenue_minor >= 0),
  cost_minor INTEGER NOT NULL CHECK (cost_minor >= 0),
  margin_minor INTEGER CHECK (margin_minor IS NULL OR margin_minor >= 0),
  commission_minor INTEGER CHECK (commission_minor IS NULL OR commission_minor >= 0),
  rate_bps INTEGER NOT NULL CHECK (rate_bps BETWEEN 0 AND 10000),
  settlement_batch_id UUID REFERENCES settlement_batches (id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, vendor_id, order_line_id)
);
CREATE TABLE IF NOT EXISTS mv_resellers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  email TEXT NOT NULL CHECK (char_length(email) BETWEEN 3 AND 320),
  customer_id UUID REFERENCES customers (id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'rejected', 'suspended')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, email)
);
CREATE TABLE IF NOT EXISTS mv_reseller_price_lists (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  reseller_id UUID NOT NULL REFERENCES mv_resellers (id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  price_minor INTEGER NOT NULL CHECK (price_minor > 0),
  moq INTEGER NOT NULL DEFAULT 1 CHECK (moq >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, reseller_id, variant_id)
);
CREATE TABLE IF NOT EXISTS mv_reseller_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  reseller_id UUID NOT NULL REFERENCES mv_resellers (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, order_id)
);
CREATE TABLE IF NOT EXISTS mv_affiliates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  email TEXT NOT NULL CHECK (char_length(email) BETWEEN 3 AND 320),
  code TEXT NOT NULL CHECK (code ~ '^[a-z0-9][a-z0-9-]{2,31}$'),
  commission_bps INTEGER NOT NULL CHECK (commission_bps BETWEEN 0 AND 10000),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'rejected', 'suspended')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, code)
);
CREATE TABLE IF NOT EXISTS mv_affiliate_clicks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  affiliate_id UUID NOT NULL REFERENCES mv_affiliates (id) ON DELETE CASCADE,
  session_token_hash TEXT NOT NULL CHECK (session_token_hash ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, session_token_hash)
);
CREATE TABLE IF NOT EXISTS mv_affiliate_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  affiliate_id UUID NOT NULL REFERENCES mv_affiliates (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  commission_minor INTEGER CHECK (commission_minor IS NULL OR commission_minor >= 0),
  rate_bps INTEGER NOT NULL CHECK (rate_bps BETWEEN 0 AND 10000),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, order_id)
);
CREATE TABLE IF NOT EXISTS mv_po_fulfilments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  po_id UUID NOT NULL REFERENCES b2b_purchase_orders (id) ON DELETE CASCADE,
  supplier_purchase_id UUID NOT NULL REFERENCES supplier_purchases (id) ON DELETE CASCADE,
  tracking_ref TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'shipped', 'delivered')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, po_id, supplier_purchase_id)
);
CREATE TABLE IF NOT EXISTS mv_gift_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES b2b_companies (id) ON DELETE CASCADE,
  message TEXT CHECK (message IS NULL OR char_length(message) <= 1000),
  order_id UUID REFERENCES merchant_orders (id) ON DELETE SET NULL,
  invoice_id UUID REFERENCES invoices (id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'fulfilled', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mv_gift_recipients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  gift_order_id UUID NOT NULL REFERENCES mv_gift_orders (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  email TEXT NOT NULL CHECK (char_length(email) BETWEEN 3 AND 320),
  address JSONB NOT NULL DEFAULT '{}'::jsonb,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  quantity INTEGER NOT NULL CHECK (quantity >= 1),
  fulfilment_id UUID REFERENCES fulfillments (id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'shipped', 'delivered')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mv_order_channels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('web', 'agent', 'pos', 'manual')),
  source TEXT CHECK (source IS NULL OR char_length(source) <= 200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, order_id)
);
ALTER TABLE mv_vendors ENABLE ROW LEVEL SECURITY;
ALTER TABLE mv_vendors FORCE ROW LEVEL SECURITY;
ALTER TABLE mv_vendor_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE mv_vendor_offers FORCE ROW LEVEL SECURITY;
ALTER TABLE mv_vendor_commissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE mv_vendor_commissions FORCE ROW LEVEL SECURITY;
ALTER TABLE mv_resellers ENABLE ROW LEVEL SECURITY;
ALTER TABLE mv_resellers FORCE ROW LEVEL SECURITY;
ALTER TABLE mv_reseller_price_lists ENABLE ROW LEVEL SECURITY;
ALTER TABLE mv_reseller_price_lists FORCE ROW LEVEL SECURITY;
ALTER TABLE mv_reseller_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE mv_reseller_orders FORCE ROW LEVEL SECURITY;
ALTER TABLE mv_affiliates ENABLE ROW LEVEL SECURITY;
ALTER TABLE mv_affiliates FORCE ROW LEVEL SECURITY;
ALTER TABLE mv_affiliate_clicks ENABLE ROW LEVEL SECURITY;
ALTER TABLE mv_affiliate_clicks FORCE ROW LEVEL SECURITY;
ALTER TABLE mv_affiliate_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE mv_affiliate_orders FORCE ROW LEVEL SECURITY;
ALTER TABLE mv_po_fulfilments ENABLE ROW LEVEL SECURITY;
ALTER TABLE mv_po_fulfilments FORCE ROW LEVEL SECURITY;
ALTER TABLE mv_gift_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE mv_gift_orders FORCE ROW LEVEL SECURITY;
ALTER TABLE mv_gift_recipients ENABLE ROW LEVEL SECURITY;
ALTER TABLE mv_gift_recipients FORCE ROW LEVEL SECURITY;
ALTER TABLE mv_order_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE mv_order_channels FORCE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mv_vendors' AND policyname = 'org_isolation') THEN
    CREATE POLICY org_isolation ON mv_vendors USING (org_id = current_setting('app.org_id', true)::uuid) WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mv_vendor_offers' AND policyname = 'org_isolation') THEN
    CREATE POLICY org_isolation ON mv_vendor_offers USING (org_id = current_setting('app.org_id', true)::uuid) WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mv_vendor_commissions' AND policyname = 'org_isolation') THEN
    CREATE POLICY org_isolation ON mv_vendor_commissions USING (org_id = current_setting('app.org_id', true)::uuid) WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mv_resellers' AND policyname = 'org_isolation') THEN
    CREATE POLICY org_isolation ON mv_resellers USING (org_id = current_setting('app.org_id', true)::uuid) WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mv_reseller_price_lists' AND policyname = 'org_isolation') THEN
    CREATE POLICY org_isolation ON mv_reseller_price_lists USING (org_id = current_setting('app.org_id', true)::uuid) WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mv_reseller_orders' AND policyname = 'org_isolation') THEN
    CREATE POLICY org_isolation ON mv_reseller_orders USING (org_id = current_setting('app.org_id', true)::uuid) WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mv_affiliates' AND policyname = 'org_isolation') THEN
    CREATE POLICY org_isolation ON mv_affiliates USING (org_id = current_setting('app.org_id', true)::uuid) WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mv_affiliate_clicks' AND policyname = 'org_isolation') THEN
    CREATE POLICY org_isolation ON mv_affiliate_clicks USING (org_id = current_setting('app.org_id', true)::uuid) WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mv_affiliate_orders' AND policyname = 'org_isolation') THEN
    CREATE POLICY org_isolation ON mv_affiliate_orders USING (org_id = current_setting('app.org_id', true)::uuid) WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mv_po_fulfilments' AND policyname = 'org_isolation') THEN
    CREATE POLICY org_isolation ON mv_po_fulfilments USING (org_id = current_setting('app.org_id', true)::uuid) WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mv_gift_orders' AND policyname = 'org_isolation') THEN
    CREATE POLICY org_isolation ON mv_gift_orders USING (org_id = current_setting('app.org_id', true)::uuid) WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mv_gift_recipients' AND policyname = 'org_isolation') THEN
    CREATE POLICY org_isolation ON mv_gift_recipients USING (org_id = current_setting('app.org_id', true)::uuid) WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mv_order_channels' AND policyname = 'org_isolation') THEN
    CREATE POLICY org_isolation ON mv_order_channels USING (org_id = current_setting('app.org_id', true)::uuid) WITH CHECK (org_id = current_setting('app.org_id', true)::uuid);
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON mv_vendors TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON mv_vendor_offers TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON mv_vendor_commissions TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON mv_resellers TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON mv_reseller_price_lists TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON mv_reseller_orders TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON mv_affiliates TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON mv_affiliate_clicks TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON mv_affiliate_orders TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON mv_po_fulfilments TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON mv_gift_orders TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON mv_gift_recipients TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON mv_order_channels TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('mv_vendors', NULL, 'pending'),
  ('mv_vendors', 'pending', 'active'),
  ('mv_vendors', 'pending', 'rejected'),
  ('mv_vendors', 'active', 'suspended'),
  ('mv_vendors', 'suspended', 'active'),
  ('mv_vendor_offers', NULL, 'draft'),
  ('mv_vendor_offers', 'draft', 'active'),
  ('mv_vendor_offers', 'active', 'paused'),
  ('mv_vendor_offers', 'paused', 'active'),
  ('mv_vendor_offers', 'active', 'archived'),
  ('mv_vendor_commissions', NULL, 'pending'),
  ('mv_vendor_commissions', 'pending', 'paid'),
  ('mv_resellers', NULL, 'pending'),
  ('mv_resellers', 'pending', 'active'),
  ('mv_resellers', 'pending', 'rejected'),
  ('mv_resellers', 'active', 'suspended'),
  ('mv_resellers', 'suspended', 'active'),
  ('mv_affiliates', NULL, 'pending'),
  ('mv_affiliates', 'pending', 'active'),
  ('mv_affiliates', 'pending', 'rejected'),
  ('mv_affiliates', 'active', 'suspended'),
  ('mv_affiliates', 'suspended', 'active'),
  ('mv_affiliate_orders', NULL, 'pending'),
  ('mv_affiliate_orders', 'pending', 'paid'),
  ('mv_gift_orders', NULL, 'draft'),
  ('mv_gift_orders', 'draft', 'submitted'),
  ('mv_gift_orders', 'submitted', 'fulfilled'),
  ('mv_gift_orders', 'draft', 'cancelled'),
  ('mv_gift_orders', 'submitted', 'cancelled')
ON CONFLICT DO NOTHING;
