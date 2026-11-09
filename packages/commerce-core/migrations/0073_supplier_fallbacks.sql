-- 0073_supplier_fallbacks.sql — Wave 0073: No-API Supplier Fallback Kit
-- (Blueprint §42-69 consolidated spec; Harshal 9 Nov 2026: "jo bhi 5
-- raste bataye vah hamare panel me ready rakhna").
--
-- All five no-API paths, built ready into the panel for suppliers
-- with no public API (first case: usdrop.ai — no official REST API
-- found, Shopify-app only). Nothing here places a live order, moves
-- money, or bypasses a CAPTCHA / OTP / ToS gate — the kit is
-- import, feed, webhook, human-executed browser tasks, observation
-- and partner outreach. Automated ordering is NOT claimed for any
-- provider.
--
-- - supplier_fallbacks: one row per (org, supplier, kind). Kinds:
--   csv, feed, webhook, browser_assisted, internal_api,
--   api_request. Statuses: ready, configured, experimental,
--   not_available, blocked. HARD RULE (enforced in code, not just
--   here): an 'internal_api' fallback can NEVER move above
--   'experimental' — there is no execution path for it at all.
--   Config is JSONB; secrets live ONLY as vault:// refs — a
--   plaintext secret in config is refused by registerFallback and
--   never stored (notifications.mjs pattern).
-- - supplier_csv_imports: one row per CSV import attempt. Dry-run
--   validation (validateCsvImport) writes nothing; commit
--   (commitCsvImport) upserts supplier_products + supplier_offers
--   and records committed/failed with an error_report JSONB naming
--   every bad row — never silently skipping.
-- - supplier_order_exports: audit row per order export (format,
--   row_count, content_hash). The content itself is NOT stored —
--   it is regenerated on demand from live supplier_purchases rows.
-- - supplier_feeds / supplier_feed_runs: RSS/Atom/JSON/sitemap
--   feeds. refreshSupplierFeed diff-upserts into
--   supplier_products; a FAILED fetch records the run as failed
--   and NEVER deletes anything (stale rows are counted, not
--   removed). The fetch function is injectable; production passes
--   a real fetch with a timeout.
-- - supplier_webhook_configs / supplier_webhook_events: inbound
--   supplier webhooks. Fail-closed (webhook_not_configured with
--   no config); HMAC-SHA256 verified when the config carries a
--   vault:// secret ref. Events store payload_hash (sha256 of the
--   raw body) — never the raw payload itself, which could hold PII.
-- - supplier_browser_tasks: human-executed browser work. Machine
--   prepared -> approved -> executed_manually -> confirmed (or
--   failed at any step: captcha_blocked, otp_required,
--   tos_blocked, ...). Approval goes through the EXISTING
--   ai-manager flow (requestApproval / decideApproval) — there is
--   no second approval path; the task walks prepared -> approved
--   only once its linked approval row is approved. There is NO
--   auto-execution function anywhere: the task never executes by
--   machine, and confirmation requires a human actor ref.
-- - supplier_internal_endpoints: observation log ONLY (method,
--   url_pattern, notes). executeInternalEndpoint ALWAYS throws
--   internal_api_execution_refused — the refusal is the tested
--   behaviour. Nothing in this path touches money or live orders.
-- - partner_api_requests: partner API-access requests. Draft email
--   generated from a template with REAL supplier facts (name,
--   adapter, what is requested, contact). 'granted' REQUIRES a
--   vault:// ref — the VALUE is never stored, only the ref.
--
-- Machine rows: 35 (11 supplier_fallbacks + 3 supplier_csv_imports
-- + 7 supplier_browser_tasks + 4 supplier_feeds
-- + 3 supplier_webhook_events + 7 partner_api_requests).
-- State total 771 -> 806 (771 through 0072 + 35).
CREATE TABLE IF NOT EXISTS supplier_fallbacks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('csv', 'feed', 'webhook', 'browser_assisted', 'internal_api', 'api_request')),
  status TEXT NOT NULL DEFAULT 'configured' CHECK (status IN ('ready', 'configured', 'experimental', 'not_available', 'blocked')),
  config JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config) = 'object'),
  verified_at TIMESTAMPTZ,
  verified_by TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, supplier_id, kind)
);
CREATE INDEX IF NOT EXISTS supplier_fallbacks_org_idx ON supplier_fallbacks (org_id, supplier_id, kind);
ALTER TABLE supplier_fallbacks ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_fallbacks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON supplier_fallbacks;
CREATE POLICY org_isolation ON supplier_fallbacks FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON supplier_fallbacks TO commerce_app;

CREATE TABLE IF NOT EXISTS supplier_csv_imports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'committed', 'failed')),
  total_rows INTEGER NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
  valid_rows INTEGER NOT NULL DEFAULT 0 CHECK (valid_rows >= 0),
  error_rows INTEGER NOT NULL DEFAULT 0 CHECK (error_rows >= 0),
  error_report JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(error_report) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS supplier_csv_imports_org_idx ON supplier_csv_imports (org_id, supplier_id, status, created_at DESC);
ALTER TABLE supplier_csv_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_csv_imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON supplier_csv_imports;
CREATE POLICY org_isolation ON supplier_csv_imports FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON supplier_csv_imports TO commerce_app;

CREATE TABLE IF NOT EXISTS supplier_order_exports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  format TEXT NOT NULL DEFAULT 'csv' CHECK (format IN ('csv')),
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  content_hash TEXT NOT NULL CHECK (char_length(btrim(content_hash)) BETWEEN 1 AND 128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS supplier_order_exports_org_idx ON supplier_order_exports (org_id, supplier_id, created_at DESC);
ALTER TABLE supplier_order_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_order_exports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON supplier_order_exports;
CREATE POLICY org_isolation ON supplier_order_exports FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON supplier_order_exports TO commerce_app;

CREATE TABLE IF NOT EXISTS supplier_feeds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  feed_url TEXT NOT NULL CHECK (char_length(btrim(feed_url)) BETWEEN 1 AND 2000),
  kind TEXT NOT NULL CHECK (kind IN ('rss', 'atom', 'json', 'sitemap')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'failed')),
  last_fetched_at TIMESTAMPTZ,
  last_status TEXT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, supplier_id, feed_url)
);
CREATE INDEX IF NOT EXISTS supplier_feeds_org_idx ON supplier_feeds (org_id, supplier_id, status);
ALTER TABLE supplier_feeds ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_feeds FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON supplier_feeds;
CREATE POLICY org_isolation ON supplier_feeds FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON supplier_feeds TO commerce_app;

CREATE TABLE IF NOT EXISTS supplier_feed_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  feed_id UUID NOT NULL REFERENCES supplier_feeds (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'failed' CHECK (status IN ('succeeded', 'failed')),
  fetched INTEGER NOT NULL DEFAULT 0 CHECK (fetched >= 0),
  upserted INTEGER NOT NULL DEFAULT 0 CHECK (upserted >= 0),
  stale INTEGER NOT NULL DEFAULT 0 CHECK (stale >= 0),
  failed INTEGER NOT NULL DEFAULT 0 CHECK (failed >= 0),
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS supplier_feed_runs_org_idx ON supplier_feed_runs (org_id, feed_id, created_at DESC);
ALTER TABLE supplier_feed_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_feed_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON supplier_feed_runs;
CREATE POLICY org_isolation ON supplier_feed_runs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON supplier_feed_runs TO commerce_app;

CREATE TABLE IF NOT EXISTS supplier_webhook_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  slug TEXT NOT NULL CHECK (char_length(btrim(slug)) BETWEEN 1 AND 200),
  secret_ref TEXT CHECK (secret_ref IS NULL OR secret_ref LIKE 'vault://%'),
  signature_scheme TEXT NOT NULL DEFAULT 'hmac-sha256' CHECK (signature_scheme IN ('hmac-sha256', 'none')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);
CREATE INDEX IF NOT EXISTS supplier_webhook_configs_org_idx ON supplier_webhook_configs (org_id, supplier_id, status);
ALTER TABLE supplier_webhook_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_webhook_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON supplier_webhook_configs;
CREATE POLICY org_isolation ON supplier_webhook_configs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON supplier_webhook_configs TO commerce_app;

CREATE TABLE IF NOT EXISTS supplier_webhook_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  config_id UUID NOT NULL REFERENCES supplier_webhook_configs (id) ON DELETE CASCADE,
  event_type TEXT NOT NULL DEFAULT 'unknown' CHECK (char_length(btrim(event_type)) BETWEEN 1 AND 200),
  payload_hash TEXT NOT NULL CHECK (char_length(btrim(payload_hash)) BETWEEN 1 AND 128),
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processed', 'rejected')),
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS supplier_webhook_events_org_idx ON supplier_webhook_events (org_id, config_id, created_at DESC);
ALTER TABLE supplier_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_webhook_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON supplier_webhook_events;
CREATE POLICY org_isolation ON supplier_webhook_events FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON supplier_webhook_events TO commerce_app;

CREATE TABLE IF NOT EXISTS supplier_browser_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  purchase_id UUID REFERENCES supplier_purchases (id) ON DELETE SET NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  status TEXT NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared', 'approved', 'executed_manually', 'confirmed', 'failed')),
  approval_id UUID REFERENCES ai_approvals (id) ON DELETE SET NULL,
  actor_ref TEXT,
  reason TEXT,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS supplier_browser_tasks_org_idx ON supplier_browser_tasks (org_id, supplier_id, status, created_at DESC);
ALTER TABLE supplier_browser_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_browser_tasks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON supplier_browser_tasks;
CREATE POLICY org_isolation ON supplier_browser_tasks FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON supplier_browser_tasks TO commerce_app;

CREATE TABLE IF NOT EXISTS supplier_internal_endpoints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  method TEXT NOT NULL CHECK (method IN ('GET', 'POST', 'PUT', 'DELETE')),
  url_pattern TEXT NOT NULL CHECK (char_length(btrim(url_pattern)) BETWEEN 1 AND 2000),
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  verification_status TEXT NOT NULL DEFAULT 'unverified' CHECK (verification_status IN ('unverified', 'verified_blocked')),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS supplier_internal_endpoints_org_idx ON supplier_internal_endpoints (org_id, supplier_id, method);
ALTER TABLE supplier_internal_endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_internal_endpoints FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON supplier_internal_endpoints;
CREATE POLICY org_isolation ON supplier_internal_endpoints FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON supplier_internal_endpoints TO commerce_app;

CREATE TABLE IF NOT EXISTS partner_api_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  contact TEXT NOT NULL CHECK (char_length(btrim(contact)) BETWEEN 1 AND 320),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'waiting', 'granted', 'denied')),
  draft_email TEXT,
  sent_at TIMESTAMPTZ,
  reply_notes TEXT,
  vault_ref TEXT CHECK (vault_ref IS NULL OR vault_ref LIKE 'vault://%'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS partner_api_requests_org_idx ON partner_api_requests (org_id, supplier_id, status, created_at DESC);
ALTER TABLE partner_api_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_api_requests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON partner_api_requests;
CREATE POLICY org_isolation ON partner_api_requests FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON partner_api_requests TO commerce_app;

-- Scheduler job CHECKs: the new supplier_feed_refresh job must be
-- a legal scheduler_jobs / scheduler_runs job. Prior waves re-issue
-- the full list when they add a job; this wave appends
-- 'supplier_feed_refresh' to the 0072 list. It MUST also carry
-- 'voice_suggestion_digest' forward from 0068 (the 0072 list it
-- was copied from had already dropped it; dropping it breaks
-- ensureSchedulerJobs on the through-0073 tree — found by the
-- 0072 strip validation, fixed 9 Nov 2026).
ALTER TABLE scheduler_runs DROP CONSTRAINT IF EXISTS scheduler_runs_job_check;
ALTER TABLE scheduler_runs ADD CONSTRAINT scheduler_runs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute', 'slo_evaluate', 'ops_alerting_scan', 'dr_restore_drill', 'outbox_relay', 'retention_enforce', 'preorder_capture_sweep', 'b2b_collections_scan', 'edi_document_poll', 'substitute_expiry_sweep', 'brain_cycle', 'whatsapp_cart_recovery_sweep', 'voice_suggestion_digest', 'supplier_feed_refresh'));
ALTER TABLE scheduler_jobs DROP CONSTRAINT IF EXISTS scheduler_jobs_job_check;
ALTER TABLE scheduler_jobs ADD CONSTRAINT scheduler_jobs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute', 'slo_evaluate', 'ops_alerting_scan', 'dr_restore_drill', 'outbox_relay', 'retention_enforce', 'preorder_capture_sweep', 'b2b_collections_scan', 'edi_document_poll', 'substitute_expiry_sweep', 'brain_cycle', 'whatsapp_cart_recovery_sweep', 'voice_suggestion_digest', 'supplier_feed_refresh'));

-- State-machine edges for the six new machines (35 rows).
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('supplier_fallbacks', NULL, 'ready'),
  ('supplier_fallbacks', NULL, 'configured'),
  ('supplier_fallbacks', NULL, 'experimental'),
  ('supplier_fallbacks', NULL, 'not_available'),
  ('supplier_fallbacks', NULL, 'blocked'),
  ('supplier_fallbacks', 'configured', 'ready'),
  ('supplier_fallbacks', 'configured', 'blocked'),
  ('supplier_fallbacks', 'ready', 'blocked'),
  ('supplier_fallbacks', 'experimental', 'blocked'),
  ('supplier_fallbacks', 'not_available', 'configured'),
  ('supplier_fallbacks', 'not_available', 'blocked'),
  ('supplier_csv_imports', NULL, 'draft'),
  ('supplier_csv_imports', 'draft', 'committed'),
  ('supplier_csv_imports', 'draft', 'failed'),
  ('supplier_browser_tasks', NULL, 'prepared'),
  ('supplier_browser_tasks', 'prepared', 'approved'),
  ('supplier_browser_tasks', 'prepared', 'failed'),
  ('supplier_browser_tasks', 'approved', 'executed_manually'),
  ('supplier_browser_tasks', 'approved', 'failed'),
  ('supplier_browser_tasks', 'executed_manually', 'confirmed'),
  ('supplier_browser_tasks', 'executed_manually', 'failed'),
  ('supplier_feeds', NULL, 'active'),
  ('supplier_feeds', NULL, 'failed'),
  ('supplier_feeds', 'active', 'failed'),
  ('supplier_feeds', 'failed', 'active'),
  ('supplier_webhook_events', NULL, 'received'),
  ('supplier_webhook_events', 'received', 'processed'),
  ('supplier_webhook_events', 'received', 'rejected'),
  ('partner_api_requests', NULL, 'draft'),
  ('partner_api_requests', 'draft', 'sent'),
  ('partner_api_requests', 'sent', 'waiting'),
  ('partner_api_requests', 'waiting', 'granted'),
  ('partner_api_requests', 'waiting', 'denied'),
  ('partner_api_requests', 'sent', 'granted'),
  ('partner_api_requests', 'sent', 'denied')
ON CONFLICT DO NOTHING;
