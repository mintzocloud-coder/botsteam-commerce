-- 0051_b2b_core.sql — Commerce Models, B2B wholesale core:
-- company accounts + contacts, price lists, RFQ → quotation →
-- purchase order (with payment terms + overdue gate), sales agents
-- + activities + commissions from realised margin.
--
-- 29 new machine rows (state total 306 -> 335):
--   b2b_companies:        NULL->pending, pending->active,
--     pending->rejected, active->suspended, suspended->active (5)
--   b2b_price_lists:      NULL->draft, draft->active,
--     active->archived, draft->archived (4)
--   b2b_rfqs:             NULL->draft, draft->submitted,
--     submitted->quoted, quoted->accepted, quoted->declined,
--     submitted->declined, quoted->expired (7)
--   b2b_quotations:       NULL->draft, draft->sent, sent->accepted,
--     sent->declined, sent->expired, draft->declined (6)
--   b2b_purchase_orders:  NULL->draft, draft->submitted,
--     submitted->approved, submitted->rejected, approved->fulfilled,
--     approved->cancelled, draft->cancelled (7)
-- Contacts, price-list items, agent links, activities and
-- commissions carry no status machine.

CREATE SEQUENCE IF NOT EXISTS b2b_po_number_seq;
GRANT USAGE, SELECT ON SEQUENCE b2b_po_number_seq TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b_companies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  tax_id TEXT,
  tier TEXT,
  billing_address JSONB NOT NULL DEFAULT '{}'::jsonb,
  credit_limit_minor BIGINT NOT NULL DEFAULT 0 CHECK (credit_limit_minor >= 0),
  payment_terms TEXT NOT NULL DEFAULT 'net-30' CHECK (payment_terms IN ('advance', 'net-15', 'net-30', 'net-45', 'net-60')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'rejected', 'suspended')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, name)
);
CREATE INDEX IF NOT EXISTS b2b_companies_org_store_idx ON b2b_companies (org_id, store_id);
ALTER TABLE b2b_companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_companies FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b_companies;
CREATE POLICY org_isolation ON b2b_companies FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b_companies TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b_company_contacts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES b2b_companies (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  email TEXT NOT NULL CHECK (char_length(btrim(email)) BETWEEN 3 AND 320),
  phone TEXT,
  role TEXT,
  is_primary BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, company_id, email)
);
CREATE INDEX IF NOT EXISTS b2b_company_contacts_company_idx ON b2b_company_contacts (company_id);
ALTER TABLE b2b_company_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_company_contacts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b_company_contacts;
CREATE POLICY org_isolation ON b2b_company_contacts FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b_company_contacts TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b_price_lists (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  company_id UUID REFERENCES b2b_companies (id) ON DELETE CASCADE,
  tier TEXT,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((company_id IS NULL) <> (tier IS NULL))
);
CREATE INDEX IF NOT EXISTS b2b_price_lists_org_store_idx ON b2b_price_lists (org_id, store_id);
ALTER TABLE b2b_price_lists ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_price_lists FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b_price_lists;
CREATE POLICY org_isolation ON b2b_price_lists FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b_price_lists TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b_price_list_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  price_list_id UUID NOT NULL REFERENCES b2b_price_lists (id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  price_minor BIGINT NOT NULL CHECK (price_minor >= 0),
  moq INTEGER NOT NULL DEFAULT 1 CHECK (moq >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (price_list_id, variant_id)
);
CREATE INDEX IF NOT EXISTS b2b_price_list_items_list_idx ON b2b_price_list_items (price_list_id);
ALTER TABLE b2b_price_list_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_price_list_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b_price_list_items;
CREATE POLICY org_isolation ON b2b_price_list_items FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b_price_list_items TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b_rfqs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES b2b_companies (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'quoted', 'accepted', 'declined', 'expired')),
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS b2b_rfqs_org_store_idx ON b2b_rfqs (org_id, store_id);
ALTER TABLE b2b_rfqs ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_rfqs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b_rfqs;
CREATE POLICY org_isolation ON b2b_rfqs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b_rfqs TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b_quotations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  rfq_id UUID NOT NULL REFERENCES b2b_rfqs (id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES b2b_companies (id) ON DELETE CASCADE,
  price_list_id UUID REFERENCES b2b_price_lists (id) ON DELETE SET NULL,
  valid_until DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'accepted', 'declined', 'expired')),
  lines JSONB NOT NULL DEFAULT '[]'::jsonb,
  total_minor BIGINT NOT NULL DEFAULT 0 CHECK (total_minor >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS b2b_quotations_org_store_idx ON b2b_quotations (org_id, store_id);
ALTER TABLE b2b_quotations ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_quotations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b_quotations;
CREATE POLICY org_isolation ON b2b_quotations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b_quotations TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b_purchase_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES b2b_companies (id) ON DELETE CASCADE,
  quotation_id UUID REFERENCES b2b_quotations (id) ON DELETE SET NULL,
  po_number TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'approved', 'rejected', 'fulfilled', 'cancelled')),
  payment_terms TEXT NOT NULL DEFAULT 'net-30' CHECK (payment_terms IN ('advance', 'net-15', 'net-30', 'net-45', 'net-60')),
  due_date DATE,
  total_minor BIGINT NOT NULL DEFAULT 0 CHECK (total_minor >= 0),
  lines JSONB NOT NULL DEFAULT '[]'::jsonb,
  order_id UUID REFERENCES merchant_orders (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, po_number)
);
CREATE INDEX IF NOT EXISTS b2b_purchase_orders_org_store_idx ON b2b_purchase_orders (org_id, store_id);
ALTER TABLE b2b_purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_purchase_orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b_purchase_orders;
CREATE POLICY org_isolation ON b2b_purchase_orders FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b_purchase_orders TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b_sales_agents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  email TEXT NOT NULL CHECK (char_length(btrim(email)) BETWEEN 3 AND 320),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, email)
);
CREATE INDEX IF NOT EXISTS b2b_sales_agents_org_idx ON b2b_sales_agents (org_id);
ALTER TABLE b2b_sales_agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_sales_agents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b_sales_agents;
CREATE POLICY org_isolation ON b2b_sales_agents FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b_sales_agents TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b_agent_companies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES b2b_sales_agents (id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES b2b_companies (id) ON DELETE CASCADE,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, agent_id, company_id)
);
ALTER TABLE b2b_agent_companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_agent_companies FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b_agent_companies;
CREATE POLICY org_isolation ON b2b_agent_companies FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b_agent_companies TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b_agent_activities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES b2b_sales_agents (id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES b2b_companies (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('call', 'visit', 'email', 'note')),
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS b2b_agent_activities_agent_idx ON b2b_agent_activities (org_id, agent_id);
ALTER TABLE b2b_agent_activities ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_agent_activities FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b_agent_activities;
CREATE POLICY org_isolation ON b2b_agent_activities FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b_agent_activities TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b_commissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES b2b_sales_agents (id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES b2b_companies (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  margin_minor BIGINT NOT NULL,
  commission_minor BIGINT NOT NULL CHECK (commission_minor >= 0),
  rate_bps INTEGER NOT NULL CHECK (rate_bps BETWEEN 0 AND 10000),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, order_id, agent_id)
);
CREATE INDEX IF NOT EXISTS b2b_commissions_agent_idx ON b2b_commissions (org_id, agent_id);
ALTER TABLE b2b_commissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_commissions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b_commissions;
CREATE POLICY org_isolation ON b2b_commissions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b_commissions TO commerce_app;

-- B2B is a new department for the AI Business Manager.
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('b2b_companies', NULL, 'pending'),
  ('b2b_companies', 'pending', 'active'),
  ('b2b_companies', 'pending', 'rejected'),
  ('b2b_companies', 'active', 'suspended'),
  ('b2b_companies', 'suspended', 'active'),
  ('b2b_price_lists', NULL, 'draft'),
  ('b2b_price_lists', 'draft', 'active'),
  ('b2b_price_lists', 'active', 'archived'),
  ('b2b_price_lists', 'draft', 'archived'),
  ('b2b_rfqs', NULL, 'draft'),
  ('b2b_rfqs', 'draft', 'submitted'),
  ('b2b_rfqs', 'submitted', 'quoted'),
  ('b2b_rfqs', 'quoted', 'accepted'),
  ('b2b_rfqs', 'quoted', 'declined'),
  ('b2b_rfqs', 'submitted', 'declined'),
  ('b2b_rfqs', 'quoted', 'expired'),
  ('b2b_quotations', NULL, 'draft'),
  ('b2b_quotations', 'draft', 'sent'),
  ('b2b_quotations', 'sent', 'accepted'),
  ('b2b_quotations', 'sent', 'declined'),
  ('b2b_quotations', 'sent', 'expired'),
  ('b2b_quotations', 'draft', 'declined'),
  ('b2b_purchase_orders', NULL, 'draft'),
  ('b2b_purchase_orders', 'draft', 'submitted'),
  ('b2b_purchase_orders', 'submitted', 'approved'),
  ('b2b_purchase_orders', 'submitted', 'rejected'),
  ('b2b_purchase_orders', 'approved', 'fulfilled'),
  ('b2b_purchase_orders', 'approved', 'cancelled'),
  ('b2b_purchase_orders', 'draft', 'cancelled')
ON CONFLICT DO NOTHING;
