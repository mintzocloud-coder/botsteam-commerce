-- 0072_whatsapp.sql — Wave 0072: WhatsApp engine (Blueprint §45/§50).
--
-- WhatsApp cart recovery, Comment-to-DM funnels and festival
-- re-engagement campaigns. No live Meta transport is built in this
-- wave: the 'test' provider records only (cost NULL, reason
-- test_provider_no_charge) and a connected 'whatsapp' provider
-- stays queued via flushNotificationQueue (skippedNeedsCredential)
-- until a transport lands. No live Meta calls, ever.
--
-- - wa_optins: the opt-in machine. CMP records (reliability-
--   consent.mjs, wave 0066) are visitor-token keyed with no phone
--   field, so they CANNOT serve WhatsApp opt-in — this is its own
--   machine reusing the same pattern (explicit record, fail-
--   closed, enforced transitions). A phone is usable ONLY with an
--   opted_in row here; customers.phone alone never authorises a
--   send. Machine NULL -> opted_in / opted_out;
--   opted_in -> opted_out; opted_out -> opted_in.
-- - wa_messages: one row per WhatsApp send attempt. Template
--   class utility/marketing; provider 'test' or 'whatsapp';
--   status queued/sent/failed/skipped + a named reason;
--   cost_minor is NULL until a real provider reports a cost —
--   never guessed, never zero. Dedupe is UNIQUE
--   (org_id, idempotency_key), the same key as notifications.
-- - wa_funnels: Comment-to-DM rules (keyword -> DM template +
--   link). Keywords are stored lowercase; matching is a
--   deterministic whole-word case-insensitive match in code.
--   Live IG listening is NOT BUILT (no IG connection, no Meta
--   app webhook) — rules + manual/test events only. No scraper.
-- - wa_funnel_events: one row per matched comment (matched is
--   always true for recorded events; the DM goes out only when
--   an opt-in exists for the commenter ref, else
--   dm_status='needs_optin').
-- - wa_campaigns: festival re-engagement campaigns. Machine
--   NULL -> draft; draft -> approved / failed;
--   approved -> sent / failed. Approval goes through the
--   EXISTING ai-manager approval flow (requestApproval /
--   decideApproval) — there is no second approval path; the
--   campaign walks draft -> approved only once its linked
--   approval row is approved.
--
-- NOT BUILT (design verdicts, 9 Nov 2026): wishlist price-drop
-- alerts — no price-history table exists anywhere and wishlist
-- owner_hash is a sha256 of a session/cart token, not
-- attributable to a phone (reasons no_price_history,
-- wishlist_not_attributable). The marketing-send machinery is
-- proven instead via festival re-engagement to opted-in
-- customers (a real segment: wa_optins for the store).
--
-- Machine rows: 13 (4 wa_optins + 4 wa_messages + 5 wa_campaigns).
-- State total 758 -> 771 (758 through 0071 + 13).
CREATE TABLE IF NOT EXISTS wa_optins (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  customer_id UUID REFERENCES customers (id) ON DELETE SET NULL,
  phone TEXT NOT NULL CHECK (phone ~ '^\+[1-9][0-9]{7,14}$'),
  status TEXT NOT NULL DEFAULT 'opted_in' CHECK (status IN ('opted_in', 'opted_out')),
  source TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, phone)
);
CREATE INDEX IF NOT EXISTS wa_optins_org_idx ON wa_optins (org_id, store_id, customer_id, status);
ALTER TABLE wa_optins ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_optins FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON wa_optins;
CREATE POLICY org_isolation ON wa_optins FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON wa_optins TO commerce_app;

CREATE TABLE IF NOT EXISTS wa_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  customer_id UUID REFERENCES customers (id) ON DELETE SET NULL,
  phone TEXT NOT NULL CHECK (phone ~ '^\+[1-9][0-9]{7,14}$'),
  template TEXT NOT NULL CHECK (char_length(btrim(template)) BETWEEN 1 AND 200),
  class TEXT NOT NULL CHECK (class IN ('utility', 'marketing')),
  provider TEXT NOT NULL CHECK (provider IN ('test', 'whatsapp')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed', 'skipped')),
  reason TEXT,
  cost_minor INTEGER CHECK (cost_minor IS NULL OR cost_minor >= 0),
  idempotency_key TEXT NOT NULL CHECK (char_length(btrim(idempotency_key)) BETWEEN 1 AND 200),
  notification_id UUID REFERENCES notifications (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS wa_messages_org_idx ON wa_messages (org_id, store_id, status, created_at DESC);
ALTER TABLE wa_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_messages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON wa_messages;
CREATE POLICY org_isolation ON wa_messages FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON wa_messages TO commerce_app;

CREATE TABLE IF NOT EXISTS wa_funnels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  keyword TEXT NOT NULL CHECK (char_length(btrim(keyword)) BETWEEN 1 AND 100 AND keyword = lower(keyword)),
  dm_template TEXT NOT NULL CHECK (char_length(btrim(dm_template)) BETWEEN 1 AND 200),
  link TEXT,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, keyword)
);
CREATE INDEX IF NOT EXISTS wa_funnels_org_idx ON wa_funnels (org_id, store_id, active);
ALTER TABLE wa_funnels ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_funnels FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON wa_funnels;
CREATE POLICY org_isolation ON wa_funnels FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON wa_funnels TO commerce_app;

CREATE TABLE IF NOT EXISTS wa_funnel_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  funnel_id UUID NOT NULL REFERENCES wa_funnels (id) ON DELETE CASCADE,
  comment_ref TEXT NOT NULL CHECK (char_length(btrim(comment_ref)) BETWEEN 1 AND 320),
  comment_text_snippet TEXT,
  matched BOOLEAN NOT NULL DEFAULT true,
  dm_status TEXT NOT NULL CHECK (dm_status IN ('queued', 'needs_optin', 'failed', 'not_matched')),
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wa_funnel_events_org_idx ON wa_funnel_events (org_id, funnel_id, created_at DESC);
ALTER TABLE wa_funnel_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_funnel_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON wa_funnel_events;
CREATE POLICY org_isolation ON wa_funnel_events FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON wa_funnel_events TO commerce_app;

CREATE TABLE IF NOT EXISTS wa_campaigns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('festival_reengage')),
  festival_name TEXT NOT NULL CHECK (char_length(btrim(festival_name)) BETWEEN 1 AND 200),
  template TEXT NOT NULL CHECK (char_length(btrim(template)) BETWEEN 1 AND 200),
  params JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(params) = 'object'),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'sent', 'failed')),
  approval_id UUID REFERENCES ai_approvals (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wa_campaigns_org_idx ON wa_campaigns (org_id, store_id, status, created_at DESC);
ALTER TABLE wa_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_campaigns FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON wa_campaigns;
CREATE POLICY org_isolation ON wa_campaigns FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON wa_campaigns TO commerce_app;

-- Provider CHECKs: 'whatsapp' joins 'test' + 'email' on both
-- tables (0060 pattern: DROP the old constraint, ADD the widened
-- one — the constraint names are the Postgres defaults).
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_provider_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_provider_check
  CHECK (provider IN ('test', 'email', 'whatsapp'));
ALTER TABLE notification_providers DROP CONSTRAINT IF EXISTS notification_providers_provider_check;
ALTER TABLE notification_providers ADD CONSTRAINT notification_providers_provider_check
  CHECK (provider IN ('test', 'email', 'whatsapp'));

-- Scheduler job CHECKs: the new whatsapp_cart_recovery_sweep job
-- must be a legal scheduler_jobs / scheduler_runs job. Prior
-- waves re-issue the full list when they add a job; this wave
-- appends 'whatsapp_cart_recovery_sweep' to the 0069 list AND restores
-- 'voice_suggestion_digest' (Wave 0068), which the 0069 list dropped
-- by mistake (the 0069 CHECK has 29 jobs, not 30 — voice missing).
-- The correct through-0072 list is 31 jobs.
ALTER TABLE scheduler_runs DROP CONSTRAINT IF EXISTS scheduler_runs_job_check;
ALTER TABLE scheduler_runs ADD CONSTRAINT scheduler_runs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute', 'slo_evaluate', 'ops_alerting_scan', 'dr_restore_drill', 'outbox_relay', 'retention_enforce', 'preorder_capture_sweep', 'b2b_collections_scan', 'edi_document_poll', 'substitute_expiry_sweep', 'brain_cycle', 'whatsapp_cart_recovery_sweep', 'voice_suggestion_digest'));
ALTER TABLE scheduler_jobs DROP CONSTRAINT IF EXISTS scheduler_jobs_job_check;
ALTER TABLE scheduler_jobs ADD CONSTRAINT scheduler_jobs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute', 'slo_evaluate', 'ops_alerting_scan', 'dr_restore_drill', 'outbox_relay', 'retention_enforce', 'preorder_capture_sweep', 'b2b_collections_scan', 'edi_document_poll', 'substitute_expiry_sweep', 'brain_cycle', 'whatsapp_cart_recovery_sweep', 'voice_suggestion_digest'));

-- State-machine edges for the three new machines (13 rows).
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('wa_optins', NULL, 'opted_in'),
  ('wa_optins', NULL, 'opted_out'),
  ('wa_optins', 'opted_in', 'opted_out'),
  ('wa_optins', 'opted_out', 'opted_in'),
  ('wa_messages', NULL, 'queued'),
  ('wa_messages', 'queued', 'sent'),
  ('wa_messages', 'queued', 'failed'),
  ('wa_messages', 'queued', 'skipped'),
  ('wa_campaigns', NULL, 'draft'),
  ('wa_campaigns', 'draft', 'approved'),
  ('wa_campaigns', 'draft', 'failed'),
  ('wa_campaigns', 'approved', 'sent'),
  ('wa_campaigns', 'approved', 'failed')
ON CONFLICT DO NOTHING;
