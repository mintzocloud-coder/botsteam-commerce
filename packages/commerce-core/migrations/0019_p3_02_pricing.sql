-- 0019_p3_02_pricing.sql — P3-02: authoritative server-side checkout pricing.
--
-- The price a customer pays is computed HERE, from server data only:
-- checkout lines cross-checked against their immutable variant quotes,
-- freight from the store's shipping rule for the destination country,
-- tax from the store's tax rule for that country. The client can never
-- supply a price, a freight, a tax or a total — there is no input for
-- one anywhere in the pricing path.
--
-- Market gate (F22): a country with NO shipping rule is NOT shippable —
-- pricing refuses with market_not_shippable and the order is never
-- placed. Tax with NO rule is 0 for that market, recorded as
-- tax_rule_id NULL on the quote so the absence is auditable (never a
-- silent global 0% — P3-09 adds legally-reviewed defaults per market).
--
-- The quote is tamper-evident: hash = SHA-256 of the canonical inputs
-- (checkout, store, currency, country, amounts, rule ids, expiry, and
-- every line's variant/qty/price/quote). verifyQuote recomputes it.

-- ---- shipping_rules: one rule per (store, country) ----
CREATE TABLE IF NOT EXISTS shipping_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  country CHAR(2) NOT NULL,
  rate_minor INTEGER NOT NULL CHECK (rate_minor >= 0),
  free_above_minor INTEGER CHECK (free_above_minor IS NULL OR free_above_minor >= 0),
  currency CHAR(3) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, country)
);

-- ---- tax_rules: one rule per (store, country) ----
CREATE TABLE IF NOT EXISTS tax_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  country CHAR(2) NOT NULL,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  rate_bps INTEGER NOT NULL CHECK (rate_bps BETWEEN 0 AND 10000),
  inclusive BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, country)
);

-- ---- checkout_price_quotes: the authoritative priced quote ----
CREATE TABLE IF NOT EXISTS checkout_price_quotes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  checkout_id UUID NOT NULL REFERENCES checkout_sessions (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  currency CHAR(3) NOT NULL,
  country CHAR(2) NOT NULL,
  subtotal_minor INTEGER NOT NULL CHECK (subtotal_minor >= 0),
  freight_minor INTEGER NOT NULL CHECK (freight_minor >= 0),
  tax_minor INTEGER NOT NULL CHECK (tax_minor >= 0),
  discount_minor INTEGER NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  total_minor INTEGER NOT NULL CHECK (total_minor >= 0),
  shipping_rule_id UUID REFERENCES shipping_rules (id) ON DELETE SET NULL,
  tax_rule_id UUID REFERENCES tax_rules (id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS checkout_price_quotes_checkout_id_idx ON checkout_price_quotes (checkout_id);

-- ---- merchant_orders carries the priced components ----
ALTER TABLE merchant_orders ADD COLUMN IF NOT EXISTS freight_minor INTEGER NOT NULL DEFAULT 0 CHECK (freight_minor >= 0);
ALTER TABLE merchant_orders ADD COLUMN IF NOT EXISTS tax_minor INTEGER NOT NULL DEFAULT 0 CHECK (tax_minor >= 0);
ALTER TABLE merchant_orders ADD COLUMN IF NOT EXISTS discount_minor INTEGER NOT NULL DEFAULT 0 CHECK (discount_minor >= 0);
ALTER TABLE merchant_orders ADD COLUMN IF NOT EXISTS price_quote_id UUID REFERENCES checkout_price_quotes (id) ON DELETE SET NULL;

-- The order total is lines + freight + tax - discount. The lines trigger
-- (P1-04) now adds the order's own priced components; a second trigger
-- keeps the total right when the components themselves are updated.
CREATE OR REPLACE FUNCTION sync_order_total() RETURNS trigger AS $$
BEGIN
  UPDATE merchant_orders
  SET total_minor = COALESCE(
        (SELECT SUM(line_total_minor) FROM merchant_order_lines
         WHERE order_id = COALESCE(NEW.order_id, OLD.order_id)), 0)
      + COALESCE(freight_minor, 0) + COALESCE(tax_minor, 0) - COALESCE(discount_minor, 0),
      updated_at = now()
  WHERE id = COALESCE(NEW.order_id, OLD.order_id);
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION sync_order_total_from_order() RETURNS trigger AS $$
BEGIN
  NEW.total_minor = COALESCE(
      (SELECT SUM(line_total_minor) FROM merchant_order_lines WHERE order_id = NEW.id), 0)
    + COALESCE(NEW.freight_minor, 0) + COALESCE(NEW.tax_minor, 0) - COALESCE(NEW.discount_minor, 0);
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS sync_order_total_on_order ON merchant_orders;
CREATE TRIGGER sync_order_total_on_order BEFORE UPDATE OF freight_minor, tax_minor, discount_minor ON merchant_orders
  FOR EACH ROW EXECUTE FUNCTION sync_order_total_from_order();

-- ---- row-level security (FORCED, same app.org_id rule as P1-01..P3-01) ----
ALTER TABLE shipping_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE shipping_rules FORCE ROW LEVEL SECURITY;
ALTER TABLE tax_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE tax_rules FORCE ROW LEVEL SECURITY;
ALTER TABLE checkout_price_quotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkout_price_quotes FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_isolation ON shipping_rules;
CREATE POLICY org_isolation ON shipping_rules FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

DROP POLICY IF EXISTS org_isolation ON tax_rules;
CREATE POLICY org_isolation ON tax_rules FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

DROP POLICY IF EXISTS org_isolation ON checkout_price_quotes;
CREATE POLICY org_isolation ON checkout_price_quotes FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

GRANT USAGE ON SCHEMA public TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON shipping_rules, tax_rules, checkout_price_quotes TO commerce_app;
