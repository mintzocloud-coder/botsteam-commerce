-- P1-03 migration: cart / checkout / price quote schema.
-- Authority for DDL + RLS. packages/commerce-core/src/schema.mjs is the
-- typed mirror; src/checkout.test.mjs asserts they match (drift test).
--
-- Money rules (enforced here, not just in the app):
-- * All money is integer minor units — never floats.
-- * price_quotes are IMMUTABLE: a BEFORE UPDATE OR DELETE trigger raises.
--   A new price means a new quote row; "current" = latest row with
--   valid_from <= now < valid_until. Never re-price a quote in place.
-- * checkout_lines.line_total_minor is GENERATED ALWAYS AS
--   (unit_price_minor * quantity) — the DB guarantees the arithmetic.
-- * checkout_sessions.total_minor is maintained ONLY by the
--   sync_checkout_total trigger on line changes; the app never writes it,
--   and payment (P1-04) recomputes the total from lines instead of
--   trusting the stored value.
-- * cart_items.unit_price_minor is the price at add-time (display
--   snapshot); the checkout line's quote is authoritative at payment.
-- * carts.session_token_hash is a SHA-256 hex of the guest token — the
--   raw token is never stored. customer_ref is opaque until the Customer
--   entity lands (P1-07), when it becomes a FK.
-- * Checkout status transitions are P1-04 (state axes); this item only
--   defines the status enum.

CREATE TABLE IF NOT EXISTS carts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  session_token_hash TEXT NOT NULL UNIQUE CHECK (session_token_hash ~ '^[0-9a-f]{64}$'),
  customer_ref TEXT,
  currency CHAR(3) NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'abandoned', 'converted', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS carts_store_id_idx ON carts (store_id);

CREATE TABLE IF NOT EXISTS cart_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cart_id UUID NOT NULL REFERENCES carts (id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  quantity INTEGER NOT NULL CHECK (quantity >= 1),
  unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  currency CHAR(3) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (cart_id, variant_id)
);
CREATE INDEX IF NOT EXISTS cart_items_cart_id_idx ON cart_items (cart_id);
CREATE INDEX IF NOT EXISTS cart_items_variant_id_idx ON cart_items (variant_id);

CREATE TABLE IF NOT EXISTS price_quotes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  currency CHAR(3) NOT NULL,
  compare_at_minor INTEGER CHECK (compare_at_minor >= 0),
  valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_until TIMESTAMPTZ NOT NULL,
  issued_by TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (valid_until > valid_from)
);
CREATE INDEX IF NOT EXISTS price_quotes_variant_id_idx ON price_quotes (variant_id);

CREATE TABLE IF NOT EXISTS checkout_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cart_id UUID NOT NULL UNIQUE REFERENCES carts (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'pending_payment', 'paid', 'failed', 'cancelled', 'expired')),
  total_minor INTEGER NOT NULL DEFAULT 0 CHECK (total_minor >= 0),
  currency CHAR(3) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  payment_intent_ref TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS checkout_sessions_cart_id_idx ON checkout_sessions (cart_id);

CREATE TABLE IF NOT EXISTS checkout_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  checkout_id UUID NOT NULL REFERENCES checkout_sessions (id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  quote_id UUID NOT NULL REFERENCES price_quotes (id) ON DELETE RESTRICT,
  quantity INTEGER NOT NULL CHECK (quantity >= 1),
  unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  line_total_minor INTEGER GENERATED ALWAYS AS (unit_price_minor * quantity) STORED,
  currency CHAR(3) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (checkout_id, variant_id)
);
CREATE INDEX IF NOT EXISTS checkout_lines_checkout_id_idx ON checkout_lines (checkout_id);
CREATE INDEX IF NOT EXISTS checkout_lines_variant_id_idx ON checkout_lines (variant_id);
CREATE INDEX IF NOT EXISTS checkout_lines_quote_id_idx ON checkout_lines (quote_id);

-- Price quotes are immutable: any UPDATE or DELETE raises.
CREATE OR REPLACE FUNCTION prevent_quote_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'price_quotes are immutable: issue a new quote instead';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS prevent_quote_change ON price_quotes;
CREATE TRIGGER prevent_quote_change BEFORE UPDATE OR DELETE ON price_quotes
  FOR EACH ROW EXECUTE FUNCTION prevent_quote_change();

-- Checkout total is maintained by this trigger from the lines.
CREATE OR REPLACE FUNCTION sync_checkout_total() RETURNS trigger AS $$
BEGIN
  UPDATE checkout_sessions
  SET total_minor = COALESCE(
        (SELECT SUM(line_total_minor) FROM checkout_lines
         WHERE checkout_id = COALESCE(NEW.checkout_id, OLD.checkout_id)), 0),
      updated_at = now()
  WHERE id = COALESCE(NEW.checkout_id, OLD.checkout_id);
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS sync_checkout_total ON checkout_lines;
CREATE TRIGGER sync_checkout_total AFTER INSERT OR UPDATE OR DELETE ON checkout_lines
  FOR EACH ROW EXECUTE FUNCTION sync_checkout_total();

-- Row-level security: same app.org_id session rule as P1-01/P1-02 (FORCED).
ALTER TABLE carts ENABLE ROW LEVEL SECURITY;
ALTER TABLE carts FORCE ROW LEVEL SECURITY;
ALTER TABLE cart_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE cart_items FORCE ROW LEVEL SECURITY;
ALTER TABLE price_quotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE price_quotes FORCE ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE checkout_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkout_lines FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_isolation ON carts;
CREATE POLICY org_isolation ON carts FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM stores st
    WHERE st.id = carts.store_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM stores st
    WHERE st.id = carts.store_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON cart_items;
CREATE POLICY org_isolation ON cart_items FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM carts c JOIN stores st ON st.id = c.store_id
    WHERE c.id = cart_items.cart_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM carts c JOIN stores st ON st.id = c.store_id
    WHERE c.id = cart_items.cart_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON price_quotes;
CREATE POLICY org_isolation ON price_quotes FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM product_variants v
      JOIN products p ON p.id = v.product_id
      JOIN stores st ON st.id = p.store_id
    WHERE v.id = price_quotes.variant_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM product_variants v
      JOIN products p ON p.id = v.product_id
      JOIN stores st ON st.id = p.store_id
    WHERE v.id = price_quotes.variant_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON checkout_sessions;
CREATE POLICY org_isolation ON checkout_sessions FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM carts c JOIN stores st ON st.id = c.store_id
    WHERE c.id = checkout_sessions.cart_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM carts c JOIN stores st ON st.id = c.store_id
    WHERE c.id = checkout_sessions.cart_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON checkout_lines;
CREATE POLICY org_isolation ON checkout_lines FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM checkout_sessions s
      JOIN carts c ON c.id = s.cart_id
      JOIN stores st ON st.id = c.store_id
    WHERE s.id = checkout_lines.checkout_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM checkout_sessions s
      JOIN carts c ON c.id = s.cart_id
      JOIN stores st ON st.id = c.store_id
    WHERE s.id = checkout_lines.checkout_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

GRANT USAGE ON SCHEMA public TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  carts, cart_items, price_quotes, checkout_sessions, checkout_lines
  TO commerce_app;
