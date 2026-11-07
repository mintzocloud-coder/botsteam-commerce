-- 0018_p3_01_payment_states.sql — P3-01: model authorized vs captured on payment_intents.
--
-- A `payment_authorized` signal is NOT captured money: funds are held, not taken.
-- Only 'captured' (or 'succeeded', the immediate-capture path for PSPs that
-- capture at authorization) counts as paid. Nothing in P3 may treat an
-- authorized intent as paid — supplier ordering gates on captured (P3-05/P3-06).
--
-- The test-mode PSP adapter is a real provider named 'test'. It never touches
-- a live PSP, holds no real money, and its intents can never be confused with
-- razorpay/stripe intents. Its webhook secret is never stored in the DB.

-- New machine rows: authorize, then capture / void / fail.
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('payment_intents', 'processing', 'authorized'),
  ('payment_intents', 'authorized', 'captured'),
  ('payment_intents', 'authorized', 'cancelled'),
  ('payment_intents', 'authorized', 'failed')
ON CONFLICT DO NOTHING;

-- Provider CHECK: the test-mode adapter is provider 'test'.
ALTER TABLE payment_intents DROP CONSTRAINT IF EXISTS payment_intents_provider_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_provider_check
  CHECK (provider IN ('razorpay', 'stripe', 'test'));

-- Status CHECK: authorized + captured join the vocabulary.
ALTER TABLE payment_intents DROP CONSTRAINT IF EXISTS payment_intents_status_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_status_check
  CHECK (status IN ('created', 'requires_action', 'processing', 'authorized', 'captured', 'succeeded', 'failed', 'cancelled'));

-- An authorized intent holds funds, so it is ACTIVE for the one-active-per-order rule.
DROP INDEX IF EXISTS payment_intents_one_active_per_order;
CREATE UNIQUE INDEX payment_intents_one_active_per_order
  ON payment_intents (order_id) WHERE status IN ('created', 'requires_action', 'processing', 'authorized');
