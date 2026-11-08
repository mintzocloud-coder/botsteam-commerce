-- 0059_ads_hub.sql — Global Advertising Integration Hub.
--
-- One hub where a merchant connects advertising providers, generates
-- product feeds from the shared catalog, configures tracking, creates
-- campaigns only where authorized, imports performance, attributes
-- conversions to real orders, gets budget recommendations, and is
-- monitored — without ever claiming a capability the platform does
-- not have. See docs/commerce/ADS_HUB.md.
--
-- - ads_hub_provider_configs: per org/store/provider connection.
--   integration_type is full_api / reporting_only / manual /
--   registry_only (registry rows are availability records, never
--   connections). auth_ref is a vault:// ref only — a plaintext
--   credential is refused, the secret itself is never stored.
-- - ads_hub_permissions: permission-discovery rows — which scopes a
--   connected account actually granted vs required. Append-only
--   facts, UNIQUE per config + scope.
-- - ads_hub_feeds: per store/provider feed (google_shopping /
--   meta_catalog / tiktok / generic_csv). Feeds are generated
--   files, not live platform syncs.
-- - ads_hub_feed_generations: one row per generation. invalid_rows
--   names every dropped row — rows are never silently dropped.
--   rows is a capped snapshot of the generated feed.
-- - ads_hub_tracking: per store/provider tracking config (pixel /
--   tag / server_api / manual). Verification is recorded, never
--   claimed from a probe the hub cannot run.
-- - ads_hub_clicks: ad-click attribution, copied from the affiliate
--   first-touch pattern (mv_affiliate_clicks): first click wins,
--   UNIQUE per org + session hash. campaign_id is nullable —
--   external campaigns have no local campaign.
-- - ads_hub_attributions: order attribution from a recorded click.
--   Attributed revenue comes from the real order total; unknown
--   margin stays unknown. UNIQUE per org + order + model.
-- - ads_hub_optimizations: cross-provider budget recommendations.
--   A recommendation is a plan (status 'proposed'), never an
--   applied change — the owner approves, then it is applied.
-- - ads_hub_alerts: monitoring alerts, deduped while open — a
--   partial unique index on open alerts per (org, store, campaign,
--   provider, kind) so monitorCampaigns can dedupe.
-- - ads_hub_rate_limits: API call budget per provider window.
--   Calls are refused when the window is exhausted — never
--   retried past a limit.
--
-- Alters (existing tables, no new money tables):
-- - ad_campaigns.platform CHECK: ('meta','google','other') -> the
--   full hub provider list (30 providers + 'test' sandbox). 'other'
--   is KEPT: existing tests and the admin form still create generic
--   campaigns on it, and dropping it would break them.
-- - ad_metrics.source CHECK: ('manual','test') + 'import','api' so
--   hub imports are labelled by origin.
-- - ai_integrations.kind CHECK (migration 0041, closed list):
--   + 'ads' so hub provider connections register here.
--
-- Machine rows: 22 (provider_configs 6, feeds 5, tracking 3,
-- optimizations 4, alerts 4). State total 470 -> 492.

CREATE TABLE IF NOT EXISTS ads_hub_provider_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'meta', 'microsoft', 'tiktok', 'pinterest', 'snapchat', 'amazon_ads', 'walmart', 'ebay_ads', 'etsy_ads', 'mercado_ads', 'flipkart_ads', 'meesho_ads', 'shopee_ads', 'lazada_ads', 'reddit', 'linkedin', 'criteo', 'taboola', 'outbrain', 'baidu', 'tencent', 'naver', 'kakao', 'yandex', 'line_ads', 'x_ads', 'amazon_dsp', 'the_trade_desk', 'dv360', 'test')),
  integration_type TEXT NOT NULL CHECK (integration_type IN ('full_api', 'reporting_only', 'manual', 'registry_only')),
  status TEXT NOT NULL DEFAULT 'disconnected' CHECK (status IN ('disconnected', 'connected', 'error')),
  auth_ref TEXT CHECK (auth_ref IS NULL OR auth_ref LIKE 'vault://%'),
  scopes_granted JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(scopes_granted) = 'array'),
  connected_at TIMESTAMPTZ,
  last_sync_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, provider)
);
CREATE INDEX IF NOT EXISTS ads_hub_provider_configs_store_idx ON ads_hub_provider_configs (store_id, provider);
ALTER TABLE ads_hub_provider_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads_hub_provider_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ads_hub_provider_configs;
CREATE POLICY org_isolation ON ads_hub_provider_configs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ads_hub_provider_configs TO commerce_app;

CREATE TABLE IF NOT EXISTS ads_hub_permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  config_id UUID NOT NULL REFERENCES ads_hub_provider_configs (id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (char_length(btrim(scope)) BETWEEN 1 AND 200),
  granted BOOLEAN NOT NULL DEFAULT false,
  discovered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (config_id, scope)
);
CREATE INDEX IF NOT EXISTS ads_hub_permissions_config_idx ON ads_hub_permissions (config_id, scope);
ALTER TABLE ads_hub_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads_hub_permissions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ads_hub_permissions;
CREATE POLICY org_isolation ON ads_hub_permissions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ads_hub_permissions TO commerce_app;

CREATE TABLE IF NOT EXISTS ads_hub_feeds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'meta', 'microsoft', 'tiktok', 'pinterest', 'snapchat', 'amazon_ads', 'walmart', 'ebay_ads', 'etsy_ads', 'mercado_ads', 'flipkart_ads', 'meesho_ads', 'shopee_ads', 'lazada_ads', 'reddit', 'linkedin', 'criteo', 'taboola', 'outbrain', 'baidu', 'tencent', 'naver', 'kakao', 'yandex', 'line_ads', 'x_ads', 'amazon_dsp', 'the_trade_desk', 'dv360', 'test')),
  format TEXT NOT NULL CHECK (format IN ('google_shopping', 'meta_catalog', 'tiktok', 'generic_csv')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused')),
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  last_generated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ads_hub_feeds_store_idx ON ads_hub_feeds (store_id, provider);
ALTER TABLE ads_hub_feeds ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads_hub_feeds FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ads_hub_feeds;
CREATE POLICY org_isolation ON ads_hub_feeds FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ads_hub_feeds TO commerce_app;

CREATE TABLE IF NOT EXISTS ads_hub_feed_generations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  feed_id UUID NOT NULL REFERENCES ads_hub_feeds (id) ON DELETE CASCADE,
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  invalid_rows JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(invalid_rows) = 'array'),
  rows JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(rows) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ads_hub_feed_generations_feed_idx ON ads_hub_feed_generations (feed_id, created_at DESC);
ALTER TABLE ads_hub_feed_generations ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads_hub_feed_generations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ads_hub_feed_generations;
CREATE POLICY org_isolation ON ads_hub_feed_generations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ads_hub_feed_generations TO commerce_app;

CREATE TABLE IF NOT EXISTS ads_hub_tracking (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'meta', 'microsoft', 'tiktok', 'pinterest', 'snapchat', 'amazon_ads', 'walmart', 'ebay_ads', 'etsy_ads', 'mercado_ads', 'flipkart_ads', 'meesho_ads', 'shopee_ads', 'lazada_ads', 'reddit', 'linkedin', 'criteo', 'taboola', 'outbrain', 'baidu', 'tencent', 'naver', 'kakao', 'yandex', 'line_ads', 'x_ads', 'amazon_dsp', 'the_trade_desk', 'dv360', 'test')),
  tracking_type TEXT NOT NULL CHECK (tracking_type IN ('pixel', 'tag', 'server_api', 'manual')),
  config JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config) = 'object'),
  status TEXT NOT NULL DEFAULT 'inactive' CHECK (status IN ('inactive', 'active')),
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, provider)
);
CREATE INDEX IF NOT EXISTS ads_hub_tracking_store_idx ON ads_hub_tracking (store_id, provider);
ALTER TABLE ads_hub_tracking ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads_hub_tracking FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ads_hub_tracking;
CREATE POLICY org_isolation ON ads_hub_tracking FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ads_hub_tracking TO commerce_app;

CREATE TABLE IF NOT EXISTS ads_hub_clicks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  session_token_hash TEXT NOT NULL CHECK (session_token_hash ~ '^[0-9a-f]{64}$'),
  provider TEXT NOT NULL CHECK (provider IN ('google', 'meta', 'microsoft', 'tiktok', 'pinterest', 'snapchat', 'amazon_ads', 'walmart', 'ebay_ads', 'etsy_ads', 'mercado_ads', 'flipkart_ads', 'meesho_ads', 'shopee_ads', 'lazada_ads', 'reddit', 'linkedin', 'criteo', 'taboola', 'outbrain', 'baidu', 'tencent', 'naver', 'kakao', 'yandex', 'line_ads', 'x_ads', 'amazon_dsp', 'the_trade_desk', 'dv360', 'test')),
  campaign_id UUID REFERENCES ad_campaigns (id) ON DELETE SET NULL,
  clicked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, session_token_hash)
);
CREATE INDEX IF NOT EXISTS ads_hub_clicks_campaign_idx ON ads_hub_clicks (campaign_id, clicked_at);
ALTER TABLE ads_hub_clicks ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads_hub_clicks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ads_hub_clicks;
CREATE POLICY org_isolation ON ads_hub_clicks FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ads_hub_clicks TO commerce_app;

CREATE TABLE IF NOT EXISTS ads_hub_attributions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  campaign_id UUID REFERENCES ad_campaigns (id) ON DELETE SET NULL,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'meta', 'microsoft', 'tiktok', 'pinterest', 'snapchat', 'amazon_ads', 'walmart', 'ebay_ads', 'etsy_ads', 'mercado_ads', 'flipkart_ads', 'meesho_ads', 'shopee_ads', 'lazada_ads', 'reddit', 'linkedin', 'criteo', 'taboola', 'outbrain', 'baidu', 'tencent', 'naver', 'kakao', 'yandex', 'line_ads', 'x_ads', 'amazon_dsp', 'the_trade_desk', 'dv360', 'test')),
  model TEXT NOT NULL CHECK (model IN ('first_touch', 'last_touch')),
  weight_bps INTEGER NOT NULL CHECK (weight_bps BETWEEN 0 AND 10000),
  attributed_revenue_minor BIGINT NOT NULL DEFAULT 0 CHECK (attributed_revenue_minor >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, order_id, model)
);
CREATE INDEX IF NOT EXISTS ads_hub_attributions_order_idx ON ads_hub_attributions (order_id, model);
ALTER TABLE ads_hub_attributions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads_hub_attributions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ads_hub_attributions;
CREATE POLICY org_isolation ON ads_hub_attributions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ads_hub_attributions TO commerce_app;

CREATE TABLE IF NOT EXISTS ads_hub_optimizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  campaign_id UUID REFERENCES ad_campaigns (id) ON DELETE SET NULL,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'meta', 'microsoft', 'tiktok', 'pinterest', 'snapchat', 'amazon_ads', 'walmart', 'ebay_ads', 'etsy_ads', 'mercado_ads', 'flipkart_ads', 'meesho_ads', 'shopee_ads', 'lazada_ads', 'reddit', 'linkedin', 'criteo', 'taboola', 'outbrain', 'baidu', 'tencent', 'naver', 'kakao', 'yandex', 'line_ads', 'x_ads', 'amazon_dsp', 'the_trade_desk', 'dv360', 'test')),
  action TEXT NOT NULL CHECK (action IN ('shift_budget', 'raise_cap', 'pause', 'keep')),
  amount_minor BIGINT CHECK (amount_minor IS NULL OR amount_minor >= 0),
  reason TEXT NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 2000),
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'approved', 'rejected', 'applied')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ads_hub_optimizations_store_idx ON ads_hub_optimizations (store_id, status);
ALTER TABLE ads_hub_optimizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads_hub_optimizations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ads_hub_optimizations;
CREATE POLICY org_isolation ON ads_hub_optimizations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ads_hub_optimizations TO commerce_app;

CREATE TABLE IF NOT EXISTS ads_hub_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  campaign_id UUID NOT NULL REFERENCES ad_campaigns (id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'meta', 'microsoft', 'tiktok', 'pinterest', 'snapchat', 'amazon_ads', 'walmart', 'ebay_ads', 'etsy_ads', 'mercado_ads', 'flipkart_ads', 'meesho_ads', 'shopee_ads', 'lazada_ads', 'reddit', 'linkedin', 'criteo', 'taboola', 'outbrain', 'baidu', 'tencent', 'naver', 'kakao', 'yandex', 'line_ads', 'x_ads', 'amazon_dsp', 'the_trade_desk', 'dv360', 'test')),
  kind TEXT NOT NULL CHECK (char_length(btrim(kind)) BETWEEN 1 AND 100),
  severity TEXT NOT NULL CHECK (char_length(btrim(severity)) BETWEEN 1 AND 50),
  message TEXT NOT NULL CHECK (char_length(btrim(message)) BETWEEN 1 AND 2000),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ads_hub_alerts_store_idx ON ads_hub_alerts (store_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS ads_hub_alerts_open_dedup_idx
  ON ads_hub_alerts (org_id, store_id, campaign_id, provider, kind) WHERE status = 'open';
ALTER TABLE ads_hub_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads_hub_alerts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ads_hub_alerts;
CREATE POLICY org_isolation ON ads_hub_alerts FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ads_hub_alerts TO commerce_app;

CREATE TABLE IF NOT EXISTS ads_hub_rate_limits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'meta', 'microsoft', 'tiktok', 'pinterest', 'snapchat', 'amazon_ads', 'walmart', 'ebay_ads', 'etsy_ads', 'mercado_ads', 'flipkart_ads', 'meesho_ads', 'shopee_ads', 'lazada_ads', 'reddit', 'linkedin', 'criteo', 'taboola', 'outbrain', 'baidu', 'tencent', 'naver', 'kakao', 'yandex', 'line_ads', 'x_ads', 'amazon_dsp', 'the_trade_desk', 'dv360', 'test')),
  window_start TIMESTAMPTZ NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
  limit_per_window INTEGER NOT NULL CHECK (limit_per_window > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, provider, window_start)
);
CREATE INDEX IF NOT EXISTS ads_hub_rate_limits_provider_idx ON ads_hub_rate_limits (provider, window_start);
ALTER TABLE ads_hub_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads_hub_rate_limits FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ads_hub_rate_limits;
CREATE POLICY org_isolation ON ads_hub_rate_limits FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ads_hub_rate_limits TO commerce_app;

-- ad_campaigns.platform CHECK: full hub provider list. 'other' is
-- kept — existing tests and the admin form still create generic
-- campaigns on it.
ALTER TABLE ad_campaigns DROP CONSTRAINT IF EXISTS ad_campaigns_platform_check;
ALTER TABLE ad_campaigns ADD CONSTRAINT ad_campaigns_platform_check
  CHECK (platform IN ('google', 'meta', 'microsoft', 'tiktok', 'pinterest', 'snapchat', 'amazon_ads', 'walmart', 'ebay_ads', 'etsy_ads', 'mercado_ads', 'flipkart_ads', 'meesho_ads', 'shopee_ads', 'lazada_ads', 'reddit', 'linkedin', 'criteo', 'taboola', 'outbrain', 'baidu', 'tencent', 'naver', 'kakao', 'yandex', 'line_ads', 'x_ads', 'amazon_dsp', 'the_trade_desk', 'dv360', 'test', 'other'));

-- ad_metrics.source CHECK: hub imports are labelled by origin.
ALTER TABLE ad_metrics DROP CONSTRAINT IF EXISTS ad_metrics_source_check;
ALTER TABLE ad_metrics ADD CONSTRAINT ad_metrics_source_check
  CHECK (source IN ('manual', 'test', 'import', 'api'));

-- ai_integrations.kind CHECK (migration 0041, closed list): the hub
-- registers its provider connections here with kind 'ads'.
ALTER TABLE ai_integrations DROP CONSTRAINT IF EXISTS ai_integrations_kind_check;
ALTER TABLE ai_integrations ADD CONSTRAINT ai_integrations_kind_check
  CHECK (kind IN ('psp', 'supplier', 'marketplace', 'ai_provider', 'search_console', 'merchant_center', 'ads', 'other'));

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('ads_hub_provider_configs', NULL, 'disconnected'),
  ('ads_hub_provider_configs', 'disconnected', 'connected'),
  ('ads_hub_provider_configs', 'disconnected', 'error'),
  ('ads_hub_provider_configs', 'connected', 'disconnected'),
  ('ads_hub_provider_configs', 'connected', 'error'),
  ('ads_hub_provider_configs', 'error', 'disconnected'),
  ('ads_hub_feeds', NULL, 'draft'),
  ('ads_hub_feeds', 'draft', 'active'),
  ('ads_hub_feeds', 'draft', 'paused'),
  ('ads_hub_feeds', 'active', 'paused'),
  ('ads_hub_feeds', 'paused', 'active'),
  ('ads_hub_tracking', NULL, 'inactive'),
  ('ads_hub_tracking', 'inactive', 'active'),
  ('ads_hub_tracking', 'active', 'inactive'),
  ('ads_hub_optimizations', NULL, 'proposed'),
  ('ads_hub_optimizations', 'proposed', 'approved'),
  ('ads_hub_optimizations', 'proposed', 'rejected'),
  ('ads_hub_optimizations', 'approved', 'applied'),
  ('ads_hub_alerts', NULL, 'open'),
  ('ads_hub_alerts', 'open', 'acknowledged'),
  ('ads_hub_alerts', 'open', 'resolved'),
  ('ads_hub_alerts', 'acknowledged', 'resolved')
ON CONFLICT DO NOTHING;
