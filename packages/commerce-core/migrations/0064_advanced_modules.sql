-- 0064_advanced_modules.sql — Wave 0064: Advanced modules (Blueprint §44/§46/§53).
--
-- PIM attributes + taxonomy + enrichment + bulk edit + channel
-- mappings; merchandising rules + featured collections; SaaS
-- subscription billing (plans -> subscriptions -> invoices) +
-- usage metering + KYC; API keys + per-key usage; merchant
-- signups + partner/creator sessions; app marketplace listings
-- on the ai_integrations registry.
--
-- - pim_taxonomy_nodes: real taxonomy beyond collections /
--   categories. Store-scoped tree (parent_id self-reference;
--   root nodes have parent_id NULL). kind 'category' binds
--   attribute sets; kind 'group' is a display grouping only.
--   UNIQUE NULLS NOT DISTINCT (store_id, parent_id, slug) so
--   two roots cannot share a slug (PG treats NULLs as distinct
--   in a plain UNIQUE index; the clause closes that hole).
-- - pim_attribute_sets: named attribute templates bound to a
--   taxonomy node (or to the whole store when node_id is NULL).
--   Machine draft -> active -> archived.
-- - pim_attributes: typed attribute definitions. value_type is
--   text | number | boolean | enum | date. enum_options is the
--   allowed value list for enum attributes (NULL otherwise).
--   required marks the attribute as required for completeness.
-- - pim_attribute_values: ONE value per (product, variant,
--   attribute). value is JSONB; the engine validates it against
--   the attribute's value_type with Zod (text = string,
--   number = finite number, boolean = boolean, enum = member
--   of enum_options, date = YYYY-MM-DD). Two partial UNIQUE
--   indexes: variant NULL (product-level) vs variant set
--   (variant-level) — a plain UNIQUE would let PG's NULL
--   semantics duplicate product-level rows.
-- - pim_enrichments: AI-drafted attribute values from existing
--   product data. draft -> approved / rejected; approved ->
--   applied (applying writes the pim_attribute_values row).
--   A draft is NEVER a silent rewrite: nothing lands on the
--   product until an owner approves and the apply step runs.
-- - pim_bulk_edits: multi-product attribute editing. rows is
--   the validated edit set (JSONB array of {product_id,
--   variant_id, attribute_id, value}); the commit is
--   transactional and writes pim_attribute_values rows.
--   Machine draft -> applied / cancelled.
-- - pim_channel_mappings: per-channel attribute/field mappings.
--   channel is storefront | acp | ucp | ads_hub | marketplace.
--   mappings is {attribute_id: channel_field} (JSONB object);
--   stored, never hardcoded.
-- - merch_rules: boost / bury / pin rules. scope is collection
--   | search | listing; target is the collection id (collection
--   scope) or NULL. action is boost | bury | pin; pin_position
--   is set only for pin rules. priority is explicit ascending
--   order; evaluation is first-match-wins per product and the
--   rule id that matched is recorded by the engine. schedule
--   is start_at / end_at (NULL = unbounded). Machine
--   draft -> active -> paused -> active, active -> archived.
-- - merch_featured_collections: a collection flagged featured
--   for a store, with an explicit display position. One row
--   per (store, collection).
-- - saas_subscriptions: merchant billing subscriptions. plan
--   is starter | growth | scale (P2_TENANT_PLANS). status
--   machine: trialing -> active -> past_due -> active,
--   trialing -> cancelled, active -> cancelled,
--   past_due -> cancelled. trial_ends_at NULL = no trial.
--   provider is 'test' only (the only live PSP); a real PSP
--   stays needs_credential and is never charged here.
--   provider_ref is a vault:// reference only, never raw
--   payment details. NO real charges happen in this wave.
-- - saas_invoices: merchant invoices (distinct from customer
--   order invoices in `invoices`). number comes from
--   saas_invoice_number_seq (own GRANT, same precedent as
--   b2b_po_number_seq). Machine draft -> issued -> paid /
--   overdue / voided; overdue -> paid / voided.
-- - saas_usage_daily: per-tenant daily counters (stores,
--   products, orders, api_calls). One row per (org, date);
--   the metering rollup upserts it. Counts are raw facts,
--   never money.
-- - saas_kyc_cases: merchant KYC. business details are plain
--   text; tax_id_ref and document_refs are vault:// references
--   ONLY — no document content and no binary upload exists in
--   this repo. Machine pending -> approved / rejected;
--   pending -> more_info -> pending.
-- - api_keys: issuance stores ONLY the sha256 hash
--   (key_hash, same rule as agentic_delegated_tokens and
--   gift_cards). The raw key is `sk_` + 32 hex chars, shown
--   ONCE at issuance and never stored. key_prefix is the
--   first 8 chars for display. scopes is a JSONB array of
--   "<resource>.<action>" strings (e.g. products.read);
--   enforced in auth alongside the Bearer kinds. Machine
--   active -> revoked.
--   RLS is ENABLED but deliberately NOT forced on this table
--   (same design as owner_sessions in 0011): the API must
--   resolve a key BEFORE it knows the org, via the
--   resolve_api_key() SECURITY DEFINER function below, which
--   only works because the table owner bypasses non-forced
--   RLS. The API connects as commerce_app, never the table
--   owner, so isolation still holds for all app traffic;
--   the function returns only the key's own row (active,
--   unexpired) and never lists keys.
-- - api_key_usage_daily: per-key daily call counters (one row
--   per key per day). The rate limiter reads today's row.
-- - merchant_signups: public self-serve signup. email is
--   UNIQUE per signup (one pending signup per email). org_id
--   is NULL until the signup provisions its org. status
--   machine: pending -> verified -> active; pending ->
--   expired; verified -> rejected. verification_token_hash
--   is the sha256 of the single-use email token (same rule as
--   API keys); the verification NOTICE is QUEUED via the
--   0060 notification sender until a real provider connects
--   — signup completes without verification but the store
--   stays limited (no launch, no paid plan) until verified.
-- - partner_sessions: vendor / creator portal sessions.
--   partner_kind is vendor | creator; vendor_id references
--   mv_vendors, creator_id references creators (exactly one
--   is set — enforced by CHECK). token_hash is the sha256 of
--   the single-use login token, shown to the owner in admin
--   for delivery; the login notice is QUEUED, never sent.
--   Machine active -> revoked / expired. NO password columns
--   exist anywhere in this wave.
-- - app_listings: app marketplace listings on the
--   ai_integrations registry (integration_name references the
--   registry name; kind 'app' is added to the ai_integrations
--   kind CHECK below). price_minor 0 = free. NO seller payout
--   flow in this wave — listings are browse/install only.
--   Machine draft -> published -> archived.
--
-- Machine rows: 47 (3 pim_attribute_sets + 4 pim_enrichments +
-- 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions +
-- 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys +
-- 5 merchant_signups + 3 partner_sessions + 3 app_listings).
-- State total 541 -> 588. One sequence (saas_invoice_number_seq).
-- ALTERs: scheduler job CHECKs widened for usage_metering_rollup
-- + saas_trial_expiry; ai_integrations kind CHECK += 'app';
-- p2_tenant_limits += max_api_keys + max_api_calls_day.

CREATE TABLE IF NOT EXISTS pim_taxonomy_nodes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  parent_id UUID REFERENCES pim_taxonomy_nodes (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('category', 'group')),
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  slug TEXT NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (store_id, parent_id, slug)
);
CREATE INDEX IF NOT EXISTS pim_taxonomy_nodes_parent_idx ON pim_taxonomy_nodes (org_id, store_id, parent_id);
ALTER TABLE pim_taxonomy_nodes ENABLE ROW LEVEL SECURITY;
ALTER TABLE pim_taxonomy_nodes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON pim_taxonomy_nodes;
CREATE POLICY org_isolation ON pim_taxonomy_nodes FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON pim_taxonomy_nodes TO commerce_app;

CREATE TABLE IF NOT EXISTS pim_attribute_sets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  taxonomy_node_id UUID REFERENCES pim_taxonomy_nodes (id) ON DELETE SET NULL,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pim_attribute_sets_org_idx ON pim_attribute_sets (org_id, store_id, status);
ALTER TABLE pim_attribute_sets ENABLE ROW LEVEL SECURITY;
ALTER TABLE pim_attribute_sets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON pim_attribute_sets;
CREATE POLICY org_isolation ON pim_attribute_sets FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON pim_attribute_sets TO commerce_app;

CREATE TABLE IF NOT EXISTS pim_attributes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  attribute_set_id UUID NOT NULL REFERENCES pim_attribute_sets (id) ON DELETE CASCADE,
  key TEXT NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{0,63}$'),
  label TEXT NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 200),
  value_type TEXT NOT NULL CHECK (value_type IN ('text', 'number', 'boolean', 'enum', 'date')),
  enum_options JSONB CHECK (enum_options IS NULL OR jsonb_typeof(enum_options) = 'array'),
  required BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, attribute_set_id, key)
);
CREATE INDEX IF NOT EXISTS pim_attributes_org_idx ON pim_attributes (org_id, store_id, attribute_set_id);
ALTER TABLE pim_attributes ENABLE ROW LEVEL SECURITY;
ALTER TABLE pim_attributes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON pim_attributes;
CREATE POLICY org_isolation ON pim_attributes FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON pim_attributes TO commerce_app;

CREATE TABLE IF NOT EXISTS pim_attribute_values (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  variant_id UUID REFERENCES product_variants (id) ON DELETE CASCADE,
  attribute_id UUID NOT NULL REFERENCES pim_attributes (id) ON DELETE CASCADE,
  value JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS pim_attribute_values_product_idx
  ON pim_attribute_values (org_id, product_id, attribute_id) WHERE variant_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS pim_attribute_values_variant_idx
  ON pim_attribute_values (org_id, product_id, variant_id, attribute_id) WHERE variant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pim_attribute_values_attr_idx ON pim_attribute_values (org_id, attribute_id);
ALTER TABLE pim_attribute_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE pim_attribute_values FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON pim_attribute_values;
CREATE POLICY org_isolation ON pim_attribute_values FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON pim_attribute_values TO commerce_app;

CREATE TABLE IF NOT EXISTS pim_enrichments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  attribute_id UUID NOT NULL REFERENCES pim_attributes (id) ON DELETE CASCADE,
  drafted_value JSONB NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('ai_draft', 'manual')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'rejected', 'applied')),
  reviewed_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pim_enrichments_org_idx ON pim_enrichments (org_id, store_id, product_id, status);
ALTER TABLE pim_enrichments ENABLE ROW LEVEL SECURITY;
ALTER TABLE pim_enrichments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON pim_enrichments;
CREATE POLICY org_isolation ON pim_enrichments FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON pim_enrichments TO commerce_app;

CREATE TABLE IF NOT EXISTS pim_bulk_edits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  rows JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(rows) = 'array'),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'applied', 'cancelled')),
  applied_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pim_bulk_edits_org_idx ON pim_bulk_edits (org_id, store_id, status, created_at DESC);
ALTER TABLE pim_bulk_edits ENABLE ROW LEVEL SECURITY;
ALTER TABLE pim_bulk_edits FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON pim_bulk_edits;
CREATE POLICY org_isolation ON pim_bulk_edits FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON pim_bulk_edits TO commerce_app;

CREATE TABLE IF NOT EXISTS pim_channel_mappings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('storefront', 'acp', 'ucp', 'ads_hub', 'marketplace')),
  mappings JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(mappings) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, channel)
);
CREATE INDEX IF NOT EXISTS pim_channel_mappings_org_idx ON pim_channel_mappings (org_id, store_id, channel);
ALTER TABLE pim_channel_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE pim_channel_mappings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON pim_channel_mappings;
CREATE POLICY org_isolation ON pim_channel_mappings FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON pim_channel_mappings TO commerce_app;

CREATE TABLE IF NOT EXISTS merch_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  collection_id UUID REFERENCES collections (id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('collection', 'search', 'listing')),
  action TEXT NOT NULL CHECK (action IN ('boost', 'bury', 'pin')),
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  pin_position INTEGER CHECK (pin_position IS NULL OR pin_position >= 0),
  priority INTEGER NOT NULL DEFAULT 100 CHECK (priority >= 0),
  start_at TIMESTAMPTZ,
  end_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (action <> 'pin' OR pin_position IS NOT NULL),
  CHECK (end_at IS NULL OR start_at IS NULL OR end_at > start_at)
);
CREATE INDEX IF NOT EXISTS merch_rules_org_idx ON merch_rules (org_id, store_id, scope, status, priority);
CREATE INDEX IF NOT EXISTS merch_rules_collection_idx ON merch_rules (org_id, collection_id, status, priority);
ALTER TABLE merch_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE merch_rules FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON merch_rules;
CREATE POLICY org_isolation ON merch_rules FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON merch_rules TO commerce_app;

CREATE TABLE IF NOT EXISTS merch_featured_collections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  collection_id UUID NOT NULL REFERENCES collections (id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, collection_id)
);
CREATE INDEX IF NOT EXISTS merch_featured_collections_org_idx ON merch_featured_collections (org_id, store_id, position);
ALTER TABLE merch_featured_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE merch_featured_collections FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON merch_featured_collections;
CREATE POLICY org_isolation ON merch_featured_collections FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON merch_featured_collections TO commerce_app;

CREATE TABLE IF NOT EXISTS saas_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES p2_tenants (id) ON DELETE CASCADE,
  plan TEXT NOT NULL CHECK (plan IN ('starter', 'growth', 'scale')),
  status TEXT NOT NULL DEFAULT 'trialing' CHECK (status IN ('trialing', 'active', 'past_due', 'cancelled')),
  price_minor BIGINT NOT NULL CHECK (price_minor >= 0),
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  trial_ends_at TIMESTAMPTZ,
  current_period_start TIMESTAMPTZ,
  current_period_end TIMESTAMPTZ,
  provider TEXT NOT NULL DEFAULT 'test' CHECK (provider = 'test'),
  provider_ref TEXT CHECK (provider_ref IS NULL OR provider_ref LIKE 'vault://%'),
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS saas_subscriptions_org_idx ON saas_subscriptions (org_id, tenant_id, status);
CREATE INDEX IF NOT EXISTS saas_subscriptions_trial_idx ON saas_subscriptions (org_id, status, trial_ends_at) WHERE status = 'trialing';
ALTER TABLE saas_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE saas_subscriptions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON saas_subscriptions;
CREATE POLICY org_isolation ON saas_subscriptions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON saas_subscriptions TO commerce_app;

CREATE SEQUENCE IF NOT EXISTS saas_invoice_number_seq;
GRANT USAGE, SELECT ON SEQUENCE saas_invoice_number_seq TO commerce_app;

CREATE TABLE IF NOT EXISTS saas_invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES p2_tenants (id) ON DELETE CASCADE,
  subscription_id UUID REFERENCES saas_subscriptions (id) ON DELETE SET NULL,
  number TEXT NOT NULL DEFAULT ('INV-' || lpad(nextval('saas_invoice_number_seq')::text, 6, '0')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'issued', 'paid', 'overdue', 'voided')),
  period_start DATE,
  period_end DATE,
  due_at TIMESTAMPTZ,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (period_end IS NULL OR period_start IS NULL OR period_end >= period_start),
  UNIQUE (org_id, number)
);
CREATE INDEX IF NOT EXISTS saas_invoices_org_idx ON saas_invoices (org_id, tenant_id, status, created_at DESC);
ALTER TABLE saas_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE saas_invoices FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON saas_invoices;
CREATE POLICY org_isolation ON saas_invoices FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON saas_invoices TO commerce_app;

CREATE TABLE IF NOT EXISTS saas_usage_daily (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES p2_tenants (id) ON DELETE CASCADE,
  usage_date DATE NOT NULL,
  stores_count INTEGER NOT NULL DEFAULT 0 CHECK (stores_count >= 0),
  products_count INTEGER NOT NULL DEFAULT 0 CHECK (products_count >= 0),
  orders_count INTEGER NOT NULL DEFAULT 0 CHECK (orders_count >= 0),
  api_calls INTEGER NOT NULL DEFAULT 0 CHECK (api_calls >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, tenant_id, usage_date)
);
CREATE INDEX IF NOT EXISTS saas_usage_daily_org_idx ON saas_usage_daily (org_id, tenant_id, usage_date DESC);
ALTER TABLE saas_usage_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE saas_usage_daily FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON saas_usage_daily;
CREATE POLICY org_isolation ON saas_usage_daily FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON saas_usage_daily TO commerce_app;

CREATE TABLE IF NOT EXISTS saas_kyc_cases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  tenant_id UUID REFERENCES p2_tenants (id) ON DELETE SET NULL,
  business_name TEXT NOT NULL CHECK (char_length(btrim(business_name)) BETWEEN 1 AND 200),
  country CHAR(2) NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  tax_id_ref TEXT CHECK (tax_id_ref IS NULL OR tax_id_ref LIKE 'vault://%'),
  document_refs JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(document_refs) = 'array'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'more_info', 'approved', 'rejected')),
  reviewed_by TEXT,
  review_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS saas_kyc_cases_org_idx ON saas_kyc_cases (org_id, status, created_at DESC);
ALTER TABLE saas_kyc_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE saas_kyc_cases FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON saas_kyc_cases;
CREATE POLICY org_isolation ON saas_kyc_cases FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON saas_kyc_cases TO commerce_app;

CREATE TABLE IF NOT EXISTS api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  key_hash TEXT NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  key_prefix TEXT NOT NULL CHECK (char_length(key_prefix) = 8),
  scopes JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(scopes) = 'array'),
  max_requests_per_minute INTEGER CHECK (max_requests_per_minute IS NULL OR max_requests_per_minute > 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  last_used_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, key_hash)
);
CREATE INDEX IF NOT EXISTS api_keys_org_idx ON api_keys (org_id, status, created_at DESC);
ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON api_keys;
CREATE POLICY org_isolation ON api_keys FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON api_keys TO commerce_app;

CREATE TABLE IF NOT EXISTS api_key_usage_daily (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  api_key_id UUID NOT NULL REFERENCES api_keys (id) ON DELETE CASCADE,
  usage_date DATE NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, api_key_id, usage_date)
);
CREATE INDEX IF NOT EXISTS api_key_usage_daily_org_idx ON api_key_usage_daily (org_id, api_key_id, usage_date DESC);
ALTER TABLE api_key_usage_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_key_usage_daily FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON api_key_usage_daily;
CREATE POLICY org_isolation ON api_key_usage_daily FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON api_key_usage_daily TO commerce_app;

CREATE TABLE IF NOT EXISTS merchant_signups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID REFERENCES organizations (id) ON DELETE SET NULL,
  email TEXT NOT NULL CHECK (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  business_name TEXT NOT NULL CHECK (char_length(btrim(business_name)) BETWEEN 1 AND 200),
  slug TEXT NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  plan TEXT NOT NULL DEFAULT 'starter' CHECK (plan IN ('starter', 'growth', 'scale')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'active', 'expired', 'rejected')),
  verification_token_hash TEXT CHECK (verification_token_hash IS NULL OR verification_token_hash ~ '^[0-9a-f]{64}$'),
  verified_at TIMESTAMPTZ,
  kyc_case_id UUID REFERENCES saas_kyc_cases (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (email)
);
CREATE INDEX IF NOT EXISTS merchant_signups_org_idx ON merchant_signups (org_id, status, created_at DESC);
-- merchant_signups has no org_id until the org is provisioned, so
-- RLS cannot use the org_isolation policy: the table is readable
-- only by the provisioning flow (superuser / service role) and the
-- public signup handler, which queries by the verification token
-- hash, never by org. No org_isolation policy is created here
-- deliberately — see the engine header in merchant-signup.mjs.
-- The table is still granted to commerce_app for the app's own
-- queries; the signup routes never expose another signup's row.
GRANT SELECT, INSERT, UPDATE, DELETE ON merchant_signups TO commerce_app;

CREATE TABLE IF NOT EXISTS partner_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  partner_kind TEXT NOT NULL CHECK (partner_kind IN ('vendor', 'creator')),
  vendor_id UUID REFERENCES mv_vendors (id) ON DELETE CASCADE,
  creator_id UUID REFERENCES creators (id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
  last_used_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((vendor_id IS NULL) <> (creator_id IS NULL)),
  UNIQUE (org_id, token_hash)
);
CREATE INDEX IF NOT EXISTS partner_sessions_org_idx ON partner_sessions (org_id, partner_kind, status, created_at DESC);
CREATE INDEX IF NOT EXISTS partner_sessions_vendor_idx ON partner_sessions (org_id, vendor_id);
CREATE INDEX IF NOT EXISTS partner_sessions_creator_idx ON partner_sessions (org_id, creator_id);
ALTER TABLE partner_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON partner_sessions;
CREATE POLICY org_isolation ON partner_sessions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON partner_sessions TO commerce_app;

CREATE TABLE IF NOT EXISTS app_listings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  integration_name TEXT NOT NULL,
  version TEXT NOT NULL CHECK (char_length(btrim(version)) BETWEEN 1 AND 50),
  description TEXT,
  price_minor BIGINT NOT NULL DEFAULT 0 CHECK (price_minor >= 0),
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, integration_name, version)
);
CREATE INDEX IF NOT EXISTS app_listings_org_idx ON app_listings (org_id, status, created_at DESC);
ALTER TABLE app_listings ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_listings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON app_listings;
CREATE POLICY org_isolation ON app_listings FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON app_listings TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('pim_attribute_sets', NULL, 'draft'),
  ('pim_attribute_sets', 'draft', 'active'),
  ('pim_attribute_sets', 'active', 'archived'),
  ('pim_enrichments', NULL, 'draft'),
  ('pim_enrichments', 'draft', 'approved'),
  ('pim_enrichments', 'draft', 'rejected'),
  ('pim_enrichments', 'approved', 'applied'),
  ('pim_bulk_edits', NULL, 'draft'),
  ('pim_bulk_edits', 'draft', 'applied'),
  ('pim_bulk_edits', 'draft', 'cancelled'),
  ('merch_rules', NULL, 'draft'),
  ('merch_rules', 'draft', 'active'),
  ('merch_rules', 'active', 'paused'),
  ('merch_rules', 'paused', 'active'),
  ('merch_rules', 'active', 'archived'),
  ('saas_subscriptions', NULL, 'trialing'),
  ('saas_subscriptions', 'trialing', 'active'),
  ('saas_subscriptions', 'trialing', 'cancelled'),
  ('saas_subscriptions', 'active', 'past_due'),
  ('saas_subscriptions', 'past_due', 'active'),
  ('saas_subscriptions', 'active', 'cancelled'),
  ('saas_subscriptions', 'past_due', 'cancelled'),
  ('saas_invoices', NULL, 'draft'),
  ('saas_invoices', 'draft', 'issued'),
  ('saas_invoices', 'issued', 'paid'),
  ('saas_invoices', 'issued', 'overdue'),
  ('saas_invoices', 'overdue', 'paid'),
  ('saas_invoices', 'issued', 'voided'),
  ('saas_invoices', 'overdue', 'voided'),
  ('saas_kyc_cases', NULL, 'pending'),
  ('saas_kyc_cases', 'pending', 'approved'),
  ('saas_kyc_cases', 'pending', 'rejected'),
  ('saas_kyc_cases', 'pending', 'more_info'),
  ('saas_kyc_cases', 'more_info', 'pending'),
  ('api_keys', NULL, 'active'),
  ('api_keys', 'active', 'revoked'),
  ('merchant_signups', NULL, 'pending'),
  ('merchant_signups', 'pending', 'verified'),
  ('merchant_signups', 'pending', 'expired'),
  ('merchant_signups', 'verified', 'active'),
  ('merchant_signups', 'verified', 'rejected'),
  ('partner_sessions', NULL, 'active'),
  ('partner_sessions', 'active', 'revoked'),
  ('partner_sessions', 'active', 'expired'),
  ('app_listings', NULL, 'draft'),
  ('app_listings', 'draft', 'published'),
  ('app_listings', 'published', 'archived')
ON CONFLICT DO NOTHING;

-- New scheduler jobs (Wave 0064): usage metering rollup + SaaS
-- trial-expiry checks. The JS registry (scheduler.mjs
-- SCHEDULER_JOBS) lists them; without the widened CHECKs
-- ensureSchedulerJobs throws and runScheduler fails for ALL jobs
-- (same failure mode as Wave 0063).
ALTER TABLE scheduler_runs DROP CONSTRAINT IF EXISTS scheduler_runs_job_check;
ALTER TABLE scheduler_runs ADD CONSTRAINT scheduler_runs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry'));
ALTER TABLE scheduler_jobs DROP CONSTRAINT IF EXISTS scheduler_jobs_job_check;
ALTER TABLE scheduler_jobs ADD CONSTRAINT scheduler_jobs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry'));

-- App marketplace kind on the integrations registry (0041 CHECK).
ALTER TABLE ai_integrations DROP CONSTRAINT IF EXISTS ai_integrations_kind_check;
ALTER TABLE ai_integrations ADD CONSTRAINT ai_integrations_kind_check
  CHECK (kind IN ('psp', 'supplier', 'marketplace', 'ai_provider', 'search_console', 'merchant_center', 'ads', 'app', 'other'));

-- SaaS entitlements on the tenant limits row (plan-tied API caps).
ALTER TABLE p2_tenant_limits ADD COLUMN IF NOT EXISTS max_api_keys INTEGER NOT NULL DEFAULT 5 CHECK (max_api_keys >= 0);
ALTER TABLE p2_tenant_limits ADD COLUMN IF NOT EXISTS max_api_calls_day INTEGER NOT NULL DEFAULT 10000 CHECK (max_api_calls_day >= 0);

-- API-key resolver (Wave 0064 integration fix): the API must resolve
-- a Bearer sk_... key BEFORE it knows the org, so the lookup cannot
-- run under RLS. SECURITY DEFINER on purpose (same pattern as
-- resolve_owner_session in 0011): it reads ONLY api_keys, returns
-- only the single matching row, and only when the key is active and
-- unexpired. It works because api_keys RLS is ENABLED but NOT
-- forced (see the table comment above): the function owner bypasses
-- non-forced RLS. The API connects as commerce_app, never the table
-- owner, so isolation still holds for all app traffic.
CREATE OR REPLACE FUNCTION resolve_api_key(p_key_hash TEXT)
RETURNS TABLE (id UUID, org_id UUID, scopes JSONB, max_requests_per_minute INTEGER, status TEXT, expires_at TIMESTAMPTZ) AS $$
  SELECT k.id, k.org_id, k.scopes, k.max_requests_per_minute, k.status, k.expires_at
  FROM api_keys k
  WHERE k.key_hash = p_key_hash AND k.status = 'active'
    AND (k.expires_at IS NULL OR k.expires_at > now());
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public;
GRANT EXECUTE ON FUNCTION resolve_api_key(TEXT) TO commerce_app;

-- SaaS billing lifecycle events on the hook log (Wave 0064
-- integration fix): 0057's p2_billing_events CHECK admitted only
-- the five original events, so saas-billing.mjs could not record
-- subscription/invoice lifecycle hooks. The billing record itself
-- (saas_subscriptions / saas_invoices) was always authoritative;
-- this widening lets the hook log carry the lifecycle too.
ALTER TABLE p2_billing_events DROP CONSTRAINT IF EXISTS p2_billing_events_event_check;
ALTER TABLE p2_billing_events ADD CONSTRAINT p2_billing_events_event_check
  CHECK (event IN ('tenant_provisioned', 'plan_changed', 'limit_hit', 'tenant_suspended', 'tenant_cancelled', 'subscription_created', 'subscription_activated', 'subscription_past_due', 'subscription_cancelled', 'trial_expired', 'invoice_created', 'invoice_issued', 'invoice_paid'));
