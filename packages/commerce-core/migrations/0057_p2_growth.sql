-- 0057_p2_growth.sql — Enterprise P2: Autonomous Brand Builder,
-- Supplier Quality Intelligence, AI Profit Allocation Engine,
-- Commerce Simulation Lab (named scenarios on the Twin's shared
-- infrastructure — no duplicate engine), White-Label SaaS Engine.
--
-- - p2_brand_checks: Brand Builder findings. Brand story (A+),
--   store theme tokens, locale/translation coverage and competitor
--   positioning are checked together from the real rows (brand kits,
--   theme assignments, store_locales + translations, p1_competitors).
--   An inconsistency opens as a fixable item — the engine never
--   silently rewrites a store, a theme or a locale. A re-check closes
--   a finding whose condition cleared; dismissing is explicit.
-- - p2_supplier_quality: quality per supplier over a window, from
--   real rows only — on-time rate from fulfillments against the
--   supplier offer's lead time, defect rate from return_requests,
--   refund rate from succeeded refunds, all attributed through order
--   lines to the supplier's own offers. Below threshold the supplier
--   loses its verified create_order capability (walked to 'failed')
--   for new orders until a review re-verifies it.
-- - p2_profit_opportunities / p2_profit_allocations: the available
--   budget distributed across competing growth opportunities by
--   expected value per rupee, bounded by the margin floor and the
--   daily budget. Sourced opportunities derive their numbers from
--   the source (a demand forecast's units x per-unit contribution
--   against its cash requirement; a strategy score's per-unit
--   contribution x typical quantity against its CAC). An allocation
--   is a recommendation + a plan; the owner approves before anything
--   is executed, and execution records a prediction so the learning
--   loop can grade it.
-- - p2_lab_scenarios: named, repeatable scenarios for the Simulation
--   Lab. The run itself is runSimulation from ai-twin.mjs — the
--   Twin's engine, one system, two uses. A scenario only names the
--   kind, the inputs and the last run.
-- - p2_tenants / p2_tenant_limits / p2_billing_events: White-Label
--   SaaS. Provisioning creates the merchant's org + brand + store +
--   theme + brand kit + limits and records a billing hook — the
--   engine only. Turning it on commercially is a separate decision;
--   no money moves here, and billing events are hooks, not charges.
--
-- Machine rows: 28 (brand_checks 6, supplier_quality 6,
-- profit_allocations 5, lab_scenarios 4, tenants 7). State total 420 -> 448.

CREATE TABLE IF NOT EXISTS p2_brand_checks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('brand_kit_missing', 'brand_kit_draft', 'brand_story_empty', 'theme_missing', 'locale_untranslated', 'competitor_positioning_missing')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'fixed', 'dismissed')),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, kind)
);
CREATE INDEX IF NOT EXISTS p2_brand_checks_store_idx ON p2_brand_checks (store_id, status);
ALTER TABLE p2_brand_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE p2_brand_checks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p2_brand_checks;
CREATE POLICY org_isolation ON p2_brand_checks FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p2_brand_checks TO commerce_app;

CREATE TABLE IF NOT EXISTS p2_supplier_quality (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  window_days INTEGER NOT NULL CHECK (window_days > 0),
  on_time_bps INTEGER CHECK (on_time_bps IS NULL OR (on_time_bps BETWEEN 0 AND 10000)),
  defect_bps INTEGER CHECK (defect_bps IS NULL OR (defect_bps BETWEEN 0 AND 10000)),
  refund_bps INTEGER CHECK (refund_bps IS NULL OR (refund_bps BETWEEN 0 AND 10000)),
  delivered_orders INTEGER NOT NULL DEFAULT 0 CHECK (delivered_orders >= 0),
  returns_count INTEGER NOT NULL DEFAULT 0 CHECK (returns_count >= 0),
  refunded_minor BIGINT NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
  paid_minor BIGINT NOT NULL DEFAULT 0 CHECK (paid_minor >= 0),
  status TEXT NOT NULL DEFAULT 'good' CHECK (status IN ('good', 'watch', 'suspended')),
  suspended_reason TEXT,
  reviewed_by UUID REFERENCES organization_members (id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, supplier_id)
);
CREATE INDEX IF NOT EXISTS p2_supplier_quality_supplier_idx ON p2_supplier_quality (supplier_id, status);
ALTER TABLE p2_supplier_quality ENABLE ROW LEVEL SECURITY;
ALTER TABLE p2_supplier_quality FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p2_supplier_quality;
CREATE POLICY org_isolation ON p2_supplier_quality FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p2_supplier_quality TO commerce_app;

CREATE TABLE IF NOT EXISTS p2_profit_opportunities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (source_type IN ('demand_forecast', 'strategy_evaluation', 'creative', 'manual')),
  source_id UUID,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  expected_contribution_minor INTEGER CHECK (expected_contribution_minor IS NULL OR expected_contribution_minor >= 0),
  required_spend_minor INTEGER CHECK (required_spend_minor IS NULL OR required_spend_minor > 0),
  ev_bps INTEGER CHECK (ev_bps IS NULL OR ev_bps >= 0),
  floor_status TEXT NOT NULL DEFAULT 'unknown' CHECK (floor_status IN ('ok', 'below_floor', 'unknown')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'funded', 'skipped', 'expired')),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS p2_profit_opportunities_store_idx ON p2_profit_opportunities (store_id, status);
ALTER TABLE p2_profit_opportunities ENABLE ROW LEVEL SECURITY;
ALTER TABLE p2_profit_opportunities FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p2_profit_opportunities;
CREATE POLICY org_isolation ON p2_profit_opportunities FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p2_profit_opportunities TO commerce_app;

CREATE TABLE IF NOT EXISTS p2_profit_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  opportunity_id UUID NOT NULL REFERENCES p2_profit_opportunities (id) ON DELETE CASCADE,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  expected_contribution_minor INTEGER NOT NULL CHECK (expected_contribution_minor >= 0),
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'approved', 'executed', 'rejected')),
  prediction_id UUID REFERENCES ai_predictions (id) ON DELETE SET NULL,
  approved_by UUID REFERENCES organization_members (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS p2_profit_allocations_store_idx ON p2_profit_allocations (store_id, status);
ALTER TABLE p2_profit_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE p2_profit_allocations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p2_profit_allocations;
CREATE POLICY org_isolation ON p2_profit_allocations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p2_profit_allocations TO commerce_app;

CREATE TABLE IF NOT EXISTS p2_lab_scenarios (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  kind TEXT NOT NULL CHECK (kind IN ('launch', 'price_change', 'budget_change', 'new_store', 'what_if')),
  inputs JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(inputs) = 'object'),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  last_simulation_id UUID REFERENCES ai_simulations (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS p2_lab_scenarios_store_idx ON p2_lab_scenarios (store_id, status);
ALTER TABLE p2_lab_scenarios ENABLE ROW LEVEL SECURITY;
ALTER TABLE p2_lab_scenarios FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p2_lab_scenarios;
CREATE POLICY org_isolation ON p2_lab_scenarios FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p2_lab_scenarios TO commerce_app;

CREATE TABLE IF NOT EXISTS p2_tenants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  slug TEXT NOT NULL CHECK (char_length(btrim(slug)) BETWEEN 1 AND 200),
  plan TEXT NOT NULL CHECK (plan IN ('starter', 'growth', 'scale')),
  status TEXT NOT NULL DEFAULT 'provisioning' CHECK (status IN ('provisioning', 'active', 'suspended', 'cancelled')),
  provisioned_by_org_id UUID REFERENCES organizations (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id)
);
CREATE INDEX IF NOT EXISTS p2_tenants_slug_idx ON p2_tenants (slug);
CREATE INDEX IF NOT EXISTS p2_tenants_provisioned_by_idx ON p2_tenants (provisioned_by_org_id);
ALTER TABLE p2_tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE p2_tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p2_tenants;
-- The provisioner org can READ the tenants it provisioned (its own
-- org still owns the row: WITH CHECK stays org_id-only, so inserts
-- and updates still require the tenant's own org context; the engine
-- enforces that too via getRow). The tenants page lists provisioned
-- tenants read-only — each tenant manages itself in its own admin.
CREATE POLICY org_isolation ON p2_tenants FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true) OR provisioned_by_org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p2_tenants TO commerce_app;

CREATE TABLE IF NOT EXISTS p2_tenant_limits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES p2_tenants (id) ON DELETE CASCADE,
  max_stores INTEGER NOT NULL CHECK (max_stores > 0),
  max_products INTEGER NOT NULL CHECK (max_products > 0),
  max_orders_month INTEGER NOT NULL CHECK (max_orders_month > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id)
);
ALTER TABLE p2_tenant_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE p2_tenant_limits FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p2_tenant_limits;
CREATE POLICY org_isolation ON p2_tenant_limits FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p2_tenant_limits TO commerce_app;

CREATE TABLE IF NOT EXISTS p2_billing_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  tenant_id UUID REFERENCES p2_tenants (id) ON DELETE SET NULL,
  event TEXT NOT NULL CHECK (event IN ('tenant_provisioned', 'plan_changed', 'limit_hit', 'tenant_suspended', 'tenant_cancelled')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS p2_billing_events_org_created_idx ON p2_billing_events (org_id, created_at DESC);
ALTER TABLE p2_billing_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE p2_billing_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON p2_billing_events;
CREATE POLICY org_isolation ON p2_billing_events FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON p2_billing_events TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('p2_brand_checks', NULL, 'open'),
  ('p2_brand_checks', 'open', 'acknowledged'),
  ('p2_brand_checks', 'open', 'fixed'),
  ('p2_brand_checks', 'open', 'dismissed'),
  ('p2_brand_checks', 'acknowledged', 'fixed'),
  ('p2_brand_checks', 'acknowledged', 'dismissed'),
  ('p2_supplier_quality', NULL, 'good'),
  ('p2_supplier_quality', 'good', 'watch'),
  ('p2_supplier_quality', 'good', 'suspended'),
  ('p2_supplier_quality', 'watch', 'good'),
  ('p2_supplier_quality', 'watch', 'suspended'),
  ('p2_supplier_quality', 'suspended', 'good'),
  ('p2_profit_allocations', NULL, 'proposed'),
  ('p2_profit_allocations', 'proposed', 'approved'),
  ('p2_profit_allocations', 'proposed', 'rejected'),
  ('p2_profit_allocations', 'approved', 'executed'),
  ('p2_profit_allocations', 'approved', 'rejected'),
  ('p2_lab_scenarios', NULL, 'draft'),
  ('p2_lab_scenarios', 'draft', 'active'),
  ('p2_lab_scenarios', 'draft', 'archived'),
  ('p2_lab_scenarios', 'active', 'archived'),
  ('p2_tenants', NULL, 'provisioning'),
  ('p2_tenants', 'provisioning', 'active'),
  ('p2_tenants', 'provisioning', 'cancelled'),
  ('p2_tenants', 'active', 'suspended'),
  ('p2_tenants', 'suspended', 'active'),
  ('p2_tenants', 'active', 'cancelled'),
  ('p2_tenants', 'suspended', 'cancelled')
ON CONFLICT DO NOTHING;
