-- 0075_telegram.sql — Wave 0075: Telegram Bot + Channel Monitoring
-- (Harshal 9 Nov 2026; design note ~/workspace/wave-0075-design.md).
--
-- One brain: Telegram commands DELEGATE shared intents (approve /
-- reject / status_today / list_suggestions / lookup_order /
-- lookup_store / lookup_product / help / unknown) to owner-chat.mjs
-- postOwnerMessage. Telegram adds its own intent layer ONLY for
-- telegram-specific intents: stock_check, list_products,
-- stock_report. The telegram parser runs first; a shared intent is
-- handed to postOwnerMessage as-is.
--
-- - telegram_bots: one row per org (UNIQUE org_id). The bot token
--   and the webhook secret are vault:// refs ONLY — the engine
--   refuses plaintext refs (telegram_token_ref_invalid) and never
--   stores a secret. last_update_id is the getUpdates offset for
--   the telegram_update_poll job.
-- - telegram_chats: one bound Telegram chat maps to ONE
--   owner_conversations row (conversation_id), created at bind
--   time. Only the bound owner chat can issue commands.
-- - telegram_commands: the audit log for every handled update.
--   Dedupe on update_id (UNIQUE(org_id, update_id), ON CONFLICT
--   DO NOTHING -> already_seen). Every reply is recorded in
--   `reply` regardless of transport.
-- - telegram_monitored_channels: a bot reads channel posts ONLY
--   when added as admin of that channel (platform fact). A post
--   arriving for a channel with no row auto-creates a 'not_added'
--   row — it is never monitored until status='active'.
-- - telegram_product_mentions: one parsed mention per channel
--   post line. parsed_* fields are labelled parsed everywhere
--   they render. Matching is conservative: SKU = exact match on
--   supplier_products.supplier_sku or a product variant sku;
--   name = exact case-insensitive name equality only. Anything
--   else -> match_kind 'none'. Stock comes ONLY from catalog
--   inventory (available - reserved) or the gated supplier
--   adapter; a launch post is a LEAD, never a stock fact. No
--   data -> stock_status 'unknown', never guessed.
-- - telegram_listings: "list across all channels" = for each named
--   product, for EVERY store in the org, for each channel in
--   MV_CHANNELS (web/agent/pos/manual): one DRAFT row. Publish
--   flips the product row draft -> active (products has no state
--   trigger, so a direct UPDATE + audit row — the design note's
--   accepted fallback) and the listing draft -> published, and
--   ONLY runs through the ai-manager approval flow
--   (publish_telegram_listings step kind).
--
-- Scheduler job CHECKs: the new telegram_update_poll job must be
-- a legal scheduler_jobs / scheduler_runs job. This wave appends
-- it to the 0074 list (which already carries
-- voice_suggestion_digest).
--
-- Machine rows: 16 (5 telegram_bots + 3 telegram_chats +
-- 5 telegram_monitored_channels + 3 telegram_listings).
-- State total 825 -> 841.
CREATE TABLE IF NOT EXISTS telegram_bots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  username TEXT,
  token_ref TEXT NOT NULL CHECK (token_ref LIKE 'vault://%'),
  webhook_secret_ref TEXT CHECK (webhook_secret_ref IS NULL OR webhook_secret_ref LIKE 'vault://%'),
  status TEXT NOT NULL DEFAULT 'not_configured' CHECK (status IN ('not_configured', 'connected', 'disabled')),
  last_update_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id)
);
CREATE INDEX IF NOT EXISTS telegram_bots_org_idx ON telegram_bots (org_id);
ALTER TABLE telegram_bots ENABLE ROW LEVEL SECURITY;
ALTER TABLE telegram_bots FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON telegram_bots;
CREATE POLICY org_isolation ON telegram_bots FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON telegram_bots TO commerce_app;

CREATE TABLE IF NOT EXISTS telegram_chats (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  telegram_chat_id TEXT NOT NULL,
  conversation_id UUID NOT NULL REFERENCES owner_conversations (id) ON DELETE CASCADE,
  bound_by TEXT,
  bound_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, telegram_chat_id)
);
CREATE INDEX IF NOT EXISTS telegram_chats_org_idx ON telegram_chats (org_id, telegram_chat_id);
ALTER TABLE telegram_chats ENABLE ROW LEVEL SECURITY;
ALTER TABLE telegram_chats FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON telegram_chats;
CREATE POLICY org_isolation ON telegram_chats FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON telegram_chats TO commerce_app;

CREATE TABLE IF NOT EXISTS telegram_commands (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  chat_id UUID REFERENCES telegram_chats (id) ON DELETE CASCADE,
  -- NULL for messages from chats that are not bound (e.g. the
  -- polite refusal to a non-owner chat): the audit row still
  -- exists, with executed=false, even though no chat row does.
  update_id BIGINT NOT NULL,
  command TEXT NOT NULL,
  intent TEXT,
  reply TEXT,
  executed BOOLEAN NOT NULL DEFAULT false,
  approval_id UUID REFERENCES ai_approvals (id) ON DELETE SET NULL,
  action_plan_id UUID REFERENCES ai_action_plans (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, update_id)
);
CREATE INDEX IF NOT EXISTS telegram_commands_org_idx ON telegram_commands (org_id, chat_id, created_at DESC);
ALTER TABLE telegram_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE telegram_commands FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON telegram_commands;
CREATE POLICY org_isolation ON telegram_commands FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON telegram_commands TO commerce_app;

CREATE TABLE IF NOT EXISTS telegram_monitored_channels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  title TEXT,
  status TEXT NOT NULL DEFAULT 'not_added' CHECK (status IN ('active', 'not_added', 'disabled')),
  added_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, channel_id)
);
CREATE INDEX IF NOT EXISTS telegram_monitored_channels_org_idx ON telegram_monitored_channels (org_id, channel_id);
ALTER TABLE telegram_monitored_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE telegram_monitored_channels FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON telegram_monitored_channels;
CREATE POLICY org_isolation ON telegram_monitored_channels FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON telegram_monitored_channels TO commerce_app;

CREATE TABLE IF NOT EXISTS telegram_product_mentions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES telegram_monitored_channels (id) ON DELETE CASCADE,
  message_id BIGINT NOT NULL,
  raw_text TEXT NOT NULL,
  parsed_name TEXT,
  parsed_sku TEXT,
  parsed_price_minor INTEGER CHECK (parsed_price_minor IS NULL OR parsed_price_minor >= 0),
  parsed_currency CHAR(3),
  matched_product_id UUID REFERENCES products (id) ON DELETE SET NULL,
  matched_supplier_product_id UUID REFERENCES supplier_products (id) ON DELETE SET NULL,
  match_kind TEXT NOT NULL DEFAULT 'none' CHECK (match_kind IN ('sku', 'name', 'none')),
  match_confidence NUMERIC CHECK (match_confidence IS NULL OR (match_confidence >= 0 AND match_confidence <= 1)),
  stock_status TEXT NOT NULL DEFAULT 'unknown' CHECK (stock_status IN ('in_stock', 'out_of_stock', 'unknown')),
  stock_checked_at TIMESTAMPTZ,
  stock_source TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, channel_id, message_id)
);
CREATE INDEX IF NOT EXISTS telegram_product_mentions_org_idx ON telegram_product_mentions (org_id, channel_id, created_at DESC);
ALTER TABLE telegram_product_mentions ENABLE ROW LEVEL SECURITY;
ALTER TABLE telegram_product_mentions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON telegram_product_mentions;
CREATE POLICY org_isolation ON telegram_product_mentions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON telegram_product_mentions TO commerce_app;

CREATE TABLE IF NOT EXISTS telegram_listings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('web', 'agent', 'pos', 'manual')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'rejected')),
  approval_id UUID REFERENCES ai_approvals (id) ON DELETE SET NULL,
  listed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, product_id, store_id, channel)
);
CREATE INDEX IF NOT EXISTS telegram_listings_org_idx ON telegram_listings (org_id, product_id, store_id, status);
ALTER TABLE telegram_listings ENABLE ROW LEVEL SECURITY;
ALTER TABLE telegram_listings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON telegram_listings;
CREATE POLICY org_isolation ON telegram_listings FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON telegram_listings TO commerce_app;

-- Scheduler job CHECKs: re-issue the 0074 list plus
-- 'telegram_update_poll'.
ALTER TABLE scheduler_runs DROP CONSTRAINT IF EXISTS scheduler_runs_job_check;
ALTER TABLE scheduler_runs ADD CONSTRAINT scheduler_runs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute', 'slo_evaluate', 'ops_alerting_scan', 'dr_restore_drill', 'outbox_relay', 'retention_enforce', 'preorder_capture_sweep', 'b2b_collections_scan', 'edi_document_poll', 'substitute_expiry_sweep', 'brain_cycle', 'whatsapp_cart_recovery_sweep', 'supplier_feed_refresh', 'tracking_poll', 'ndr_escalation_scan', 'voice_suggestion_digest', 'telegram_update_poll'));
ALTER TABLE scheduler_jobs DROP CONSTRAINT IF EXISTS scheduler_jobs_job_check;
ALTER TABLE scheduler_jobs ADD CONSTRAINT scheduler_jobs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute', 'slo_evaluate', 'ops_alerting_scan', 'dr_restore_drill', 'outbox_relay', 'retention_enforce', 'preorder_capture_sweep', 'b2b_collections_scan', 'edi_document_poll', 'substitute_expiry_sweep', 'brain_cycle', 'whatsapp_cart_recovery_sweep', 'supplier_feed_refresh', 'tracking_poll', 'ndr_escalation_scan', 'voice_suggestion_digest', 'telegram_update_poll'));

-- State-machine edges for the four new machines (16 rows).
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('telegram_bots', NULL, 'not_configured'),
  ('telegram_bots', 'not_configured', 'connected'),
  ('telegram_bots', 'connected', 'disabled'),
  ('telegram_bots', 'disabled', 'connected'),
  ('telegram_bots', 'connected', 'not_configured'),
  ('telegram_chats', NULL, 'active'),
  ('telegram_chats', 'active', 'revoked'),
  ('telegram_chats', 'revoked', 'active'),
  ('telegram_monitored_channels', NULL, 'not_added'),
  ('telegram_monitored_channels', 'not_added', 'active'),
  ('telegram_monitored_channels', 'active', 'disabled'),
  ('telegram_monitored_channels', 'disabled', 'active'),
  ('telegram_monitored_channels', 'active', 'not_added'),
  ('telegram_listings', NULL, 'draft'),
  ('telegram_listings', 'draft', 'published'),
  ('telegram_listings', 'draft', 'rejected')
ON CONFLICT DO NOTHING;
