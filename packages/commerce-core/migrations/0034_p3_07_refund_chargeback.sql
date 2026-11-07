-- 0034_p3_07_refund_chargeback.sql — P3-07: full/partial refund and chargeback model.
--
-- A refund is final money out (a PSP refund, succeeded). A chargeback
-- is bank-initiated: the money is taken when it opens, and only the
-- resolution decides whether it stays gone (lost / accepted) or comes
-- back (won). The order status changes only when money is gone for
-- good — never while a dispute is open, so an opened chargeback never
-- moves the order (there is no refunded -> paid edge to walk back).
--
-- Partial refunds before fulfilment were impossible in the machine:
-- paid / processing had no partially_refunded edge, so a part-refund
-- on a paid order could not be recorded. This migration adds them.
--
-- New machine rows: 6 (state total 151 -> 157).

-- Chargebacks: one row per bank dispute. provider_chargeback_id is
-- UNIQUE so a redelivered PSP webhook cannot open the same dispute
-- twice (the webhook inbox dedups the event; this is the second fence).
CREATE TABLE IF NOT EXISTS chargebacks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  payment_intent_id UUID NOT NULL REFERENCES payment_intents (id) ON DELETE CASCADE,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  fee_minor INTEGER NOT NULL DEFAULT 0 CHECK (fee_minor >= 0),
  currency CHAR(3) NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'opened' CHECK (status IN ('opened', 'won', 'lost', 'accepted')),
  provider_chargeback_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS chargebacks_provider_id_unique ON chargebacks (provider_chargeback_id);
CREATE INDEX IF NOT EXISTS chargebacks_order_id_idx ON chargebacks (order_id);
CREATE INDEX IF NOT EXISTS chargebacks_payment_intent_id_idx ON chargebacks (payment_intent_id);
ALTER TABLE chargebacks ENABLE ROW LEVEL SECURITY;
ALTER TABLE chargebacks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON chargebacks;
CREATE POLICY org_isolation ON chargebacks FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON chargebacks TO commerce_app;

-- The payment_events vocabulary must also carry chargeback events:
-- the webhook records every PSP event in payment_events (append-only
-- audit of what the provider said), including chargeback.opened /
-- chargeback.won / chargeback.lost.
ALTER TABLE payment_events DROP CONSTRAINT IF EXISTS payment_events_event_type_check;
ALTER TABLE payment_events ADD CONSTRAINT payment_events_event_type_check
  CHECK (event_type IN ('intent_created', 'authorized', 'captured', 'failed', 'cancelled', 'refunded', 'chargeback.opened', 'chargeback.won', 'chargeback.lost'));

-- New machine rows: 2 order partial-refund edges + 4 chargeback edges.
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('merchant_orders', 'paid', 'partially_refunded'),
  ('merchant_orders', 'processing', 'partially_refunded'),
  ('chargebacks', NULL, 'opened'),
  ('chargebacks', 'opened', 'won'),
  ('chargebacks', 'opened', 'lost'),
  ('chargebacks', 'opened', 'accepted')
ON CONFLICT DO NOTHING;
