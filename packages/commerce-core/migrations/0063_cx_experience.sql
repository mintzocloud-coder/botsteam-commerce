-- 0063_cx_experience.sql — Wave 0063: CX experience (Blueprint §45/§47/§50).
-- Loyalty + gift cards + store credit + referrals, visual search
-- queries, retention events, size-fit profiles + size exchanges,
-- creator program, and AP2/A2A/MCP protocol sessions/events.
--
-- - loyalty_programs: one row per org+store. Earn is defined as
--   points_per_1000_minor (points earned per 1000 minor units
--   spent; 100 = 1 point per 10 minor) and points_value_minor
--   (minor-unit value of 1 point at redemption). Tiers are three
--   named thresholds on lifetime points (tierN_min_lifetime_points;
--   NULL threshold = tier unused). expiry_days NULL = points never
--   expire. Machine draft -> active -> paused -> active,
--   active -> archived.
-- - loyalty_accounts: one row per (org, store, customer). Guest
--   checkout cannot earn: customer_id is NOT NULL. points_balance
--   and lifetime_points are POINTS (integers), never money.
-- - loyalty_ledger / gift_card_transactions / store_credit_ledger /
--   agentic_protocol_events: APPEND-ONLY, enforced by the
--   prevent_event_change() trigger from 0004 (same precedent as
--   payment_events) — UPDATE/DELETE raise. Grants stay full DML
--   (the trigger, not the grant, enforces append-only).
-- - gift_cards: only code_hash is stored (sha256 hex of the random
--   code, same rule as agentic_delegated_tokens.token_hash and
--   carts.session_token_hash). The raw code is shown once at
--   purchase and never stored. Machine active -> redeemed / expired
--   / voided.
-- - store_credit_ledger: source is 'return' | 'loyalty' | 'manual';
--   source_ref is the originating row id (return request, loyalty
--   ledger row, or free-text/manual ref). Balances are money
--   (minor units); loyalty points live in loyalty_ledger, not here.
-- - referrals: rewards are LOYALTY POINTS (referrer_reward_points /
--   referee_reward_points), NOT affiliate commissions — affiliate
--   commissions live in mv_affiliate_orders. code is unique per org.
-- - visual_search_queries: NO customer PII and NO uploaded image is
--   stored — only the derived signature (color_histogram, phash)
--   and the ranked matches. top_matches is an array of
--   {product_id, score, method}.
-- - retention_events: cart_id references carts (id) when the event
--   is about a known cart, else NULL. channel reuses the sender
--   vocabulary from notifications.mjs: email | sms | whatsapp.
-- - size_fit_profiles: ONE profile per (org, store, customer,
--   brand). brand_id NULL is the "all brands" row; PG treats NULLs
--   as distinct in a UNIQUE index, so one NULL-brand row plus one
--   row per brand is allowed. Product-level fit basis lives in
--   orders/returns history, not in this table. Reuses the 0062
--   reason taxonomy (reason_key 'size_fit') for the underlying
--   returns; this table stores only kept/returned counts.
-- - size_exchanges: original_return_request_id references
--   return_requests (id) — that table has no org_id (isolation is
--   via its merchant_orders join, as in 0062). from_variant_id is
--   NOT NULL; to_variant_id is nullable until the replacement
--   variant is chosen at approval. price_difference_minor is
--   signed (0 = even exchange). Machine requested -> approved ->
--   fulfilled / cancelled; requested -> cancelled.
-- - creators: affiliate_ref holds the mv_affiliates.code value for
--   the same org (the affiliate identifier is `code`, UNIQUE per
--   org in mv_affiliates — it is not a PK, so this is a logical
--   link, not an FK: join on org_id AND code). payout_method_ref
--   is a vault:// reference only, never raw payout details.
-- - creator_content: rights_status reuses the media-rights concept
--   (engine vocabulary: pending / cleared / rejected); media is
--   URL-based only (media_url), no binary upload. Machine
--   draft -> approved / rejected.
-- - creator_payout_statements: READ-ONLY statements of what is
--   owed from realised margin. NO MONEY MOVEMENT happens here —
--   payout itself is a separate, owner-approved step.
-- - agentic_protocols / agentic_protocol_sessions /
--   agentic_protocol_events: AP2 / A2A / MCP protocol state. UCP/ACP
--   discovery events stay in agentic_discovery_events (0058) and
--   are NOT duplicated here. agent_session_id references
--   agentic_agent_sessions (id).
--
-- Machine rows: 17 (5 loyalty_programs + 4 gift_cards +
-- 5 size_exchanges + 3 creator_content). State total 524 -> 541.
-- No new sequences. No ALTERs to existing tables.

CREATE TABLE IF NOT EXISTS loyalty_programs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  points_per_1000_minor INTEGER NOT NULL DEFAULT 100 CHECK (points_per_1000_minor > 0),
  points_value_minor BIGINT NOT NULL DEFAULT 1 CHECK (points_value_minor > 0),
  tier1_name TEXT,
  tier1_min_lifetime_points INTEGER CHECK (tier1_min_lifetime_points IS NULL OR tier1_min_lifetime_points >= 0),
  tier2_name TEXT,
  tier2_min_lifetime_points INTEGER CHECK (tier2_min_lifetime_points IS NULL OR tier2_min_lifetime_points >= 0),
  tier3_name TEXT,
  tier3_min_lifetime_points INTEGER CHECK (tier3_min_lifetime_points IS NULL OR tier3_min_lifetime_points >= 0),
  expiry_days INTEGER CHECK (expiry_days IS NULL OR expiry_days > 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id)
);
CREATE INDEX IF NOT EXISTS loyalty_programs_org_idx ON loyalty_programs (org_id, store_id, status);
ALTER TABLE loyalty_programs ENABLE ROW LEVEL SECURITY;
ALTER TABLE loyalty_programs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON loyalty_programs;
CREATE POLICY org_isolation ON loyalty_programs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON loyalty_programs TO commerce_app;

CREATE TABLE IF NOT EXISTS loyalty_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  customer_id UUID NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  points_balance INTEGER NOT NULL DEFAULT 0 CHECK (points_balance >= 0),
  lifetime_points INTEGER NOT NULL DEFAULT 0 CHECK (lifetime_points >= 0),
  tier TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, customer_id)
);
CREATE INDEX IF NOT EXISTS loyalty_accounts_customer_idx ON loyalty_accounts (org_id, store_id, customer_id);
ALTER TABLE loyalty_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE loyalty_accounts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON loyalty_accounts;
CREATE POLICY org_isolation ON loyalty_accounts FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON loyalty_accounts TO commerce_app;

CREATE TABLE IF NOT EXISTS loyalty_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  loyalty_account_id UUID NOT NULL REFERENCES loyalty_accounts (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('earn', 'redeem', 'expire', 'adjust')),
  points_delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
  reason TEXT,
  order_id UUID REFERENCES merchant_orders (id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS loyalty_ledger_account_idx ON loyalty_ledger (loyalty_account_id, created_at);
CREATE INDEX IF NOT EXISTS loyalty_ledger_order_idx ON loyalty_ledger (org_id, order_id);
ALTER TABLE loyalty_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE loyalty_ledger FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON loyalty_ledger;
CREATE POLICY org_isolation ON loyalty_ledger FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON loyalty_ledger TO commerce_app;
DROP TRIGGER IF EXISTS prevent_loyalty_ledger_change ON loyalty_ledger;
CREATE TRIGGER prevent_loyalty_ledger_change BEFORE UPDATE OR DELETE ON loyalty_ledger
  FOR EACH ROW EXECUTE FUNCTION prevent_event_change();

CREATE TABLE IF NOT EXISTS gift_cards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  initial_minor BIGINT NOT NULL CHECK (initial_minor > 0),
  balance_minor BIGINT NOT NULL CHECK (balance_minor >= 0),
  currency CHAR(3) NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'redeemed', 'expired', 'voided')),
  purchased_order_id UUID REFERENCES merchant_orders (id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, code_hash)
);
CREATE INDEX IF NOT EXISTS gift_cards_org_idx ON gift_cards (org_id, store_id, status, created_at DESC);
ALTER TABLE gift_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE gift_cards FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON gift_cards;
CREATE POLICY org_isolation ON gift_cards FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON gift_cards TO commerce_app;

CREATE TABLE IF NOT EXISTS gift_card_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  gift_card_id UUID NOT NULL REFERENCES gift_cards (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('purchase', 'redeem', 'refund', 'adjust')),
  amount_minor BIGINT NOT NULL,
  balance_after BIGINT NOT NULL CHECK (balance_after >= 0),
  order_id UUID REFERENCES merchant_orders (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gift_card_transactions_card_idx ON gift_card_transactions (gift_card_id, created_at);
CREATE INDEX IF NOT EXISTS gift_card_transactions_order_idx ON gift_card_transactions (org_id, order_id);
ALTER TABLE gift_card_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE gift_card_transactions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON gift_card_transactions;
CREATE POLICY org_isolation ON gift_card_transactions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON gift_card_transactions TO commerce_app;
DROP TRIGGER IF EXISTS prevent_gift_card_transaction_change ON gift_card_transactions;
CREATE TRIGGER prevent_gift_card_transaction_change BEFORE UPDATE OR DELETE ON gift_card_transactions
  FOR EACH ROW EXECUTE FUNCTION prevent_event_change();

CREATE TABLE IF NOT EXISTS store_credit_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  customer_id UUID NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('grant', 'spend', 'expire', 'adjust')),
  amount_minor BIGINT NOT NULL,
  balance_after BIGINT NOT NULL CHECK (balance_after >= 0),
  reason TEXT,
  source TEXT NOT NULL CHECK (source IN ('return', 'loyalty', 'manual')),
  source_ref TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS store_credit_ledger_customer_idx ON store_credit_ledger (org_id, store_id, customer_id, created_at DESC);
ALTER TABLE store_credit_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_credit_ledger FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON store_credit_ledger;
CREATE POLICY org_isolation ON store_credit_ledger FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON store_credit_ledger TO commerce_app;
DROP TRIGGER IF EXISTS prevent_store_credit_ledger_change ON store_credit_ledger;
CREATE TRIGGER prevent_store_credit_ledger_change BEFORE UPDATE OR DELETE ON store_credit_ledger
  FOR EACH ROW EXECUTE FUNCTION prevent_event_change();

CREATE TABLE IF NOT EXISTS referrals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  referrer_customer_id UUID NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  code TEXT NOT NULL CHECK (code ~ '^[a-z0-9][a-z0-9-]{2,31}$'),
  referee_customer_id UUID REFERENCES customers (id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'rewarded', 'expired')),
  referrer_reward_points INTEGER NOT NULL DEFAULT 0 CHECK (referrer_reward_points >= 0),
  referee_reward_points INTEGER NOT NULL DEFAULT 0 CHECK (referee_reward_points >= 0),
  rewarded_order_id UUID REFERENCES merchant_orders (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, code)
);
CREATE INDEX IF NOT EXISTS referrals_referrer_idx ON referrals (org_id, store_id, referrer_customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS referrals_referee_idx ON referrals (org_id, referee_customer_id);
ALTER TABLE referrals ENABLE ROW LEVEL SECURITY;
ALTER TABLE referrals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON referrals;
CREATE POLICY org_isolation ON referrals FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON referrals TO commerce_app;

CREATE TABLE IF NOT EXISTS visual_search_queries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  color_histogram JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(color_histogram) = 'object'),
  phash TEXT,
  top_matches JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(top_matches) = 'array'),
  result_count INTEGER NOT NULL DEFAULT 0 CHECK (result_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS visual_search_queries_org_idx ON visual_search_queries (org_id, store_id, created_at DESC);
ALTER TABLE visual_search_queries ENABLE ROW LEVEL SECURITY;
ALTER TABLE visual_search_queries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON visual_search_queries;
CREATE POLICY org_isolation ON visual_search_queries FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON visual_search_queries TO commerce_app;

CREATE TABLE IF NOT EXISTS retention_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('cart_abandoned', 'cart_recovered', 'winback_sent', 'replenishment_sent')),
  customer_id UUID REFERENCES customers (id) ON DELETE SET NULL,
  cart_id UUID REFERENCES carts (id) ON DELETE SET NULL,
  order_id UUID REFERENCES merchant_orders (id) ON DELETE SET NULL,
  channel TEXT CHECK (channel IS NULL OR channel IN ('email', 'sms', 'whatsapp')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS retention_events_org_idx ON retention_events (org_id, store_id, kind, created_at DESC);
CREATE INDEX IF NOT EXISTS retention_events_customer_idx ON retention_events (org_id, customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS retention_events_cart_idx ON retention_events (org_id, cart_id);
ALTER TABLE retention_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE retention_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON retention_events;
CREATE POLICY org_isolation ON retention_events FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON retention_events TO commerce_app;

CREATE TABLE IF NOT EXISTS size_fit_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  customer_id UUID NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  brand_id UUID REFERENCES brands (id) ON DELETE SET NULL,
  kept_size TEXT,
  kept_count INTEGER NOT NULL DEFAULT 0 CHECK (kept_count >= 0),
  returned_count INTEGER NOT NULL DEFAULT 0 CHECK (returned_count >= 0),
  last_kept_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, customer_id, brand_id)
);
CREATE INDEX IF NOT EXISTS size_fit_profiles_customer_idx ON size_fit_profiles (org_id, store_id, customer_id);
ALTER TABLE size_fit_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE size_fit_profiles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON size_fit_profiles;
CREATE POLICY org_isolation ON size_fit_profiles FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON size_fit_profiles TO commerce_app;

CREATE TABLE IF NOT EXISTS size_exchanges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  original_order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  original_return_request_id UUID NOT NULL REFERENCES return_requests (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  from_variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  to_variant_id UUID REFERENCES product_variants (id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'fulfilled', 'cancelled')),
  price_difference_minor BIGINT NOT NULL DEFAULT 0,
  refund_id UUID REFERENCES refunds (id) ON DELETE SET NULL,
  new_order_id UUID REFERENCES merchant_orders (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS size_exchanges_org_idx ON size_exchanges (org_id, store_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS size_exchanges_order_idx ON size_exchanges (org_id, original_order_id);
CREATE INDEX IF NOT EXISTS size_exchanges_return_idx ON size_exchanges (org_id, original_return_request_id);
ALTER TABLE size_exchanges ENABLE ROW LEVEL SECURITY;
ALTER TABLE size_exchanges FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON size_exchanges;
CREATE POLICY org_isolation ON size_exchanges FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON size_exchanges TO commerce_app;

CREATE TABLE IF NOT EXISTS creators (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  customer_id UUID REFERENCES customers (id) ON DELETE SET NULL,
  display_name TEXT NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 200),
  channels JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(channels) = 'array'),
  affiliate_ref TEXT,
  payout_method_ref TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, affiliate_ref)
);
CREATE INDEX IF NOT EXISTS creators_org_idx ON creators (org_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS creators_customer_idx ON creators (org_id, customer_id);
ALTER TABLE creators ENABLE ROW LEVEL SECURITY;
ALTER TABLE creators FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON creators;
CREATE POLICY org_isolation ON creators FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON creators TO commerce_app;

CREATE TABLE IF NOT EXISTS creator_content (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  creator_id UUID NOT NULL REFERENCES creators (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'photo')),
  body TEXT,
  media_url TEXT,
  rights_status TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'rejected')),
  reviewed_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS creator_content_product_idx ON creator_content (org_id, product_id, status);
CREATE INDEX IF NOT EXISTS creator_content_creator_idx ON creator_content (org_id, creator_id, created_at DESC);
ALTER TABLE creator_content ENABLE ROW LEVEL SECURITY;
ALTER TABLE creator_content FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON creator_content;
CREATE POLICY org_isolation ON creator_content FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON creator_content TO commerce_app;

CREATE TABLE IF NOT EXISTS creator_payout_statements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  creator_id UUID NOT NULL REFERENCES creators (id) ON DELETE CASCADE,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'issued', 'paid')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (period_end >= period_start),
  UNIQUE (org_id, creator_id, period_start, period_end)
);
CREATE INDEX IF NOT EXISTS creator_payout_statements_creator_idx ON creator_payout_statements (org_id, creator_id, period_start);
ALTER TABLE creator_payout_statements ENABLE ROW LEVEL SECURITY;
ALTER TABLE creator_payout_statements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON creator_payout_statements;
CREATE POLICY org_isolation ON creator_payout_statements FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON creator_payout_statements TO commerce_app;

CREATE TABLE IF NOT EXISTS agentic_protocols (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  protocol TEXT NOT NULL CHECK (protocol IN ('ap2', 'a2a', 'mcp')),
  enabled BOOLEAN NOT NULL DEFAULT true,
  config JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config) = 'object'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id, protocol)
);
CREATE INDEX IF NOT EXISTS agentic_protocols_org_idx ON agentic_protocols (org_id, store_id, protocol);
ALTER TABLE agentic_protocols ENABLE ROW LEVEL SECURITY;
ALTER TABLE agentic_protocols FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON agentic_protocols;
CREATE POLICY org_isolation ON agentic_protocols FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON agentic_protocols TO commerce_app;

CREATE TABLE IF NOT EXISTS agentic_protocol_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  protocol TEXT NOT NULL CHECK (protocol IN ('ap2', 'a2a', 'mcp')),
  agent_session_id UUID NOT NULL REFERENCES agentic_agent_sessions (id) ON DELETE CASCADE,
  task_id TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'failed')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agentic_protocol_sessions_org_idx ON agentic_protocol_sessions (org_id, store_id, protocol, status, created_at DESC);
CREATE INDEX IF NOT EXISTS agentic_protocol_sessions_agent_idx ON agentic_protocol_sessions (org_id, agent_session_id);
ALTER TABLE agentic_protocol_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE agentic_protocol_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON agentic_protocol_sessions;
CREATE POLICY org_isolation ON agentic_protocol_sessions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON agentic_protocol_sessions TO commerce_app;

CREATE TABLE IF NOT EXISTS agentic_protocol_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  protocol TEXT NOT NULL CHECK (protocol IN ('ap2', 'a2a', 'mcp')),
  session_id UUID REFERENCES agentic_protocol_sessions (id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agentic_protocol_events_org_idx ON agentic_protocol_events (org_id, store_id, protocol, created_at DESC);
CREATE INDEX IF NOT EXISTS agentic_protocol_events_session_idx ON agentic_protocol_events (org_id, session_id, created_at);
ALTER TABLE agentic_protocol_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE agentic_protocol_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON agentic_protocol_events;
CREATE POLICY org_isolation ON agentic_protocol_events FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON agentic_protocol_events TO commerce_app;
DROP TRIGGER IF EXISTS prevent_agentic_protocol_event_change ON agentic_protocol_events;
CREATE TRIGGER prevent_agentic_protocol_event_change BEFORE UPDATE OR DELETE ON agentic_protocol_events
  FOR EACH ROW EXECUTE FUNCTION prevent_event_change();

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('loyalty_programs', NULL, 'draft'),
  ('loyalty_programs', 'draft', 'active'),
  ('loyalty_programs', 'active', 'paused'),
  ('loyalty_programs', 'paused', 'active'),
  ('loyalty_programs', 'active', 'archived'),
  ('gift_cards', NULL, 'active'),
  ('gift_cards', 'active', 'redeemed'),
  ('gift_cards', 'active', 'expired'),
  ('gift_cards', 'active', 'voided'),
  ('size_exchanges', NULL, 'requested'),
  ('size_exchanges', 'requested', 'approved'),
  ('size_exchanges', 'requested', 'cancelled'),
  ('size_exchanges', 'approved', 'fulfilled'),
  ('size_exchanges', 'approved', 'cancelled'),
  ('creator_content', NULL, 'draft'),
  ('creator_content', 'draft', 'approved'),
  ('creator_content', 'draft', 'rejected')
ON CONFLICT DO NOTHING;

-- Wave 0063 fix: widen CHECKs for the new retention scheduler jobs + workflow
-- triggers. The JS registry (scheduler.mjs SCHEDULER_JOBS, ai-workflows.mjs
-- WORKFLOW_TRIGGERS) already lists them; without the widened CHECKs
-- ensureSchedulerJobs throws and runScheduler fails for ALL jobs.
ALTER TABLE scheduler_runs DROP CONSTRAINT IF EXISTS scheduler_runs_job_check;
ALTER TABLE scheduler_runs ADD CONSTRAINT scheduler_runs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind'));
ALTER TABLE scheduler_jobs DROP CONSTRAINT IF EXISTS scheduler_jobs_job_check;
ALTER TABLE scheduler_jobs ADD CONSTRAINT scheduler_jobs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind'));
ALTER TABLE ai_workflows DROP CONSTRAINT IF EXISTS ai_workflows_trigger_check;
ALTER TABLE ai_workflows ADD CONSTRAINT ai_workflows_trigger_check
  CHECK (trigger IN ('order_placed', 'refund_spike', 'roas_drop', 'opportunity_found', 'risk_high', 'schedule_daily', 'churn', 'abandoned_cart'));
