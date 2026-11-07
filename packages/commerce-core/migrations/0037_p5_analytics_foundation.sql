-- 0037_p5_analytics_foundation.sql — P5 analytics foundation
-- (P5-01 taxonomy, P5-02 fact ingestion, P5-04 finance projections,
--  P5-05 metric registry, P5-06 executive dashboard).
--
-- analytics_facts (P5-01/P5-02): the raw fact store. Every event the
-- system records gets a canonical type from the taxonomy
-- (packages/commerce-core/src/analytics-taxonomy.mjs), a source, and
-- a source event id. (org, source, source_event_id) is UNIQUE — a
-- re-delivery inserts nothing and is reported as a duplicate, never
-- counted twice. quality flags late arrival (occurred more than 24h
-- before receipt) and replays; a fact is never updated in place.
--
-- order_margins (P5-04): the per-order realized-margin projection,
-- computed ONLY from real records — captured intents, succeeded
-- refunds, lost/accepted chargebacks (+ fees), the primary supplier
-- offer per variant, the order's freight + tax, and the PSP fees
-- the settlement lines report for the order's capture events.
-- Unknown != zero (P5-12 rule): any input that has no record makes
-- the margin NULL and the row 'partial', with the lineage listing
-- exactly which source records each input came from. A projection
-- is recomputed, never hand-edited.
--
-- metric_definitions (P5-05): the metric registry — one row per
-- named metric, with its definition, unit, and zero-denominator
-- rule. The values are computed by the dashboard, never stored.
--
-- No machine rows: facts are append-only, projections are
-- recomputed, definitions are config. State total stays 171.

CREATE TABLE IF NOT EXISTS analytics_facts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  source TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  quality TEXT NOT NULL DEFAULT 'on_time' CHECK (quality IN ('on_time', 'late', 'duplicate', 'replay')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, source, source_event_id)
);
CREATE INDEX IF NOT EXISTS analytics_facts_org_event_idx ON analytics_facts (org_id, event_type, occurred_at);
ALTER TABLE analytics_facts ENABLE ROW LEVEL SECURITY;
ALTER TABLE analytics_facts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON analytics_facts;
CREATE POLICY org_isolation ON analytics_facts FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON analytics_facts TO commerce_app;

CREATE TABLE IF NOT EXISTS order_margins (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  currency CHAR(3) NOT NULL,
  revenue_minor INTEGER,
  refunded_minor INTEGER,
  chargeback_minor INTEGER,
  supplier_cost_minor INTEGER,
  freight_minor INTEGER,
  tax_minor INTEGER,
  psp_fees_minor INTEGER,
  realized_margin_minor INTEGER,
  margin_status TEXT NOT NULL DEFAULT 'partial' CHECK (margin_status IN ('complete', 'partial')),
  lineage JSONB NOT NULL DEFAULT '{}'::jsonb,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, order_id)
);
CREATE INDEX IF NOT EXISTS order_margins_org_id_idx ON order_margins (org_id);
ALTER TABLE order_margins ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_margins FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON order_margins;
CREATE POLICY org_isolation ON order_margins FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON order_margins TO commerce_app;

CREATE TABLE IF NOT EXISTS metric_definitions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  unit TEXT NOT NULL,
  zero_denominator TEXT NOT NULL DEFAULT 'zero' CHECK (zero_denominator IN ('zero', 'null')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);
CREATE INDEX IF NOT EXISTS metric_definitions_org_id_idx ON metric_definitions (org_id);
ALTER TABLE metric_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE metric_definitions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON metric_definitions;
CREATE POLICY org_isolation ON metric_definitions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_definitions TO commerce_app;

-- No seed rows: the canonical nine definitions live in code
-- (analytics.mjs METRIC_DEFINITIONS) so every org — including ones
-- created after this migration — sees them. This table holds only
-- an org's own additions and overrides, merged by listMetrics.
