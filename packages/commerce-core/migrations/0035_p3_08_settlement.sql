-- 0035_p3_08_settlement.sql — P3-08: settlement import and reconciliation.
--
-- A settlement batch is the PSP's report of what it actually paid
-- out: captures less refunds less fees = payout. The import stores
-- the PSP's claim (totals + optional per-event lines) and reconciles
-- it against OUR records in the same window, in the same currency:
-- captured events, succeeded refunds, chargeback fees. The result
-- is a batch status (matched / variance / resolved) with per-field
-- deltas, and a per-line status (matched / unmatched / unverified).
--
-- Two honest limits, by design:
-- 1. The window is by OUR record time (capture / refund / chargeback
--    created time), while a PSP settles days later — a variance can
--    mean "timing" (money not yet settled) rather than "wrong". Ops
--    resolves it with a note; the resolution is audited.
-- 2. PSP processing fees have no record on our side (no fee schedule
--    is modelled), so 'fee' lines are 'unverified', never 'matched'
--    — they do not force a variance on their own, but they are shown.
--
-- New machine rows: 3 (state total 157 -> 160).

-- Settlement batches: one row per PSP report. (org, provider,
-- batch_id) is UNIQUE — a re-import of the same report updates the
-- stored totals and re-runs the reconciliation instead of duplicating.
CREATE TABLE IF NOT EXISTS settlement_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  range_start TIMESTAMPTZ NOT NULL,
  range_end TIMESTAMPTZ NOT NULL,
  currency CHAR(3) NOT NULL,
  captured_minor INTEGER NOT NULL CHECK (captured_minor >= 0),
  refunded_minor INTEGER NOT NULL CHECK (refunded_minor >= 0),
  fees_minor INTEGER NOT NULL CHECK (fees_minor >= 0),
  payout_minor INTEGER NOT NULL CHECK (payout_minor >= 0),
  settlement_count INTEGER NOT NULL CHECK (settlement_count >= 0),
  captured_delta_minor INTEGER NOT NULL DEFAULT 0,
  refunded_delta_minor INTEGER NOT NULL DEFAULT 0,
  fees_delta_minor INTEGER NOT NULL DEFAULT 0,
  payout_delta_minor INTEGER NOT NULL DEFAULT 0,
  count_delta INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'variance' CHECK (status IN ('matched', 'variance', 'resolved')),
  resolution_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, provider, batch_id)
);
CREATE INDEX IF NOT EXISTS settlement_batches_org_id_idx ON settlement_batches (org_id);
ALTER TABLE settlement_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE settlement_batches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON settlement_batches;
CREATE POLICY org_isolation ON settlement_batches FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON settlement_batches TO commerce_app;

-- Settlement lines: one row per event the PSP reports. ref is the
-- provider's reference (event id / refund id / chargeback id).
-- amount_minor is signed: captures positive, refunds negative.
CREATE TABLE IF NOT EXISTS settlement_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID NOT NULL REFERENCES settlement_batches (id) ON DELETE CASCADE,
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  ref_type TEXT NOT NULL CHECK (ref_type IN ('capture', 'refund', 'chargeback_fee', 'fee', 'adjustment')),
  ref TEXT NOT NULL,
  amount_minor INTEGER NOT NULL,
  fee_minor INTEGER NOT NULL DEFAULT 0 CHECK (fee_minor >= 0),
  tax_minor INTEGER NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  status TEXT NOT NULL DEFAULT 'unverified' CHECK (status IN ('matched', 'unmatched', 'unverified')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS settlement_lines_batch_id_idx ON settlement_lines (batch_id);
ALTER TABLE settlement_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE settlement_lines FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON settlement_lines;
CREATE POLICY org_isolation ON settlement_lines FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON settlement_lines TO commerce_app;

-- New machine rows: a batch is matched or variance at import; a
-- variance is resolved by hand with a note.
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('settlement_batches', NULL, 'matched'),
  ('settlement_batches', NULL, 'variance'),
  ('settlement_batches', 'variance', 'resolved')
ON CONFLICT DO NOTHING;
