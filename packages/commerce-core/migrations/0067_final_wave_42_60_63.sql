-- 0067_final_wave_42_60_63.sql — Wave 0067 (FINAL): remaining §42/§60
-- requirements + §63 closure (Blueprint v2.0).
--
-- - b2b2c_channels: reseller channel config (commission + fulfilment
--   split). Machine NULL -> active; active -> suspended/closed;
--   suspended -> active.
-- - b2b2c_orders: end-consumer order linkage through a reseller
--   (reseller order -> merchant order -> consumer, split amounts).
--   Machine NULL -> linked; linked -> fulfilled/disputed;
--   fulfilled/disputed -> settled.
-- - preorder_reservations: preorder/backorder reservations.
--   Charge timing is authorize-now / capture-on-shipment, built on
--   the PSP authorize -> capture split (test provider). Machine
--   NULL -> reserved; reserved -> charged/cancelled/expired;
--   charged -> fulfilled/refunded.
-- - digital_deliveries: digital fulfilment (license-key issuance /
--   secure download link on a paid order, no shipping leg).
--   license_key_hash / download_token_hash are sha256 digests;
--   the raw values are shown once and never stored. Machine
--   NULL -> pending; pending -> delivered/failed;
--   delivered -> revoked.
-- - curated_boxes: bundle-as-product with fixed contents (a real
--   product row, subscribable via d2c_subscriptions.curated_box_id).
--   Machine NULL -> draft; draft -> active/archived;
--   active -> archived.
-- - live_events: in-platform live commerce (schedule -> go-live ->
--   product pins -> replay). Provider sync is BLOCKED_BY_PROVIDER
--   (Meta reporting-only, no TikTok/Instagram Shopping connector);
--   provider 'none' = in-platform only, never claimed as live.
--   Machine NULL -> scheduled; scheduled -> live/cancelled;
--   live -> ended; ended -> replay.
-- - live_event_pins: product pins on a live event. No machine.
-- - distributor_tiers: tier definitions for distributor/dealer
--   partners. No machine (config).
-- - distributor_accounts: tiered distributor/dealer partners.
--   Machine NULL -> pending; pending -> active/rejected;
--   active -> suspended/closed; suspended -> active.
-- - b2b_company_branches: parent/branch company hierarchy
--   (branch locations + purchaser/approver roles per branch).
--   No machine (structure).
-- - b2b_proforma_invoices: pro-forma issued from an accepted
--   quotation — watermarked non-payable, converts to a real
--   invoice on PO approval. Machine NULL -> issued;
--   issued -> converted/voided.
-- - b2b_contracts: terms + validity + approval. Machine
--   NULL -> draft; draft -> pending_approval;
--   pending_approval -> active/rejected;
--   active -> expired/terminated.
-- - b2b_collections: collections cases on overdue receivables,
--   with aging buckets computed from real invoice/PO due dates.
--   Machine NULL -> open; open -> contacted/written_off;
--   contacted -> promised/written_off; promised -> collected.
-- - b2b_edi_documents: EDI document exchange (850 PO / 810 invoice
--   / 856 ASN / 846 inventory). No live EDI partner exists —
--   documents are generated/validated locally and labelled as
--   such. Machine NULL -> received/generated;
--   received -> validated/rejected; validated -> processed/rejected;
--   generated -> sent; sent -> acknowledged.
-- - marketplace_connector_status: per-candidate connector status
--   registry (not_supported/planned/sandbox/connected/verified/
--   degraded/disconnected) with evidence + checked_at. Only the
--   'test' adapter is verified; every other candidate is recorded
--   honestly, never claimed verified without a live call.
--   No machine (config).
-- - substitute_proposals: §63#4 substitute proposal flow
--   (out-of-stock -> proposal with validated price/fit/ETA ->
--   customer accepts/rejects -> order proceeds or refunds).
--   Machine NULL -> proposed; proposed -> accepted/rejected/expired;
--   accepted -> fulfilled/cancelled.
-- - pim_vertical_templates: seeded PIM attribute-set templates per
--   vertical (pod / home_appliance / apparel), applied on demand
--   by the engine into pim_attribute_sets. No machine (config).
-- - s67_cwv_measurements: Core Web Vitals measurements (LCP/INP/
--   CLS) from RUM or a Playwright measurement run, with the
--   source named. No machine (facts).
--
-- Machine rows: 63 (4 b2b2c_channels + 5 b2b2c_orders +
-- 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes +
-- 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices +
-- 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents +
-- 6 substitute_proposals).
-- State total 672 -> 735.
-- ALTERs: products.product_kind ('physical'|'digital');
-- product_variants.availability_kind ('in_stock'|'preorder'|
-- 'backorder') + available_from; d2c_subscriptions.curated_box_id
-- (nullable) with variant_id relaxed to nullable + XOR check
-- (exactly one of variant_id / curated_box_id set);
-- scheduler job CHECKs widened for the four new jobs
-- (preorder_capture_sweep, b2b_collections_scan,
-- edi_document_poll, substitute_expiry_sweep).
CREATE TABLE IF NOT EXISTS b2b2c_channels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  reseller_id UUID NOT NULL REFERENCES mv_resellers (id) ON DELETE CASCADE,
  commission_bps INTEGER NOT NULL DEFAULT 0 CHECK (commission_bps BETWEEN 0 AND 10000),
  fulfilment_split TEXT NOT NULL DEFAULT 'merchant' CHECK (fulfilment_split IN ('reseller', 'merchant', 'split')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, reseller_id)
);
CREATE INDEX IF NOT EXISTS b2b2c_channels_org_idx ON b2b2c_channels (org_id, store_id, reseller_id);
ALTER TABLE b2b2c_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b2c_channels FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b2c_channels;
CREATE POLICY org_isolation ON b2b2c_channels FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b2c_channels TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b2c_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES b2b2c_channels (id) ON DELETE CASCADE,
  reseller_order_id UUID REFERENCES mv_reseller_orders (id) ON DELETE SET NULL,
  merchant_order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  consumer_customer_id UUID REFERENCES customers (id) ON DELETE SET NULL,
  split_merchant_minor INTEGER NOT NULL DEFAULT 0 CHECK (split_merchant_minor >= 0),
  split_reseller_minor INTEGER NOT NULL DEFAULT 0 CHECK (split_reseller_minor >= 0),
  status TEXT NOT NULL DEFAULT 'linked' CHECK (status IN ('linked', 'fulfilled', 'disputed', 'settled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS b2b2c_orders_org_idx ON b2b2c_orders (org_id, store_id, channel_id, status);
ALTER TABLE b2b2c_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b2c_orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b2c_orders;
CREATE POLICY org_isolation ON b2b2c_orders FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b2c_orders TO commerce_app;

CREATE TABLE IF NOT EXISTS preorder_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  customer_id UUID REFERENCES customers (id) ON DELETE SET NULL,
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 1),
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  currency CHAR(3) NOT NULL,
  charge_timing TEXT NOT NULL DEFAULT 'authorize_now' CHECK (charge_timing IN ('authorize_now', 'charge_on_ship')),
  payment_intent_id UUID REFERENCES payment_intents (id) ON DELETE SET NULL,
  available_from DATE,
  status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'charged', 'cancelled', 'fulfilled', 'refunded', 'expired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS preorder_reservations_org_idx ON preorder_reservations (org_id, store_id, variant_id, status);
ALTER TABLE preorder_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE preorder_reservations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON preorder_reservations;
CREATE POLICY org_isolation ON preorder_reservations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON preorder_reservations TO commerce_app;

CREATE TABLE IF NOT EXISTS digital_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  license_key_hash TEXT,
  download_token_hash TEXT,
  delivered_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS digital_deliveries_org_idx ON digital_deliveries (org_id, store_id, order_id, status);
ALTER TABLE digital_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE digital_deliveries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON digital_deliveries;
CREATE POLICY org_isolation ON digital_deliveries FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON digital_deliveries TO commerce_app;

CREATE TABLE IF NOT EXISTS curated_boxes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  member_variant_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  box_price_minor INTEGER NOT NULL CHECK (box_price_minor >= 0),
  subscribable BOOLEAN NOT NULL DEFAULT false,
  cadence TEXT CHECK (cadence IS NULL OR cadence IN ('weekly', 'monthly', 'quarterly')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, product_id)
);
CREATE INDEX IF NOT EXISTS curated_boxes_org_idx ON curated_boxes (org_id, store_id, status);
ALTER TABLE curated_boxes ENABLE ROW LEVEL SECURITY;
ALTER TABLE curated_boxes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON curated_boxes;
CREATE POLICY org_isolation ON curated_boxes FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON curated_boxes TO commerce_app;

CREATE TABLE IF NOT EXISTS live_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  scheduled_at TIMESTAMPTZ NOT NULL,
  started_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  provider TEXT NOT NULL DEFAULT 'none' CHECK (provider IN ('none', 'meta', 'tiktok', 'instagram', 'youtube')),
  provider_ref TEXT,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'live', 'ended', 'cancelled', 'replay')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS live_events_org_idx ON live_events (org_id, store_id, status, scheduled_at);
ALTER TABLE live_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE live_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON live_events;
CREATE POLICY org_isolation ON live_events FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON live_events TO commerce_app;

CREATE TABLE IF NOT EXISTS live_event_pins (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  event_id UUID NOT NULL REFERENCES live_events (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, event_id, product_id)
);
CREATE INDEX IF NOT EXISTS live_event_pins_org_idx ON live_event_pins (org_id, event_id, position);
ALTER TABLE live_event_pins ENABLE ROW LEVEL SECURITY;
ALTER TABLE live_event_pins FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON live_event_pins;
CREATE POLICY org_isolation ON live_event_pins FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON live_event_pins TO commerce_app;

CREATE TABLE IF NOT EXISTS distributor_tiers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  commission_bps INTEGER NOT NULL DEFAULT 0 CHECK (commission_bps BETWEEN 0 AND 10000),
  min_volume_minor INTEGER NOT NULL DEFAULT 0 CHECK (min_volume_minor >= 0),
  perks JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, name)
);
CREATE INDEX IF NOT EXISTS distributor_tiers_org_idx ON distributor_tiers (org_id, store_id);
ALTER TABLE distributor_tiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE distributor_tiers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON distributor_tiers;
CREATE POLICY org_isolation ON distributor_tiers FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON distributor_tiers TO commerce_app;

CREATE TABLE IF NOT EXISTS distributor_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  tier_id UUID REFERENCES distributor_tiers (id) ON DELETE SET NULL,
  company_name TEXT NOT NULL,
  contact_email TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('distributor', 'dealer')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'rejected', 'suspended', 'closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS distributor_accounts_org_idx ON distributor_accounts (org_id, store_id, kind, status);
ALTER TABLE distributor_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE distributor_accounts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON distributor_accounts;
CREATE POLICY org_isolation ON distributor_accounts FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON distributor_accounts TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b_company_branches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES b2b_companies (id) ON DELETE CASCADE,
  parent_company_id UUID REFERENCES b2b_companies (id) ON DELETE SET NULL,
  branch_name TEXT NOT NULL,
  location JSONB NOT NULL DEFAULT '{}'::jsonb,
  purchaser_role TEXT,
  approver_role TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS b2b_company_branches_org_idx ON b2b_company_branches (org_id, company_id, parent_company_id);
ALTER TABLE b2b_company_branches ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_company_branches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b_company_branches;
CREATE POLICY org_isolation ON b2b_company_branches FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b_company_branches TO commerce_app;

CREATE SEQUENCE IF NOT EXISTS b2b_proforma_number_seq;
GRANT USAGE, SELECT ON SEQUENCE b2b_proforma_number_seq TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b_proforma_invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  quotation_id UUID NOT NULL REFERENCES b2b_quotations (id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES b2b_companies (id) ON DELETE CASCADE,
  number TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  currency CHAR(3) NOT NULL,
  valid_until DATE,
  converted_invoice_id UUID REFERENCES invoices (id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'converted', 'voided')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, number)
);
CREATE INDEX IF NOT EXISTS b2b_proforma_invoices_org_idx ON b2b_proforma_invoices (org_id, store_id, company_id, status);
ALTER TABLE b2b_proforma_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_proforma_invoices FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b_proforma_invoices;
CREATE POLICY org_isolation ON b2b_proforma_invoices FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b_proforma_invoices TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b_contracts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES b2b_companies (id) ON DELETE CASCADE,
  price_list_id UUID REFERENCES b2b_price_lists (id) ON DELETE SET NULL,
  terms TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  valid_from DATE NOT NULL,
  valid_until DATE,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_approval', 'active', 'rejected', 'expired', 'terminated')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS b2b_contracts_org_idx ON b2b_contracts (org_id, store_id, company_id, status);
ALTER TABLE b2b_contracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_contracts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b_contracts;
CREATE POLICY org_isolation ON b2b_contracts FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b_contracts TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b_collections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES b2b_companies (id) ON DELETE CASCADE,
  po_id UUID REFERENCES b2b_purchase_orders (id) ON DELETE SET NULL,
  invoice_id UUID REFERENCES invoices (id) ON DELETE SET NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  due_date DATE NOT NULL,
  aging_bucket TEXT NOT NULL CHECK (aging_bucket IN ('current', '0-30', '31-60', '61-90', '90+')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'contacted', 'promised', 'collected', 'written_off')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS b2b_collections_org_idx ON b2b_collections (org_id, store_id, company_id, aging_bucket, status);
ALTER TABLE b2b_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_collections FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b_collections;
CREATE POLICY org_isolation ON b2b_collections FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b_collections TO commerce_app;

CREATE TABLE IF NOT EXISTS b2b_edi_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  company_id UUID REFERENCES b2b_companies (id) ON DELETE SET NULL,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('850', '810', '856', '846')),
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  partner_ref TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'validated', 'processed', 'rejected', 'generated', 'sent', 'acknowledged')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS b2b_edi_documents_org_idx ON b2b_edi_documents (org_id, store_id, doc_type, direction, status);
ALTER TABLE b2b_edi_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b_edi_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON b2b_edi_documents;
CREATE POLICY org_isolation ON b2b_edi_documents FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b_edi_documents TO commerce_app;

CREATE TABLE IF NOT EXISTS marketplace_connector_status (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  capability TEXT NOT NULL CHECK (capability IN ('listing', 'inventory', 'pricing', 'order', 'ads', 'settlement', 'returns')),
  status TEXT NOT NULL CHECK (status IN ('not_supported', 'planned', 'sandbox', 'connected', 'verified', 'degraded', 'disconnected')),
  evidence TEXT NOT NULL DEFAULT '',
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, provider, capability)
);
CREATE INDEX IF NOT EXISTS marketplace_connector_status_org_idx ON marketplace_connector_status (org_id, provider, status);
ALTER TABLE marketplace_connector_status ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketplace_connector_status FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON marketplace_connector_status;
CREATE POLICY org_isolation ON marketplace_connector_status FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON marketplace_connector_status TO commerce_app;

CREATE TABLE IF NOT EXISTS substitute_proposals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  original_variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  substitute_variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  price_minor INTEGER NOT NULL CHECK (price_minor >= 0),
  eta_days INTEGER CHECK (eta_days IS NULL OR eta_days >= 0),
  fit_note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'accepted', 'rejected', 'expired', 'fulfilled', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS substitute_proposals_org_idx ON substitute_proposals (org_id, store_id, order_id, status);
ALTER TABLE substitute_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE substitute_proposals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON substitute_proposals;
CREATE POLICY org_isolation ON substitute_proposals FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON substitute_proposals TO commerce_app;

CREATE TABLE IF NOT EXISTS pim_vertical_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  vertical TEXT NOT NULL CHECK (vertical IN ('pod', 'home_appliance', 'apparel')),
  set_definition JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, vertical)
);
CREATE INDEX IF NOT EXISTS pim_vertical_templates_org_idx ON pim_vertical_templates (org_id, vertical);
ALTER TABLE pim_vertical_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE pim_vertical_templates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON pim_vertical_templates;
CREATE POLICY org_isolation ON pim_vertical_templates FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON pim_vertical_templates TO commerce_app;

CREATE TABLE IF NOT EXISTS s67_cwv_measurements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  page_path TEXT NOT NULL,
  lcp_ms INTEGER CHECK (lcp_ms IS NULL OR lcp_ms >= 0),
  inp_ms INTEGER CHECK (inp_ms IS NULL OR inp_ms >= 0),
  cls_milli INTEGER CHECK (cls_milli IS NULL OR cls_milli >= 0),
  source TEXT NOT NULL CHECK (source IN ('rum', 'playwright', 'lighthouse')),
  measured_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS s67_cwv_measurements_org_idx ON s67_cwv_measurements (org_id, store_id, page_path, measured_at DESC);
ALTER TABLE s67_cwv_measurements ENABLE ROW LEVEL SECURITY;
ALTER TABLE s67_cwv_measurements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON s67_cwv_measurements;
CREATE POLICY org_isolation ON s67_cwv_measurements FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON s67_cwv_measurements TO commerce_app;

-- ALTERs: product kind (digital), variant availability, box subscriptions.
-- Wave 0067 amendment (coordinator decision, Builder C gap):
-- b2b_proforma_invoices gains note so the non-payable watermark
-- ("PRO-FORMA — NOT PAYABLE") persists on the row, not just on
-- the returned object / admin page.
ALTER TABLE b2b_proforma_invoices ADD COLUMN IF NOT EXISTS note TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS product_kind TEXT NOT NULL DEFAULT 'physical'
  CHECK (product_kind IN ('physical', 'digital'));
ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS availability_kind TEXT NOT NULL DEFAULT 'in_stock'
  CHECK (availability_kind IN ('in_stock', 'preorder', 'backorder'));
ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS available_from DATE;
ALTER TABLE d2c_subscriptions ADD COLUMN IF NOT EXISTS curated_box_id UUID REFERENCES curated_boxes (id) ON DELETE CASCADE;
ALTER TABLE d2c_subscriptions ALTER COLUMN variant_id DROP NOT NULL;
ALTER TABLE d2c_subscriptions DROP CONSTRAINT IF EXISTS d2c_subscriptions_subject_check;
ALTER TABLE d2c_subscriptions ADD CONSTRAINT d2c_subscriptions_subject_check
  CHECK ((variant_id IS NOT NULL) <> (curated_box_id IS NOT NULL));

-- State-machine edges for the twelve new machines (63 rows).
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('b2b2c_channels', NULL, 'active'),
  ('b2b2c_channels', 'active', 'suspended'),
  ('b2b2c_channels', 'suspended', 'active'),
  ('b2b2c_channels', 'active', 'closed'),
  ('b2b2c_orders', NULL, 'linked'),
  ('b2b2c_orders', 'linked', 'fulfilled'),
  ('b2b2c_orders', 'linked', 'disputed'),
  ('b2b2c_orders', 'fulfilled', 'settled'),
  ('b2b2c_orders', 'disputed', 'settled'),
  ('preorder_reservations', NULL, 'reserved'),
  ('preorder_reservations', 'reserved', 'charged'),
  ('preorder_reservations', 'reserved', 'cancelled'),
  ('preorder_reservations', 'charged', 'fulfilled'),
  ('preorder_reservations', 'charged', 'refunded'),
  ('preorder_reservations', 'reserved', 'expired'),
  ('digital_deliveries', NULL, 'pending'),
  ('digital_deliveries', 'pending', 'delivered'),
  ('digital_deliveries', 'pending', 'failed'),
  ('digital_deliveries', 'delivered', 'revoked'),
  ('curated_boxes', NULL, 'draft'),
  ('curated_boxes', 'draft', 'active'),
  ('curated_boxes', 'active', 'archived'),
  ('curated_boxes', 'draft', 'archived'),
  ('live_events', NULL, 'scheduled'),
  ('live_events', 'scheduled', 'live'),
  ('live_events', 'live', 'ended'),
  ('live_events', 'scheduled', 'cancelled'),
  ('live_events', 'ended', 'replay'),
  ('distributor_accounts', NULL, 'pending'),
  ('distributor_accounts', 'pending', 'active'),
  ('distributor_accounts', 'pending', 'rejected'),
  ('distributor_accounts', 'active', 'suspended'),
  ('distributor_accounts', 'suspended', 'active'),
  ('distributor_accounts', 'active', 'closed'),
  ('b2b_proforma_invoices', NULL, 'issued'),
  ('b2b_proforma_invoices', 'issued', 'converted'),
  ('b2b_proforma_invoices', 'issued', 'voided'),
  ('b2b_contracts', NULL, 'draft'),
  ('b2b_contracts', 'draft', 'pending_approval'),
  ('b2b_contracts', 'pending_approval', 'active'),
  ('b2b_contracts', 'pending_approval', 'rejected'),
  ('b2b_contracts', 'active', 'expired'),
  ('b2b_contracts', 'active', 'terminated'),
  ('b2b_collections', NULL, 'open'),
  ('b2b_collections', 'open', 'contacted'),
  ('b2b_collections', 'contacted', 'promised'),
  ('b2b_collections', 'promised', 'collected'),
  ('b2b_collections', 'open', 'written_off'),
  ('b2b_collections', 'contacted', 'written_off'),
  ('b2b_edi_documents', NULL, 'received'),
  ('b2b_edi_documents', 'received', 'validated'),
  ('b2b_edi_documents', 'validated', 'processed'),
  ('b2b_edi_documents', 'received', 'rejected'),
  ('b2b_edi_documents', 'validated', 'rejected'),
  ('b2b_edi_documents', NULL, 'generated'),
  ('b2b_edi_documents', 'generated', 'sent'),
  ('b2b_edi_documents', 'sent', 'acknowledged'),
  ('substitute_proposals', NULL, 'proposed'),
  ('substitute_proposals', 'proposed', 'accepted'),
  ('substitute_proposals', 'proposed', 'rejected'),
  ('substitute_proposals', 'proposed', 'expired'),
  ('substitute_proposals', 'accepted', 'fulfilled'),
  ('substitute_proposals', 'accepted', 'cancelled')
ON CONFLICT DO NOTHING;

-- New scheduler jobs (Wave 0067): the JS registry (scheduler.mjs
-- SCHEDULER_JOBS) lists them; without the widened CHECKs
-- ensureSchedulerJobs throws and runScheduler fails for ALL jobs
-- (same failure mode as Waves 0063/0064/0065/0066).
ALTER TABLE scheduler_runs DROP CONSTRAINT IF EXISTS scheduler_runs_job_check;
ALTER TABLE scheduler_runs ADD CONSTRAINT scheduler_runs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute', 'slo_evaluate', 'ops_alerting_scan', 'dr_restore_drill', 'outbox_relay', 'retention_enforce', 'preorder_capture_sweep', 'b2b_collections_scan', 'edi_document_poll', 'substitute_expiry_sweep'));
ALTER TABLE scheduler_jobs DROP CONSTRAINT IF EXISTS scheduler_jobs_job_check;
ALTER TABLE scheduler_jobs ADD CONSTRAINT scheduler_jobs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute', 'slo_evaluate', 'ops_alerting_scan', 'dr_restore_drill', 'outbox_relay', 'retention_enforce', 'preorder_capture_sweep', 'b2b_collections_scan', 'edi_document_poll', 'substitute_expiry_sweep'));

-- Wave 0067 amendment (coordinator decision, Builder B gap #1):
-- distributor/dealer bearer tokens. partner_sessions (0064)
-- CHECKs partner_kind IN ('vendor','creator') and exactly one
-- of vendor_id / creator_id, with no distributor_id column, so
-- no distributor token could be stored. Widen the CHECKs and
-- add distributor_id. Existing vendor/creator rows are
-- unaffected (distributor_id NULL, exactly one subject set).
-- No new machine rows: partner_sessions keeps its 3 edges,
-- state total stays 735.
ALTER TABLE partner_sessions ADD COLUMN IF NOT EXISTS distributor_id UUID REFERENCES distributor_accounts (id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS partner_sessions_distributor_idx ON partner_sessions (org_id, distributor_id);
ALTER TABLE partner_sessions DROP CONSTRAINT IF EXISTS partner_sessions_partner_kind_check;
ALTER TABLE partner_sessions ADD CONSTRAINT partner_sessions_partner_kind_check
  CHECK (partner_kind IN ('vendor', 'creator', 'distributor', 'dealer'));
ALTER TABLE partner_sessions DROP CONSTRAINT IF EXISTS partner_sessions_check;
ALTER TABLE partner_sessions ADD CONSTRAINT partner_sessions_check
  CHECK (((vendor_id IS NOT NULL)::int + (creator_id IS NOT NULL)::int + (distributor_id IS NOT NULL)::int) = 1);

-- Wave 0067 fix (coordinator, Builder D defect): claim_outbox_messages
-- (migration 0005) did NOT honour p_limit. The FOR UPDATE SKIP
-- LOCKED subquery inside UPDATE ... WHERE id IN (...) is
-- re-evaluated once per outer row, each pass skipping locked rows
-- and picking the next batch — claim(3) returned 12 rows. The
-- fix materialises the claimed ids in a CTE first (MATERIALIZED,
-- so the LIMIT + SKIP LOCKED run exactly once), then updates only
-- those ids. Redefinition, not an edit of 0005 (frozen).
CREATE OR REPLACE FUNCTION claim_outbox_messages(p_limit INTEGER) RETURNS SETOF outbox_messages AS $$
  WITH claimed AS MATERIALIZED (
    SELECT id FROM outbox_messages
    WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= now())
    ORDER BY created_at ASC
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE outbox_messages
  SET status = 'sending', attempts = attempts + 1, updated_at = now()
  WHERE id IN (SELECT id FROM claimed)
  RETURNING *;
$$ LANGUAGE sql;
