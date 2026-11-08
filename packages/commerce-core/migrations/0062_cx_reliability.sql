-- 0062_cx_reliability.sql — Wave 0062: CX reliability (Blueprint §45/§47/§50/§51).
-- Returns workflow (RMA + reason taxonomy + per-line returns), supplier
-- dispute cases, delivery-promise engine, duty/HS-code columns,
-- fraud rules + review queue, dunning attempts.
--
-- - cx_return_reasons: THE reason taxonomy for the whole program
--   (BI Wave 1 returns prevention in wave 0065 and sizing-fit work
--   in wave 0063 reuse it — built once, here). Owner-manageable
--   rows; the engine seeds the 8 canonical reasons per org on
--   first use. No machine.
-- - return_request_lines: per-line (partial) returns. One row per
--   order line in a return, with its own quantity + reason key.
--   No machine (lines follow the parent request's machine).
-- - return_requests gains rma_number (global UNIQUE, from sequence
--   cx_rma_number_seq — the table has no org_id; isolation is via
--   its merchant_orders join) and reason_key (canonical reason;
--   legacy free-text reason column stays untouched).
-- - cx_supplier_disputes: dispute-case entity. Machine opened ->
--   evidence -> proposed -> resolved / closed; opened -> closed;
--   evidence -> closed; proposed -> closed; resolved -> closed.
-- - cx_dispute_evidence: evidence rows referencing existing
--   order/purchase/tracking/refund rows by id plus free-text notes.
--   No binary upload (the DAM has none either). No machine.
-- - cx_delivery_promises: one promised date range per order line,
--   computed at placement from the supplier offer's lead_time_days
--   + the per-country transit estimate. outcome is recorded when
--   the line is actually delivered (promised vs actual), never
--   guessed. No machine (outcome is a recorded fact, not a flow).
-- - cx_transit_estimates: per-org per-country transit-day ranges,
--   seeded by the engine with honest defaults labelled
--   source='seed_estimate' — estimates, never carrier guarantees.
-- - cx_duty_rates: per-org per-country duty-rate table, seeded by
--   the engine with honest defaults labelled source='seed_estimate'.
--   Duty is shown as a separate estimate at checkout, never folded
--   into tax. No VAT-ID/exemptions in this wave.
-- - products gains hs_code + country_of_origin as real columns.
--   No stored import data exists to backfill from (the import
--   sheets carried them only as columns exported as null), so both
--   start NULL and are populated by the import engine from the
--   next import on. NULL means "unknown", never "no duty".
-- - cx_fraud_rules: the five named fraud rules with per-org
--   enable/weight/config. cx_fraud_reviews: scored review queue.
--   Machine flagged -> reviewing -> cleared / confirmed_fraud;
--   flagged -> cleared. A review NEVER auto-cancels an order and
--   NEVER blocks a payment — hold-for-owner-review only.
-- - cx_dunning_attempts: scheduled dunning work on stuck payments.
--   Machine NULL -> scheduled -> attempted -> succeeded / failed /
--   needs_manual_review. Notifications go through the wave-0060
--   sender as QUEUED records (notifications.notification_id);
--   nothing actually sends until a real provider connects.
-- - Scheduler job CHECKs on scheduler_runs / scheduler_jobs are
--   widened to admit the two new jobs: dunning_retry,
--   promise_accuracy_recompute.
--
-- Machine rows: 18 (8 supplier_disputes + 5 fraud_reviews +
-- 5 dunning_attempts). State total 506 -> 524.

CREATE TABLE IF NOT EXISTS cx_return_reasons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  reason_key TEXT NOT NULL,
  label TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, reason_key)
);
CREATE INDEX IF NOT EXISTS cx_return_reasons_org_idx ON cx_return_reasons (org_id, sort_order);
ALTER TABLE cx_return_reasons ENABLE ROW LEVEL SECURITY;
ALTER TABLE cx_return_reasons FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON cx_return_reasons;
CREATE POLICY org_isolation ON cx_return_reasons FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON cx_return_reasons TO commerce_app;

CREATE TABLE IF NOT EXISTS return_request_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  return_request_id UUID NOT NULL REFERENCES return_requests (id) ON DELETE CASCADE,
  merchant_order_line_id UUID NOT NULL REFERENCES merchant_order_lines (id) ON DELETE CASCADE,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  reason_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (return_request_id, merchant_order_line_id)
);
CREATE INDEX IF NOT EXISTS return_request_lines_request_idx ON return_request_lines (return_request_id);
ALTER TABLE return_request_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE return_request_lines FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON return_request_lines;
CREATE POLICY org_isolation ON return_request_lines FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON return_request_lines TO commerce_app;

ALTER TABLE return_requests ADD COLUMN IF NOT EXISTS rma_number TEXT;
ALTER TABLE return_requests ADD COLUMN IF NOT EXISTS reason_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS return_requests_rma_number_idx ON return_requests (rma_number);
CREATE SEQUENCE IF NOT EXISTS cx_rma_number_seq;
GRANT USAGE, SELECT ON SEQUENCE cx_rma_number_seq TO commerce_app;

CREATE TABLE IF NOT EXISTS cx_supplier_disputes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  supplier_purchase_id UUID REFERENCES supplier_purchases (id) ON DELETE SET NULL,
  order_id UUID REFERENCES merchant_orders (id) ON DELETE SET NULL,
  dispute_type TEXT NOT NULL CHECK (dispute_type IN ('quality', 'late_delivery', 'wrong_item', 'damaged', 'missing', 'billing')),
  status TEXT NOT NULL DEFAULT 'opened' CHECK (status IN ('opened', 'evidence', 'proposed', 'resolved', 'closed')),
  amount_minor BIGINT CHECK (amount_minor IS NULL OR amount_minor >= 0),
  currency CHAR(3),
  summary TEXT NOT NULL,
  resolution TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cx_supplier_disputes_org_idx ON cx_supplier_disputes (org_id, store_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS cx_supplier_disputes_supplier_idx ON cx_supplier_disputes (org_id, supplier_id, created_at DESC);
ALTER TABLE cx_supplier_disputes ENABLE ROW LEVEL SECURITY;
ALTER TABLE cx_supplier_disputes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON cx_supplier_disputes;
CREATE POLICY org_isolation ON cx_supplier_disputes FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON cx_supplier_disputes TO commerce_app;

CREATE TABLE IF NOT EXISTS cx_dispute_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  dispute_id UUID NOT NULL REFERENCES cx_supplier_disputes (id) ON DELETE CASCADE,
  evidence_type TEXT NOT NULL CHECK (evidence_type IN ('order', 'purchase', 'tracking', 'note', 'refund')),
  reference_id UUID,
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cx_dispute_evidence_dispute_idx ON cx_dispute_evidence (dispute_id, created_at);
ALTER TABLE cx_dispute_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE cx_dispute_evidence FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON cx_dispute_evidence;
CREATE POLICY org_isolation ON cx_dispute_evidence FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON cx_dispute_evidence TO commerce_app;

CREATE TABLE IF NOT EXISTS cx_delivery_promises (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  merchant_order_line_id UUID REFERENCES merchant_order_lines (id) ON DELETE CASCADE,
  supplier_id UUID REFERENCES suppliers (id) ON DELETE SET NULL,
  promised_from DATE NOT NULL,
  promised_to DATE NOT NULL,
  basis TEXT NOT NULL DEFAULT '',
  actual_delivered_at TIMESTAMPTZ,
  outcome TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'on_time', 'late', 'unknown')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (promised_to >= promised_from)
);
CREATE INDEX IF NOT EXISTS cx_delivery_promises_order_idx ON cx_delivery_promises (org_id, order_id);
CREATE INDEX IF NOT EXISTS cx_delivery_promises_supplier_idx ON cx_delivery_promises (org_id, supplier_id, outcome, created_at DESC);
ALTER TABLE cx_delivery_promises ENABLE ROW LEVEL SECURITY;
ALTER TABLE cx_delivery_promises FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON cx_delivery_promises;
CREATE POLICY org_isolation ON cx_delivery_promises FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON cx_delivery_promises TO commerce_app;

CREATE TABLE IF NOT EXISTS cx_transit_estimates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  country_code CHAR(2) NOT NULL CHECK (country_code ~ '^[A-Z]{2}$'),
  transit_days_min INTEGER NOT NULL CHECK (transit_days_min >= 0),
  transit_days_max INTEGER NOT NULL CHECK (transit_days_max >= transit_days_min),
  source TEXT NOT NULL DEFAULT 'seed_estimate',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, country_code)
);
CREATE INDEX IF NOT EXISTS cx_transit_estimates_org_idx ON cx_transit_estimates (org_id, country_code);
ALTER TABLE cx_transit_estimates ENABLE ROW LEVEL SECURITY;
ALTER TABLE cx_transit_estimates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON cx_transit_estimates;
CREATE POLICY org_isolation ON cx_transit_estimates FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON cx_transit_estimates TO commerce_app;

CREATE TABLE IF NOT EXISTS cx_duty_rates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  country_code CHAR(2) NOT NULL CHECK (country_code ~ '^[A-Z]{2}$'),
  duty_rate_bps INTEGER NOT NULL CHECK (duty_rate_bps BETWEEN 0 AND 10000),
  de_minimis_minor BIGINT CHECK (de_minimis_minor IS NULL OR de_minimis_minor >= 0),
  source TEXT NOT NULL DEFAULT 'seed_estimate',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, country_code)
);
CREATE INDEX IF NOT EXISTS cx_duty_rates_org_idx ON cx_duty_rates (org_id, country_code);
ALTER TABLE cx_duty_rates ENABLE ROW LEVEL SECURITY;
ALTER TABLE cx_duty_rates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON cx_duty_rates;
CREATE POLICY org_isolation ON cx_duty_rates FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON cx_duty_rates TO commerce_app;

ALTER TABLE products ADD COLUMN IF NOT EXISTS hs_code TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS country_of_origin CHAR(2);

CREATE TABLE IF NOT EXISTS cx_fraud_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  rule_key TEXT NOT NULL CHECK (rule_key IN ('velocity_orders', 'billing_shipping_mismatch', 'high_value_first_order', 'repeated_failed_payments', 'disposable_email')),
  enabled BOOLEAN NOT NULL DEFAULT true,
  weight INTEGER NOT NULL DEFAULT 20 CHECK (weight BETWEEN 0 AND 100),
  config JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, rule_key)
);
CREATE INDEX IF NOT EXISTS cx_fraud_rules_org_idx ON cx_fraud_rules (org_id, rule_key);
ALTER TABLE cx_fraud_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE cx_fraud_rules FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON cx_fraud_rules;
CREATE POLICY org_isolation ON cx_fraud_rules FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON cx_fraud_rules TO commerce_app;

CREATE TABLE IF NOT EXISTS cx_fraud_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
  triggered_rules JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(triggered_rules) = 'array'),
  status TEXT NOT NULL DEFAULT 'flagged' CHECK (status IN ('flagged', 'reviewing', 'cleared', 'confirmed_fraud')),
  reviewed_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cx_fraud_reviews_org_idx ON cx_fraud_reviews (org_id, store_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS cx_fraud_reviews_order_idx ON cx_fraud_reviews (org_id, order_id);
ALTER TABLE cx_fraud_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE cx_fraud_reviews FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON cx_fraud_reviews;
CREATE POLICY org_isolation ON cx_fraud_reviews FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON cx_fraud_reviews TO commerce_app;

CREATE TABLE IF NOT EXISTS cx_dunning_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  payment_intent_id UUID REFERENCES payment_intents (id) ON DELETE SET NULL,
  order_id UUID REFERENCES merchant_orders (id) ON DELETE SET NULL,
  attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
  action TEXT NOT NULL CHECK (action IN ('retry_capture', 'notify_customer', 'cancel_stale')),
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'attempted', 'succeeded', 'failed', 'needs_manual_review')),
  notification_id UUID REFERENCES notifications (id) ON DELETE SET NULL,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, order_id, attempt_no)
);
CREATE INDEX IF NOT EXISTS cx_dunning_attempts_org_idx ON cx_dunning_attempts (org_id, status, created_at DESC);
ALTER TABLE cx_dunning_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cx_dunning_attempts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON cx_dunning_attempts;
CREATE POLICY org_isolation ON cx_dunning_attempts FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON cx_dunning_attempts TO commerce_app;

ALTER TABLE scheduler_runs DROP CONSTRAINT IF EXISTS scheduler_runs_job_check;
ALTER TABLE scheduler_runs ADD CONSTRAINT scheduler_runs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute'));
ALTER TABLE scheduler_jobs DROP CONSTRAINT IF EXISTS scheduler_jobs_job_check;
ALTER TABLE scheduler_jobs ADD CONSTRAINT scheduler_jobs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute'));

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('cx_supplier_disputes', NULL, 'opened'),
  ('cx_supplier_disputes', 'opened', 'evidence'),
  ('cx_supplier_disputes', 'opened', 'closed'),
  ('cx_supplier_disputes', 'evidence', 'proposed'),
  ('cx_supplier_disputes', 'evidence', 'closed'),
  ('cx_supplier_disputes', 'proposed', 'resolved'),
  ('cx_supplier_disputes', 'proposed', 'closed'),
  ('cx_supplier_disputes', 'resolved', 'closed'),
  ('cx_fraud_reviews', NULL, 'flagged'),
  ('cx_fraud_reviews', 'flagged', 'reviewing'),
  ('cx_fraud_reviews', 'flagged', 'cleared'),
  ('cx_fraud_reviews', 'reviewing', 'cleared'),
  ('cx_fraud_reviews', 'reviewing', 'confirmed_fraud'),
  ('cx_dunning_attempts', NULL, 'scheduled'),
  ('cx_dunning_attempts', 'scheduled', 'attempted'),
  ('cx_dunning_attempts', 'attempted', 'succeeded'),
  ('cx_dunning_attempts', 'attempted', 'failed'),
  ('cx_dunning_attempts', 'attempted', 'needs_manual_review')
ON CONFLICT DO NOTHING;
