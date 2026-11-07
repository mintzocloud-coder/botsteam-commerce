-- P1-04 migration: order / payment / supplier / refund state axes + events.
-- Authority for DDL + RLS. packages/commerce-core/src/schema.mjs is the
-- typed mirror; src/orders.test.mjs asserts they match (drift test).
--
-- STATE MACHINES are table-driven, not hardcoded in triggers:
-- `state_transitions` holds every legal (entity, from_status, to_status)
-- row; from_status NULL means "allowed initial status on INSERT". The
-- trigger `enforce_state_transition` reads TG_TABLE_NAME as the entity.
-- state_transitions is GLOBAL config (no org) — it has NO RLS and
-- commerce_app gets SELECT only.
--
-- Money fences (enforced here, not just in the app):
-- * merchant_order_lines are IMMUTABLE (trigger raises on UPDATE/DELETE);
--   refunds are separate rows, never line edits.
-- * merchant_orders.total_minor is maintained ONLY by the
--   sync_order_total trigger from the lines.
-- * payment_intents: amount + currency MUST equal the order's total at
--   INSERT (check_payment_amount trigger). Full payment only — no
--   partial payments in v1.
-- * refunds: cumulative (pending + succeeded) refunds for an order can
--   never exceed the order total (check_refund_ceiling trigger).
-- * payment_events and tracking_events are APPEND-ONLY (trigger raises
--   on UPDATE/DELETE).
-- * payment_events.payload is JSONB for the provider payload. The app
--   MUST scrub PAN/CVV before insert (P1-05 audit rule will verify);
--   never store raw card data.
-- * One non-terminal payment intent per order (partial unique index).
-- * Order status is NOT auto-updated by refunds — the app/worker updates
--   it (P1-06) after a refund succeeds; the machine only gates the
--   transitions.

-- ---- global state-transition table (no RLS; SELECT-only for the app) ----
CREATE TABLE IF NOT EXISTS state_transitions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  UNIQUE (entity, from_status, to_status)
);

-- Seed: (entity, from_status, to_status). NULL from_status = initial status.
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  -- merchant_orders: initial 'placed'
  ('merchant_orders', NULL, 'placed'),
  ('merchant_orders', 'placed', 'paid'), ('merchant_orders', 'placed', 'cancelled'),
  ('merchant_orders', 'paid', 'processing'), ('merchant_orders', 'paid', 'cancelled'), ('merchant_orders', 'paid', 'refunded'),
  ('merchant_orders', 'processing', 'fulfilled'), ('merchant_orders', 'processing', 'cancelled'), ('merchant_orders', 'processing', 'refunded'),
  ('merchant_orders', 'fulfilled', 'delivered'), ('merchant_orders', 'fulfilled', 'refunded'), ('merchant_orders', 'fulfilled', 'partially_refunded'),
  ('merchant_orders', 'delivered', 'refunded'), ('merchant_orders', 'delivered', 'partially_refunded'),
  ('merchant_orders', 'partially_refunded', 'refunded'),
  -- payment_intents: initial 'created'
  ('payment_intents', NULL, 'created'),
  ('payment_intents', 'created', 'requires_action'), ('payment_intents', 'created', 'processing'), ('payment_intents', 'created', 'cancelled'), ('payment_intents', 'created', 'failed'),
  ('payment_intents', 'requires_action', 'processing'), ('payment_intents', 'requires_action', 'failed'), ('payment_intents', 'requires_action', 'cancelled'),
  ('payment_intents', 'processing', 'succeeded'), ('payment_intents', 'processing', 'failed'),
  -- supplier_purchases: initial 'draft'
  ('supplier_purchases', NULL, 'draft'),
  ('supplier_purchases', 'draft', 'placed'), ('supplier_purchases', 'draft', 'cancelled'),
  ('supplier_purchases', 'placed', 'confirmed'), ('supplier_purchases', 'placed', 'failed'), ('supplier_purchases', 'placed', 'cancelled'),
  ('supplier_purchases', 'confirmed', 'shipped'), ('supplier_purchases', 'confirmed', 'failed'), ('supplier_purchases', 'confirmed', 'cancelled'),
  ('supplier_purchases', 'shipped', 'delivered'), ('supplier_purchases', 'shipped', 'failed'),
  -- fulfillments: initial 'pending'
  ('fulfillments', NULL, 'pending'),
  ('fulfillments', 'pending', 'packed'), ('fulfillments', 'pending', 'cancelled'), ('fulfillments', 'pending', 'failed'),
  ('fulfillments', 'packed', 'shipped'), ('fulfillments', 'packed', 'cancelled'), ('fulfillments', 'packed', 'failed'),
  ('fulfillments', 'shipped', 'delivered'), ('fulfillments', 'shipped', 'failed'),
  -- return_requests: initial 'requested'
  ('return_requests', NULL, 'requested'),
  ('return_requests', 'requested', 'approved'), ('return_requests', 'requested', 'rejected'), ('return_requests', 'requested', 'cancelled'),
  ('return_requests', 'approved', 'received'), ('return_requests', 'approved', 'cancelled'),
  ('return_requests', 'received', 'completed'),
  -- refunds: initial 'pending'
  ('refunds', NULL, 'pending'),
  ('refunds', 'pending', 'succeeded'), ('refunds', 'pending', 'failed'), ('refunds', 'pending', 'cancelled')
ON CONFLICT (entity, from_status, to_status) DO NOTHING;

CREATE OR REPLACE FUNCTION enforce_state_transition() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM state_transitions
                   WHERE entity = TG_TABLE_NAME AND from_status IS NULL AND to_status = NEW.status) THEN
      RAISE EXCEPTION 'illegal initial status % for %', NEW.status, TG_TABLE_NAME;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IS DISTINCT FROM NEW.status THEN
    IF NOT EXISTS (SELECT 1 FROM state_transitions
                   WHERE entity = TG_TABLE_NAME AND from_status = OLD.status AND to_status = NEW.status) THEN
      RAISE EXCEPTION 'illegal status transition % -> % for %', OLD.status, NEW.status, TG_TABLE_NAME;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ---- merchant_orders ----
CREATE TABLE IF NOT EXISTS merchant_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  checkout_id UUID NOT NULL REFERENCES checkout_sessions (id) ON DELETE RESTRICT,
  order_number TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'placed' CHECK (status IN ('placed', 'paid', 'processing', 'fulfilled', 'delivered', 'cancelled', 'refunded', 'partially_refunded')),
  total_minor INTEGER NOT NULL DEFAULT 0 CHECK (total_minor >= 0),
  currency CHAR(3) NOT NULL,
  customer_ref TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, order_number)
);
CREATE INDEX IF NOT EXISTS merchant_orders_store_id_idx ON merchant_orders (store_id);
CREATE INDEX IF NOT EXISTS merchant_orders_checkout_id_idx ON merchant_orders (checkout_id);

CREATE TABLE IF NOT EXISTS merchant_order_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  quote_id UUID NOT NULL REFERENCES price_quotes (id) ON DELETE RESTRICT,
  quantity INTEGER NOT NULL CHECK (quantity >= 1),
  unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  line_total_minor INTEGER GENERATED ALWAYS AS (unit_price_minor * quantity) STORED,
  currency CHAR(3) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (order_id, variant_id)
);
CREATE INDEX IF NOT EXISTS merchant_order_lines_order_id_idx ON merchant_order_lines (order_id);

-- Order lines are immutable: refunds are separate rows, never line edits.
CREATE OR REPLACE FUNCTION prevent_order_line_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'merchant_order_lines are immutable: use refunds for corrections';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS prevent_order_line_change ON merchant_order_lines;
CREATE TRIGGER prevent_order_line_change BEFORE UPDATE OR DELETE ON merchant_order_lines
  FOR EACH ROW EXECUTE FUNCTION prevent_order_line_change();

-- Order total is maintained by this trigger from the lines.
CREATE OR REPLACE FUNCTION sync_order_total() RETURNS trigger AS $$
BEGIN
  UPDATE merchant_orders
  SET total_minor = COALESCE(
        (SELECT SUM(line_total_minor) FROM merchant_order_lines
         WHERE order_id = COALESCE(NEW.order_id, OLD.order_id)), 0),
      updated_at = now()
  WHERE id = COALESCE(NEW.order_id, OLD.order_id);
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS sync_order_total ON merchant_order_lines;
CREATE TRIGGER sync_order_total AFTER INSERT OR UPDATE OR DELETE ON merchant_order_lines
  FOR EACH ROW EXECUTE FUNCTION sync_order_total();

-- ---- payment_intents ----
CREATE TABLE IF NOT EXISTS payment_intents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('razorpay', 'stripe')),
  provider_intent_id TEXT,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  currency CHAR(3) NOT NULL,
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'requires_action', 'processing', 'succeeded', 'failed', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_intents_order_id_idx ON payment_intents (order_id);
CREATE UNIQUE INDEX IF NOT EXISTS payment_intents_one_active_per_order
  ON payment_intents (order_id) WHERE status IN ('created', 'requires_action', 'processing');

-- A payment intent must match the order total exactly (full payment only).
CREATE OR REPLACE FUNCTION check_payment_amount() RETURNS trigger AS $$
DECLARE
  order_total INTEGER;
  order_currency CHAR(3);
BEGIN
  SELECT total_minor, currency INTO order_total, order_currency FROM merchant_orders WHERE id = NEW.order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment intent references an unknown order';
  END IF;
  IF NEW.amount_minor <> order_total OR NEW.currency <> order_currency THEN
    RAISE EXCEPTION 'payment intent amount/currency must equal the order total';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS check_payment_amount ON payment_intents;
CREATE TRIGGER check_payment_amount BEFORE INSERT ON payment_intents
  FOR EACH ROW EXECUTE FUNCTION check_payment_amount();

-- ---- payment_events (append-only) ----
CREATE TABLE IF NOT EXISTS payment_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_intent_id UUID NOT NULL REFERENCES payment_intents (id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('intent_created', 'authorized', 'captured', 'failed', 'cancelled', 'refunded')),
  provider_event_id TEXT,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  currency CHAR(3) NOT NULL,
  payload JSONB,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (payment_intent_id, provider_event_id)
);
CREATE INDEX IF NOT EXISTS payment_events_intent_id_idx ON payment_events (payment_intent_id);

CREATE OR REPLACE FUNCTION prevent_event_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: events are never edited or deleted', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS prevent_payment_event_change ON payment_events;
CREATE TRIGGER prevent_payment_event_change BEFORE UPDATE OR DELETE ON payment_events
  FOR EACH ROW EXECUTE FUNCTION prevent_event_change();

-- ---- supplier_purchases ----
CREATE TABLE IF NOT EXISTS supplier_purchases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  supplier_order_ref TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'placed', 'confirmed', 'shipped', 'delivered', 'cancelled', 'failed')),
  cost_minor INTEGER NOT NULL CHECK (cost_minor >= 0),
  currency CHAR(3) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (order_id, supplier_id)
);
CREATE INDEX IF NOT EXISTS supplier_purchases_order_id_idx ON supplier_purchases (order_id);
CREATE INDEX IF NOT EXISTS supplier_purchases_supplier_id_idx ON supplier_purchases (supplier_id);

-- ---- fulfillments ----
CREATE TABLE IF NOT EXISTS fulfillments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  supplier_purchase_id UUID NOT NULL REFERENCES supplier_purchases (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'packed', 'shipped', 'delivered', 'cancelled', 'failed')),
  tracking_number TEXT,
  carrier TEXT,
  shipped_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fulfillments_order_id_idx ON fulfillments (order_id);

-- ---- tracking_events (append-only) ----
CREATE TABLE IF NOT EXISTS tracking_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fulfillment_id UUID NOT NULL REFERENCES fulfillments (id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  location TEXT,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tracking_events_fulfillment_id_idx ON tracking_events (fulfillment_id);

DROP TRIGGER IF EXISTS prevent_tracking_event_change ON tracking_events;
CREATE TRIGGER prevent_tracking_event_change BEFORE UPDATE OR DELETE ON tracking_events
  FOR EACH ROW EXECUTE FUNCTION prevent_event_change();

-- ---- return_requests ----
CREATE TABLE IF NOT EXISTS return_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'rejected', 'received', 'completed', 'cancelled')),
  requested_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS return_requests_order_id_idx ON return_requests (order_id);

-- ---- refunds ----
CREATE TABLE IF NOT EXISTS refunds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  return_request_id UUID REFERENCES return_requests (id) ON DELETE SET NULL,
  payment_intent_id UUID NOT NULL REFERENCES payment_intents (id) ON DELETE CASCADE,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed', 'cancelled')),
  provider_refund_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS refunds_order_id_idx ON refunds (order_id);
CREATE INDEX IF NOT EXISTS refunds_payment_intent_id_idx ON refunds (payment_intent_id);

-- Cumulative (pending + succeeded) refunds can never exceed the order total.
CREATE OR REPLACE FUNCTION check_refund_ceiling() RETURNS trigger AS $$
DECLARE
  order_total INTEGER;
  refunded_so_far INTEGER;
BEGIN
  SELECT total_minor INTO order_total FROM merchant_orders WHERE id = NEW.order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'refund references an unknown order';
  END IF;
  SELECT COALESCE(SUM(amount_minor), 0) INTO refunded_so_far FROM refunds
  WHERE order_id = NEW.order_id AND status IN ('pending', 'succeeded');
  IF refunded_so_far + NEW.amount_minor > order_total THEN
    RAISE EXCEPTION 'cumulative refunds would exceed the order total';
  END IF;
  IF NEW.currency <> (SELECT currency FROM merchant_orders WHERE id = NEW.order_id) THEN
    RAISE EXCEPTION 'refund currency must equal the order currency';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS check_refund_ceiling ON refunds;
CREATE TRIGGER check_refund_ceiling BEFORE INSERT ON refunds
  FOR EACH ROW EXECUTE FUNCTION check_refund_ceiling();

-- ---- state-machine triggers (one per entity table) ----
DROP TRIGGER IF EXISTS enforce_order_transition ON merchant_orders;
CREATE TRIGGER enforce_order_transition BEFORE INSERT OR UPDATE ON merchant_orders
  FOR EACH ROW EXECUTE FUNCTION enforce_state_transition();
DROP TRIGGER IF EXISTS enforce_payment_intent_transition ON payment_intents;
CREATE TRIGGER enforce_payment_intent_transition BEFORE INSERT OR UPDATE ON payment_intents
  FOR EACH ROW EXECUTE FUNCTION enforce_state_transition();
DROP TRIGGER IF EXISTS enforce_supplier_purchase_transition ON supplier_purchases;
CREATE TRIGGER enforce_supplier_purchase_transition BEFORE INSERT OR UPDATE ON supplier_purchases
  FOR EACH ROW EXECUTE FUNCTION enforce_state_transition();
DROP TRIGGER IF EXISTS enforce_fulfillment_transition ON fulfillments;
CREATE TRIGGER enforce_fulfillment_transition BEFORE INSERT OR UPDATE ON fulfillments
  FOR EACH ROW EXECUTE FUNCTION enforce_state_transition();
DROP TRIGGER IF EXISTS enforce_return_request_transition ON return_requests;
CREATE TRIGGER enforce_return_request_transition BEFORE INSERT OR UPDATE ON return_requests
  FOR EACH ROW EXECUTE FUNCTION enforce_state_transition();
DROP TRIGGER IF EXISTS enforce_refund_transition ON refunds;
CREATE TRIGGER enforce_refund_transition BEFORE INSERT OR UPDATE ON refunds
  FOR EACH ROW EXECUTE FUNCTION enforce_state_transition();

-- ---- row-level security (FORCED, same app.org_id rule as P1-01..P1-03) ----
ALTER TABLE merchant_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE merchant_orders FORCE ROW LEVEL SECURITY;
ALTER TABLE merchant_order_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE merchant_order_lines FORCE ROW LEVEL SECURITY;
ALTER TABLE payment_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_intents FORCE ROW LEVEL SECURITY;
ALTER TABLE payment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_events FORCE ROW LEVEL SECURITY;
ALTER TABLE supplier_purchases ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_purchases FORCE ROW LEVEL SECURITY;
ALTER TABLE fulfillments ENABLE ROW LEVEL SECURITY;
ALTER TABLE fulfillments FORCE ROW LEVEL SECURITY;
ALTER TABLE tracking_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE tracking_events FORCE ROW LEVEL SECURITY;
ALTER TABLE return_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE return_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE refunds FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_isolation ON merchant_orders;
CREATE POLICY org_isolation ON merchant_orders FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM stores st WHERE st.id = merchant_orders.store_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM stores st WHERE st.id = merchant_orders.store_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON merchant_order_lines;
CREATE POLICY org_isolation ON merchant_order_lines FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM merchant_orders o JOIN stores st ON st.id = o.store_id
    WHERE o.id = merchant_order_lines.order_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM merchant_orders o JOIN stores st ON st.id = o.store_id
    WHERE o.id = merchant_order_lines.order_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON payment_intents;
CREATE POLICY org_isolation ON payment_intents FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM merchant_orders o JOIN stores st ON st.id = o.store_id
    WHERE o.id = payment_intents.order_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM merchant_orders o JOIN stores st ON st.id = o.store_id
    WHERE o.id = payment_intents.order_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON payment_events;
CREATE POLICY org_isolation ON payment_events FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM payment_intents pi
      JOIN merchant_orders o ON o.id = pi.order_id
      JOIN stores st ON st.id = o.store_id
    WHERE pi.id = payment_events.payment_intent_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM payment_intents pi
      JOIN merchant_orders o ON o.id = pi.order_id
      JOIN stores st ON st.id = o.store_id
    WHERE pi.id = payment_events.payment_intent_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON supplier_purchases;
CREATE POLICY org_isolation ON supplier_purchases FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM merchant_orders o JOIN stores st ON st.id = o.store_id
    WHERE o.id = supplier_purchases.order_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM merchant_orders o JOIN stores st ON st.id = o.store_id
    WHERE o.id = supplier_purchases.order_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON fulfillments;
CREATE POLICY org_isolation ON fulfillments FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM merchant_orders o JOIN stores st ON st.id = o.store_id
    WHERE o.id = fulfillments.order_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM merchant_orders o JOIN stores st ON st.id = o.store_id
    WHERE o.id = fulfillments.order_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON tracking_events;
CREATE POLICY org_isolation ON tracking_events FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM fulfillments f
      JOIN merchant_orders o ON o.id = f.order_id
      JOIN stores st ON st.id = o.store_id
    WHERE f.id = tracking_events.fulfillment_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM fulfillments f
      JOIN merchant_orders o ON o.id = f.order_id
      JOIN stores st ON st.id = o.store_id
    WHERE f.id = tracking_events.fulfillment_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON return_requests;
CREATE POLICY org_isolation ON return_requests FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM merchant_orders o JOIN stores st ON st.id = o.store_id
    WHERE o.id = return_requests.order_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM merchant_orders o JOIN stores st ON st.id = o.store_id
    WHERE o.id = return_requests.order_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON refunds;
CREATE POLICY org_isolation ON refunds FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM merchant_orders o JOIN stores st ON st.id = o.store_id
    WHERE o.id = refunds.order_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM merchant_orders o JOIN stores st ON st.id = o.store_id
    WHERE o.id = refunds.order_id
      AND st.org_id::text = current_setting('app.org_id', true)
  ));

GRANT USAGE ON SCHEMA public TO commerce_app;
GRANT SELECT ON state_transitions TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  merchant_orders, merchant_order_lines, payment_intents, payment_events,
  supplier_purchases, fulfillments, tracking_events, return_requests, refunds
  TO commerce_app;
