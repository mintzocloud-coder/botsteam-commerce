-- 0047_phase4_p0_financial_truth.sql — Enterprise P0, module 4:
-- Financial Truth Engine.
--
-- Reconciled profitability across every store, supplier, ad
-- channel, and payout: orders' true profit (from margins, fees,
-- refunds, and shipping) rolled up daily per store and per
-- supplier, in one reporting currency per run, so the AI acts on
-- reconciled numbers, not raw sales. Cross-currency rollup uses
-- the pinned fx_rates (get_fx_rate); a missing rate makes the
-- order unknown — never a guessed conversion. A margin that is
-- partial, or an order with no margin at all, contributes nothing
-- to the money totals and is counted in unknowns_count, never
-- zero. The reconciliation run compares the day's orders against
-- the settlement batches, the ledger, and the ad metrics, and
-- reports the exact delta per source; it is 'reconciled' only
-- when every delta is zero and nothing is unknown.
--
-- 5 new machine rows (state total 271 -> 276):
--   ai_reconciliation_runs: NULL->running, running->reconciled,
--     running->variance, variance->reconciled, running->failed (5)
-- ai_daily_truth and ai_supplier_truth are computed snapshots
-- (recompute upserts) — no status machine, like the analytics
-- projections.

CREATE TABLE IF NOT EXISTS ai_daily_truth (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  date DATE NOT NULL,
  currency CHAR(3) NOT NULL,
  revenue_minor BIGINT NOT NULL DEFAULT 0,
  supplier_cost_minor BIGINT NOT NULL DEFAULT 0,
  freight_minor BIGINT NOT NULL DEFAULT 0,
  tax_minor BIGINT NOT NULL DEFAULT 0,
  psp_fees_minor BIGINT NOT NULL DEFAULT 0,
  refunds_minor BIGINT NOT NULL DEFAULT 0,
  chargebacks_minor BIGINT NOT NULL DEFAULT 0,
  ad_spend_minor BIGINT NOT NULL DEFAULT 0,
  profit_minor BIGINT NOT NULL DEFAULT 0,
  orders_count INTEGER NOT NULL DEFAULT 0,
  unknowns_count INTEGER NOT NULL DEFAULT 0,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, date, currency)
);
CREATE INDEX IF NOT EXISTS ai_daily_truth_org_store_idx ON ai_daily_truth (org_id, store_id, date DESC);
ALTER TABLE ai_daily_truth ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_daily_truth FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_daily_truth;
CREATE POLICY org_isolation ON ai_daily_truth FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_daily_truth TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_supplier_truth (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  date DATE NOT NULL,
  currency CHAR(3) NOT NULL,
  revenue_minor BIGINT NOT NULL DEFAULT 0,
  supplier_cost_minor BIGINT NOT NULL DEFAULT 0,
  profit_minor BIGINT NOT NULL DEFAULT 0,
  orders_count INTEGER NOT NULL DEFAULT 0,
  unknowns_count INTEGER NOT NULL DEFAULT 0,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, supplier_id, date, currency)
);
CREATE INDEX IF NOT EXISTS ai_supplier_truth_org_store_idx ON ai_supplier_truth (org_id, store_id, supplier_id, date DESC);
ALTER TABLE ai_supplier_truth ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_supplier_truth FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_supplier_truth;
CREATE POLICY org_isolation ON ai_supplier_truth FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_supplier_truth TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_reconciliation_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  date DATE NOT NULL,
  currency CHAR(3) NOT NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'reconciled', 'variance', 'failed')),
  orders_checked INTEGER NOT NULL DEFAULT 0,
  orders_matched INTEGER NOT NULL DEFAULT 0,
  orders_variance INTEGER NOT NULL DEFAULT 0,
  variance_minor BIGINT NOT NULL DEFAULT 0,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_reconciliation_runs_org_date_idx ON ai_reconciliation_runs (org_id, date DESC);
ALTER TABLE ai_reconciliation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_reconciliation_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_reconciliation_runs;
CREATE POLICY org_isolation ON ai_reconciliation_runs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_reconciliation_runs TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('ai_reconciliation_runs', NULL, 'running'),
  ('ai_reconciliation_runs', 'running', 'reconciled'),
  ('ai_reconciliation_runs', 'running', 'variance'),
  ('ai_reconciliation_runs', 'variance', 'reconciled'),
  ('ai_reconciliation_runs', 'running', 'failed')
ON CONFLICT DO NOTHING;
