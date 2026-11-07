-- P1-02 migration: product / variant / supplier mapping schema.
-- Authority for DDL + RLS. packages/commerce-core/src/schema.mjs is the
-- typed mirror; src/products.test.mjs asserts they match (drift test).
-- Money is ALWAYS integer minor units (price_minor, cost_minor) — never
-- floats. Supplier credentials are NEVER stored here (vault refs, P1-10).
-- Deferred to later items, explicitly: categories, inventory_snapshots,
-- landed_costs (pricing/ledger work, P1-03/P1-06).

CREATE TABLE IF NOT EXISTS suppliers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  adapter TEXT NOT NULL CHECK (adapter IN ('cj', 'doba', 'printful', 'printify', 'bigbuy', 'hypersku', 'eprolo', 'zendrop', 'custom_url')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);
CREATE INDEX IF NOT EXISTS suppliers_org_id_idx ON suppliers (org_id);

CREATE TABLE IF NOT EXISTS supplier_products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_id UUID NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  supplier_sku TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (supplier_id, supplier_sku)
);
CREATE INDEX IF NOT EXISTS supplier_products_supplier_id_idx ON supplier_products (supplier_id);

CREATE TABLE IF NOT EXISTS products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  brand_id UUID REFERENCES brands (id) ON DELETE SET NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, slug)
);
CREATE INDEX IF NOT EXISTS products_store_id_idx ON products (store_id);
CREATE INDEX IF NOT EXISTS products_brand_id_idx ON products (brand_id);

CREATE TABLE IF NOT EXISTS product_variants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  sku TEXT NOT NULL,
  title TEXT,
  price_minor INTEGER NOT NULL CHECK (price_minor >= 0),
  currency CHAR(3) NOT NULL,
  compare_at_minor INTEGER CHECK (compare_at_minor >= 0),
  weight_grams INTEGER CHECK (weight_grams >= 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (product_id, sku)
);
CREATE INDEX IF NOT EXISTS product_variants_product_id_idx ON product_variants (product_id);

CREATE TABLE IF NOT EXISTS product_options (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (product_id, name)
);
CREATE INDEX IF NOT EXISTS product_options_product_id_idx ON product_options (product_id);

CREATE TABLE IF NOT EXISTS product_option_values (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  option_id UUID NOT NULL REFERENCES product_options (id) ON DELETE CASCADE,
  value TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (option_id, value)
);
CREATE INDEX IF NOT EXISTS product_option_values_option_id_idx ON product_option_values (option_id);

CREATE TABLE IF NOT EXISTS variant_option_values (
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  option_value_id UUID NOT NULL REFERENCES product_option_values (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (variant_id, option_value_id)
);
CREATE INDEX IF NOT EXISTS variant_option_values_option_value_id_idx ON variant_option_values (option_value_id);

CREATE TABLE IF NOT EXISTS supplier_offers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  supplier_product_id UUID NOT NULL REFERENCES supplier_products (id) ON DELETE CASCADE,
  cost_minor INTEGER NOT NULL CHECK (cost_minor >= 0),
  currency CHAR(3) NOT NULL,
  lead_time_days INTEGER CHECK (lead_time_days >= 0),
  moq INTEGER NOT NULL DEFAULT 1 CHECK (moq >= 1),
  stock_status TEXT NOT NULL DEFAULT 'unknown' CHECK (stock_status IN ('in_stock', 'out_of_stock', 'unknown')),
  is_primary BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (variant_id, supplier_product_id)
);
CREATE INDEX IF NOT EXISTS supplier_offers_variant_id_idx ON supplier_offers (variant_id);
CREATE INDEX IF NOT EXISTS supplier_offers_supplier_product_id_idx ON supplier_offers (supplier_product_id);
CREATE UNIQUE INDEX IF NOT EXISTS supplier_offers_one_primary_per_variant
  ON supplier_offers (variant_id) WHERE is_primary;

-- Row-level security: same app.org_id session rule as P1-01 (FORCED).
-- Tables without org_id resolve their org through their parent chain.
ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE suppliers FORCE ROW LEVEL SECURITY;
ALTER TABLE supplier_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_products FORCE ROW LEVEL SECURITY;
ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
ALTER TABLE product_variants ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_variants FORCE ROW LEVEL SECURITY;
ALTER TABLE product_options ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_options FORCE ROW LEVEL SECURITY;
ALTER TABLE product_option_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_option_values FORCE ROW LEVEL SECURITY;
ALTER TABLE variant_option_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE variant_option_values FORCE ROW LEVEL SECURITY;
ALTER TABLE supplier_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_offers FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_isolation ON suppliers;
CREATE POLICY org_isolation ON suppliers FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

DROP POLICY IF EXISTS org_isolation ON supplier_products;
CREATE POLICY org_isolation ON supplier_products FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM suppliers s
    WHERE s.id = supplier_products.supplier_id
      AND s.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM suppliers s
    WHERE s.id = supplier_products.supplier_id
      AND s.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON products;
CREATE POLICY org_isolation ON products FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM stores st
    WHERE st.id = products.store_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM stores st
    WHERE st.id = products.store_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON product_variants;
CREATE POLICY org_isolation ON product_variants FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM products p JOIN stores st ON st.id = p.store_id
    WHERE p.id = product_variants.product_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM products p JOIN stores st ON st.id = p.store_id
    WHERE p.id = product_variants.product_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON product_options;
CREATE POLICY org_isolation ON product_options FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM products p JOIN stores st ON st.id = p.store_id
    WHERE p.id = product_options.product_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM products p JOIN stores st ON st.id = p.store_id
    WHERE p.id = product_options.product_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON product_option_values;
CREATE POLICY org_isolation ON product_option_values FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM product_options o
      JOIN products p ON p.id = o.product_id
      JOIN stores st ON st.id = p.store_id
    WHERE o.id = product_option_values.option_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM product_options o
      JOIN products p ON p.id = o.product_id
      JOIN stores st ON st.id = p.store_id
    WHERE o.id = product_option_values.option_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON variant_option_values;
CREATE POLICY org_isolation ON variant_option_values FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM product_variants v
      JOIN products p ON p.id = v.product_id
      JOIN stores st ON st.id = p.store_id
    WHERE v.id = variant_option_values.variant_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM product_variants v
      JOIN products p ON p.id = v.product_id
      JOIN stores st ON st.id = p.store_id
    WHERE v.id = variant_option_values.variant_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON supplier_offers;
CREATE POLICY org_isolation ON supplier_offers FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM product_variants v
      JOIN products p ON p.id = v.product_id
      JOIN stores st ON st.id = p.store_id
    WHERE v.id = supplier_offers.variant_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM product_variants v
      JOIN products p ON p.id = v.product_id
      JOIN stores st ON st.id = p.store_id
    WHERE v.id = supplier_offers.variant_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

GRANT USAGE ON SCHEMA public TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  suppliers, supplier_products, products, product_variants,
  product_options, product_option_values, variant_option_values,
  supplier_offers
  TO commerce_app;
