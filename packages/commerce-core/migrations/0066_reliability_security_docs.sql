-- 0066_reliability_security_docs.sql — Wave 0066: Reliability + Security + Docs (Blueprint §26/§55/§56/§64).
--
-- SLOs + error budgets (built on the wave-0065 health scoreboard —
-- never a parallel score); ops alerting routing via the wave-0060
-- sender; DR restore drills (rebuild-from-migrations against a
-- temporary database, evidenced); CDN config + invalidation log
-- (no live CDN account — provider-gated); PostgreSQL full-text
-- search over products (tsvector, maintained by trigger);
-- TOTP MFA for owner sessions (AES-256-GCM ciphertext, backup
-- codes sha256-hashed, opt-in per owner); durable rate limits +
-- bot blocks; DSAR requests + consent records + retention
-- policies/runs; accessibility findings; search analytics;
-- outbox dead-letter queue (redriveable).
--
-- - reliability_slos: owner-set SLO targets per surface.
--   surface is one of storefront | api | checkout | webhooks.
--   store_id NULL = org-wide. No machine (config).
-- - reliability_slo_measurements: one measurement per (slo,
--   period). actual_bps NULL = unmeasurable in that period
--   (notes names the reason — never zero, never guessed).
--   No machine (facts).
-- - reliability_slo_breaches: one row per open breach. Machine
--   open -> acknowledged -> resolved, open -> resolved. Deduped
--   while open (the engine upserts, never duplicates).
-- - reliability_alert_routes: severity -> channel mapping,
--   owner-set. channel is email | in_app | webhook. Delivery
--   goes through queueNotification — rows stay QUEUED when no
--   provider is connected. No machine (config).
-- - reliability_drills: DR restore drills. Machine scheduled ->
--   running -> passed / failed. The drill rebuilds the schema
--   from the migration files into a temporary database, runs
--   the migration-count + state-total checks + a smoke query
--   set, then drops it. duration_ms is the measured rebuild
--   time (the RTO evidence); rpo_minutes is the configured
--   backup window (PITR 7 days retained — stated, not
--   measured). A drill that cannot obtain an owner connection
--   fails closed with failure_reason
--   'drill_owner_connection_missing' — never a silent pass.
-- - reliability_cdn_configs: provider-agnostic CDN config
--   (provider 'none' = not connected; origin + cache rules).
--   No machine (config).
-- - reliability_cdn_invalidations: invalidation requests.
--   Machine requested -> completed / failed / not_connected.
--   'not_connected' is recorded when no provider is connected
--   — never claimed as delivered.
-- - reliability_mfa_enrollments: TOTP MFA per organization
--   member. Machine pending -> active / cancelled;
--   active -> disabled; disabled -> active.
--   secret_ciphertext is AES-256-GCM ciphertext (key from the
--   MFA_TOTP_KEY env var — enroll fails closed without it);
--   the plaintext secret is NEVER stored. backup_codes_hash
--   is an array of sha256 hex digests. required = this owner
--   opted in to MFA enforcement (per-owner opt-in; forcing it
--   globally is an owner decision, not a wave decision).
-- - reliability_rate_limit_buckets: durable fixed-window
--   counters. key is e.g. 'ip:1.2.3.4:/login' or
--   'key:sk_...'. org_id NULL = a global (pre-auth) bucket;
--   the RLS policy admits NULL-org rows explicitly.
--   No machine (state).
-- - reliability_rate_limit_blocks: temporary blocks with a
--   named reason + expiry. Machine blocked -> expired / lifted.
--   Every block is logged and visible — never a silent drop.
-- - reliability_dsar_requests: data-subject requests. Machine
--   received -> in_progress -> fulfilled / rejected;
--   received -> rejected. The export JSON is generated on
--   demand for the owner download (never emailed, never
--   stored); erasure anonymizes personal fields and is
--   recorded in summary.
-- - reliability_consent_records: consent banner state machine
--   per visitor. Machine NULL -> granted / rejected /
--   granular; granted -> withdrawn; rejected -> granted;
--   granular -> granted / withdrawn. visitor_token_hash is
--   the sha256 of the consent cookie token — never the token.
-- - reliability_cmp_configs: banner copy + enabled flag per
--   (org, store). No machine (config).
-- - reliability_retention_policies: owner-set retention per
--   data class. enabled defaults FALSE — no class is ever
--   deleted without an explicit owner-set policy. Orders are
--   never deleted by retention (class 'orders_pii' only
--   anonymizes). No machine (config).
-- - reliability_retention_runs: retention executions. Machine
--   NULL -> dry_run; dry_run -> executed / cancelled. The
--   scheduler only ever creates dry-run reports; execution is
--   an owner-approved admin action on a specific run.
-- - reliability_a11y_findings: accessibility audit findings.
--   Machine open -> acknowledged -> fixed; open -> fixed /
--   wont_fix. rule names the WCAG criterion; detail carries
--   the page + evidence.
-- - reliability_search_analytics: recorded search queries
--   (term, result count, store). consent-gated: only recorded
--   when the visitor consented (consent = true). No machine.
-- - reliability_dlq_messages: dead-letter outbox rows.
--   Machine dead -> redriven / discarded; redriven -> dead
--   (a redriven row that fails again returns to dead).
--   Redrive is an owner action from the admin page.
--
-- Full-text search: products.search_vector (tsvector) is
-- maintained by trigger from name (weight A), slug (B),
-- description (C), brand name (D) and pim_attribute_values
-- (D, value::text). The same expression is used by the
-- backfill. searchProducts uses websearch_to_tsquery with
-- prefix matching + ts_rank + pagination (closes the
-- "no pagination yet — P2-04" gap).
--
-- Machine rows: 44 (4 reliability_slo_breaches +
-- 4 reliability_drills + 4 reliability_cdn_invalidations +
-- 5 reliability_mfa_enrollments + 3 reliability_rate_limit_blocks +
-- 5 reliability_dsar_requests + 7 reliability_consent_records +
-- 3 reliability_retention_runs + 5 reliability_a11y_findings +
-- 4 reliability_dlq_messages).
-- State total 628 -> 672.
-- ALTERs: products.search_vector + GIN index + trigger
-- functions; scheduler job CHECKs widened for the five new jobs
-- (slo_evaluate, ops_alerting_scan, dr_restore_drill,
-- outbox_relay, retention_enforce).
CREATE TABLE IF NOT EXISTS reliability_slos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  surface TEXT NOT NULL CHECK (surface IN ('storefront', 'api', 'checkout', 'webhooks')),
  target_bps INTEGER NOT NULL CHECK (target_bps BETWEEN 0 AND 10000),
  window_days INTEGER NOT NULL DEFAULT 30 CHECK (window_days BETWEEN 1 AND 365),
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, store_id, surface)
);
CREATE INDEX IF NOT EXISTS reliability_slos_org_idx ON reliability_slos (org_id, store_id, surface);
ALTER TABLE reliability_slos ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_slos FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_slos;
CREATE POLICY org_isolation ON reliability_slos FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_slos TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_slo_measurements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  slo_id UUID NOT NULL REFERENCES reliability_slos (id) ON DELETE CASCADE,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  actual_bps INTEGER CHECK (actual_bps IS NULL OR actual_bps BETWEEN 0 AND 10000),
  budget_remaining_bps INTEGER,
  sample_count INTEGER NOT NULL DEFAULT 0 CHECK (sample_count >= 0),
  notes JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(notes) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (period_end >= period_start),
  UNIQUE NULLS NOT DISTINCT (org_id, slo_id, period_start)
);
CREATE INDEX IF NOT EXISTS reliability_slo_measurements_org_idx ON reliability_slo_measurements (org_id, slo_id, period_start DESC);
ALTER TABLE reliability_slo_measurements ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_slo_measurements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_slo_measurements;
CREATE POLICY org_isolation ON reliability_slo_measurements FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_slo_measurements TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_slo_breaches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  slo_id UUID NOT NULL REFERENCES reliability_slos (id) ON DELETE CASCADE,
  period_start DATE NOT NULL,
  target_bps INTEGER NOT NULL CHECK (target_bps BETWEEN 0 AND 10000),
  actual_bps INTEGER CHECK (actual_bps IS NULL OR actual_bps BETWEEN 0 AND 10000),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  resolved_at TIMESTAMPTZ,
  resolved_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reliability_slo_breaches_org_idx ON reliability_slo_breaches (org_id, slo_id, status, period_start DESC);
ALTER TABLE reliability_slo_breaches ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_slo_breaches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_slo_breaches;
CREATE POLICY org_isolation ON reliability_slo_breaches FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_slo_breaches TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_alert_routes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  channel TEXT NOT NULL CHECK (channel IN ('email', 'in_app', 'webhook')),
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, severity, channel)
);
CREATE INDEX IF NOT EXISTS reliability_alert_routes_org_idx ON reliability_alert_routes (org_id, severity);
ALTER TABLE reliability_alert_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_alert_routes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_alert_routes;
CREATE POLICY org_isolation ON reliability_alert_routes FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_alert_routes TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_drills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'running', 'passed', 'failed')),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  rpo_minutes INTEGER CHECK (rpo_minutes IS NULL OR rpo_minutes >= 0),
  rto_minutes NUMERIC CHECK (rto_minutes IS NULL OR rto_minutes >= 0),
  checks JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(checks) = 'object'),
  failure_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reliability_drills_org_idx ON reliability_drills (org_id, status, created_at DESC);
ALTER TABLE reliability_drills ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_drills FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_drills;
CREATE POLICY org_isolation ON reliability_drills FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_drills TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_cdn_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'none' CHECK (char_length(btrim(provider)) BETWEEN 1 AND 100),
  origin TEXT CHECK (origin IS NULL OR char_length(btrim(origin)) BETWEEN 1 AND 500),
  enabled BOOLEAN NOT NULL DEFAULT false,
  cache_rules JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(cache_rules) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id)
);
CREATE INDEX IF NOT EXISTS reliability_cdn_configs_org_idx ON reliability_cdn_configs (org_id);
ALTER TABLE reliability_cdn_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_cdn_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_cdn_configs;
CREATE POLICY org_isolation ON reliability_cdn_configs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_cdn_configs TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_cdn_invalidations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  path TEXT NOT NULL CHECK (char_length(btrim(path)) BETWEEN 1 AND 500),
  status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'completed', 'failed', 'not_connected')),
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reliability_cdn_invalidations_org_idx ON reliability_cdn_invalidations (org_id, status, created_at DESC);
ALTER TABLE reliability_cdn_invalidations ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_cdn_invalidations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_cdn_invalidations;
CREATE POLICY org_isolation ON reliability_cdn_invalidations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_cdn_invalidations TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_mfa_enrollments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  member_id UUID NOT NULL REFERENCES organization_members (id) ON DELETE CASCADE,
  secret_ciphertext TEXT NOT NULL CHECK (char_length(secret_ciphertext) BETWEEN 1 AND 2000),
  backup_codes_hash JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(backup_codes_hash) = 'array'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'disabled', 'cancelled')),
  required BOOLEAN NOT NULL DEFAULT false,
  last_verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, member_id)
);
CREATE INDEX IF NOT EXISTS reliability_mfa_enrollments_org_idx ON reliability_mfa_enrollments (org_id, member_id, status);
ALTER TABLE reliability_mfa_enrollments ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_mfa_enrollments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_mfa_enrollments;
CREATE POLICY org_isolation ON reliability_mfa_enrollments FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_mfa_enrollments TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_rate_limit_buckets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID REFERENCES organizations (id) ON DELETE CASCADE,
  key TEXT NOT NULL CHECK (char_length(btrim(key)) BETWEEN 1 AND 500),
  window_start TIMESTAMPTZ NOT NULL,
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, key, window_start)
);
CREATE INDEX IF NOT EXISTS reliability_rate_limit_buckets_key_idx ON reliability_rate_limit_buckets (key, window_start DESC);
ALTER TABLE reliability_rate_limit_buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_rate_limit_buckets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_rate_limit_buckets;
CREATE POLICY org_isolation ON reliability_rate_limit_buckets FOR ALL TO PUBLIC
  USING (org_id IS NULL OR org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id IS NULL OR org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_rate_limit_buckets TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_rate_limit_blocks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID REFERENCES organizations (id) ON DELETE CASCADE,
  key TEXT NOT NULL CHECK (char_length(btrim(key)) BETWEEN 1 AND 500),
  reason TEXT NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
  expires_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'blocked' CHECK (status IN ('blocked', 'expired', 'lifted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reliability_rate_limit_blocks_key_idx ON reliability_rate_limit_blocks (key, status, expires_at);
ALTER TABLE reliability_rate_limit_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_rate_limit_blocks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_rate_limit_blocks;
CREATE POLICY org_isolation ON reliability_rate_limit_blocks FOR ALL TO PUBLIC
  USING (org_id IS NULL OR org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id IS NULL OR org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_rate_limit_blocks TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_dsar_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  customer_id UUID REFERENCES customers (id) ON DELETE SET NULL,
  requester_email TEXT NOT NULL CHECK (requester_email LIKE '%@%'),
  type TEXT NOT NULL CHECK (type IN ('access', 'erasure')),
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'in_progress', 'fulfilled', 'rejected')),
  summary JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(summary) = 'object'),
  rejection_reason TEXT,
  fulfilled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reliability_dsar_requests_org_idx ON reliability_dsar_requests (org_id, status, created_at DESC);
ALTER TABLE reliability_dsar_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_dsar_requests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_dsar_requests;
CREATE POLICY org_isolation ON reliability_dsar_requests FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_dsar_requests TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_consent_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  visitor_token_hash TEXT NOT NULL CHECK (visitor_token_hash ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'rejected' CHECK (status IN ('granted', 'rejected', 'granular', 'withdrawn')),
  scopes JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(scopes) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, store_id, visitor_token_hash)
);
CREATE INDEX IF NOT EXISTS reliability_consent_records_org_idx ON reliability_consent_records (org_id, store_id, status);
ALTER TABLE reliability_consent_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_consent_records FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_consent_records;
CREATE POLICY org_isolation ON reliability_consent_records FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_consent_records TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_cmp_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  banner_copy JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(banner_copy) = 'object'),
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, store_id)
);
CREATE INDEX IF NOT EXISTS reliability_cmp_configs_org_idx ON reliability_cmp_configs (org_id, store_id);
ALTER TABLE reliability_cmp_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_cmp_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_cmp_configs;
CREATE POLICY org_isolation ON reliability_cmp_configs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_cmp_configs TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_retention_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  data_class TEXT NOT NULL CHECK (data_class IN ('analytics_events', 'notifications', 'scheduler_runs', 'search_analytics', 'audit_events', 'orders_pii')),
  retain_days INTEGER NOT NULL CHECK (retain_days BETWEEN 1 AND 3650),
  enabled BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, data_class)
);
CREATE INDEX IF NOT EXISTS reliability_retention_policies_org_idx ON reliability_retention_policies (org_id, data_class);
ALTER TABLE reliability_retention_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_retention_policies FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_retention_policies;
CREATE POLICY org_isolation ON reliability_retention_policies FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_retention_policies TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_retention_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'dry_run' CHECK (status IN ('dry_run', 'executed', 'cancelled')),
  report JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(report) = 'object'),
  executed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reliability_retention_runs_org_idx ON reliability_retention_runs (org_id, status, created_at DESC);
ALTER TABLE reliability_retention_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_retention_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_retention_runs;
CREATE POLICY org_isolation ON reliability_retention_runs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_retention_runs TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_a11y_findings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  page TEXT NOT NULL CHECK (char_length(btrim(page)) BETWEEN 1 AND 500),
  rule TEXT NOT NULL CHECK (char_length(btrim(rule)) BETWEEN 1 AND 200),
  severity TEXT NOT NULL CHECK (severity IN ('critical', 'serious', 'moderate', 'minor')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'fixed', 'wont_fix')),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reliability_a11y_findings_org_idx ON reliability_a11y_findings (org_id, store_id, status, severity);
ALTER TABLE reliability_a11y_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_a11y_findings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_a11y_findings;
CREATE POLICY org_isolation ON reliability_a11y_findings FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_a11y_findings TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_search_analytics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  query TEXT NOT NULL CHECK (char_length(btrim(query)) BETWEEN 1 AND 200),
  result_count INTEGER NOT NULL DEFAULT 0 CHECK (result_count >= 0),
  consent BOOLEAN NOT NULL DEFAULT false,
  searched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reliability_search_analytics_org_idx ON reliability_search_analytics (org_id, store_id, searched_at DESC);
ALTER TABLE reliability_search_analytics ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_search_analytics FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_search_analytics;
CREATE POLICY org_isolation ON reliability_search_analytics FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_search_analytics TO commerce_app;

CREATE TABLE IF NOT EXISTS reliability_dlq_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  outbox_message_id UUID NOT NULL REFERENCES outbox_messages (id) ON DELETE CASCADE,
  destination TEXT NOT NULL CHECK (char_length(btrim(destination)) BETWEEN 1 AND 500),
  event_type TEXT NOT NULL CHECK (char_length(btrim(event_type)) BETWEEN 1 AND 200),
  failure_reason TEXT NOT NULL CHECK (char_length(btrim(failure_reason)) BETWEEN 1 AND 1000),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  status TEXT NOT NULL DEFAULT 'dead' CHECK (status IN ('dead', 'redriven', 'discarded')),
  redriven_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, outbox_message_id)
);
CREATE INDEX IF NOT EXISTS reliability_dlq_messages_org_idx ON reliability_dlq_messages (org_id, status, created_at DESC);
ALTER TABLE reliability_dlq_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE reliability_dlq_messages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON reliability_dlq_messages;
CREATE POLICY org_isolation ON reliability_dlq_messages FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON reliability_dlq_messages TO commerce_app;

-- Full-text search over products (name A, slug B, description C,
-- brand name D, pim_attribute_values D). The vector builder is one
-- SQL function so the trigger, the attribute-change trigger and
-- the backfill all use the same expression.
ALTER TABLE products ADD COLUMN IF NOT EXISTS search_vector tsvector;
CREATE INDEX IF NOT EXISTS products_search_vector_idx ON products USING GIN (search_vector);

CREATE OR REPLACE FUNCTION build_product_search_vector(p_product_id UUID) RETURNS tsvector AS $$
  SELECT
    setweight(to_tsvector('english', coalesce(p.name, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(p.slug, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(p.description, '')), 'C') ||
    setweight(to_tsvector('english', coalesce(b.name, '')), 'D') ||
    setweight(to_tsvector('english', coalesce((
      SELECT string_agg(value::text, ' ') FROM pim_attribute_values WHERE product_id = p.id
    ), '')), 'D')
  FROM products p
  LEFT JOIN brands b ON b.id = p.brand_id
  WHERE p.id = p_product_id;
$$ LANGUAGE SQL STABLE;

CREATE OR REPLACE FUNCTION refresh_product_search_vector() RETURNS trigger AS $$
BEGIN
  -- NOTE: build_product_search_vector() reads the products row from
  -- the table, so it returns NULL for a row being INSERTed (the row
  -- does not exist yet). The trigger therefore builds the vector
  -- from NEW directly; the attribute subquery re-runs when
  -- pim_attribute_values change (see below).
  NEW.search_vector :=
    setweight(to_tsvector('english', coalesce(NEW.name, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(NEW.slug, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(NEW.description, '')), 'C') ||
    setweight(to_tsvector('english', coalesce((SELECT name FROM brands WHERE id = NEW.brand_id), '')), 'D') ||
    setweight(to_tsvector('english', coalesce((
      SELECT string_agg(value::text, ' ') FROM pim_attribute_values WHERE product_id = NEW.id
    ), '')), 'D');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS products_search_vector_trigger ON products;
CREATE TRIGGER products_search_vector_trigger
  BEFORE INSERT OR UPDATE OF name, slug, description, brand_id ON products
  FOR EACH ROW EXECUTE FUNCTION refresh_product_search_vector();

CREATE OR REPLACE FUNCTION refresh_product_search_vector_by_id() RETURNS trigger AS $$
DECLARE
  v_product_id UUID;
BEGIN
  v_product_id := COALESCE(NEW.product_id, OLD.product_id);
  UPDATE products SET search_vector = build_product_search_vector(v_product_id) WHERE id = v_product_id;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS pim_attribute_values_search_vector_trigger ON pim_attribute_values;
CREATE TRIGGER pim_attribute_values_search_vector_trigger
  AFTER INSERT OR UPDATE OR DELETE ON pim_attribute_values
  FOR EACH ROW EXECUTE FUNCTION refresh_product_search_vector_by_id();

UPDATE products SET search_vector = build_product_search_vector(id) WHERE search_vector IS NULL;

-- State-machine edges for the ten new machines (44 rows).
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('reliability_slo_breaches', NULL, 'open'),
  ('reliability_slo_breaches', 'open', 'acknowledged'),
  ('reliability_slo_breaches', 'open', 'resolved'),
  ('reliability_slo_breaches', 'acknowledged', 'resolved'),
  ('reliability_drills', NULL, 'scheduled'),
  ('reliability_drills', 'scheduled', 'running'),
  ('reliability_drills', 'running', 'passed'),
  ('reliability_drills', 'running', 'failed'),
  ('reliability_cdn_invalidations', NULL, 'requested'),
  ('reliability_cdn_invalidations', 'requested', 'completed'),
  ('reliability_cdn_invalidations', 'requested', 'failed'),
  ('reliability_cdn_invalidations', 'requested', 'not_connected'),
  ('reliability_mfa_enrollments', NULL, 'pending'),
  ('reliability_mfa_enrollments', 'pending', 'active'),
  ('reliability_mfa_enrollments', 'pending', 'cancelled'),
  ('reliability_mfa_enrollments', 'active', 'disabled'),
  ('reliability_mfa_enrollments', 'disabled', 'active'),
  ('reliability_rate_limit_blocks', NULL, 'blocked'),
  ('reliability_rate_limit_blocks', 'blocked', 'expired'),
  ('reliability_rate_limit_blocks', 'blocked', 'lifted'),
  ('reliability_dsar_requests', NULL, 'received'),
  ('reliability_dsar_requests', 'received', 'in_progress'),
  ('reliability_dsar_requests', 'received', 'rejected'),
  ('reliability_dsar_requests', 'in_progress', 'fulfilled'),
  ('reliability_dsar_requests', 'in_progress', 'rejected'),
  ('reliability_consent_records', NULL, 'granted'),
  ('reliability_consent_records', NULL, 'rejected'),
  ('reliability_consent_records', NULL, 'granular'),
  ('reliability_consent_records', 'granted', 'withdrawn'),
  ('reliability_consent_records', 'rejected', 'granted'),
  ('reliability_consent_records', 'granular', 'granted'),
  ('reliability_consent_records', 'granular', 'withdrawn'),
  ('reliability_retention_runs', NULL, 'dry_run'),
  ('reliability_retention_runs', 'dry_run', 'executed'),
  ('reliability_retention_runs', 'dry_run', 'cancelled'),
  ('reliability_a11y_findings', NULL, 'open'),
  ('reliability_a11y_findings', 'open', 'acknowledged'),
  ('reliability_a11y_findings', 'open', 'fixed'),
  ('reliability_a11y_findings', 'open', 'wont_fix'),
  ('reliability_a11y_findings', 'acknowledged', 'fixed'),
  ('reliability_dlq_messages', NULL, 'dead'),
  ('reliability_dlq_messages', 'dead', 'redriven'),
  ('reliability_dlq_messages', 'dead', 'discarded'),
  ('reliability_dlq_messages', 'redriven', 'dead')
ON CONFLICT DO NOTHING;

-- New scheduler jobs (Wave 0066): the JS registry (scheduler.mjs
-- SCHEDULER_JOBS) lists them; without the widened CHECKs
-- ensureSchedulerJobs throws and runScheduler fails for ALL jobs
-- (same failure mode as Waves 0063/0064/0065).
ALTER TABLE scheduler_runs DROP CONSTRAINT IF EXISTS scheduler_runs_job_check;
ALTER TABLE scheduler_runs ADD CONSTRAINT scheduler_runs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute', 'slo_evaluate', 'ops_alerting_scan', 'dr_restore_drill', 'outbox_relay', 'retention_enforce'));
ALTER TABLE scheduler_jobs DROP CONSTRAINT IF EXISTS scheduler_jobs_job_check;
ALTER TABLE scheduler_jobs ADD CONSTRAINT scheduler_jobs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute', 'slo_evaluate', 'ops_alerting_scan', 'dr_restore_drill', 'outbox_relay', 'retention_enforce'));
