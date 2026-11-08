-- 0058_agentic_commerce.sql — AI-to-AI Commerce (UCP + ACP).
--
-- - agentic_gateway_configs: per-store gateway switch + signing key
--   ref. UCP and ACP are enabled per store, never globally; the
--   signing key is a vault:// ref only — the secret itself is never
--   stored in the database, and a webhook is never signed without it
--   (fail-closed).
-- - agentic_agent_sessions: one row per AI agent that talks to the
--   store. Channel ucp (Google) or acp (OpenAI). Identity is the
--   agent's profile URL (UCP-Agent header) or agent id (ACP) —
--   recorded, never trusted as an owner. A session is authorized
--   only with an explicit customer consent; an agent never gets
--   owner rights, and no agent checkout bypasses the margin floor,
--   tax or fraud rules.
-- - agentic_checkout_sessions: ACP's five endpoints (create /
--   update / retrieve / complete / cancel) over the existing
--   server-side checkout. Lines are validated against real variants
--   at creation (active, priced, at or above the margin floor) and
--   re-priced authoritatively at completion through priceCheckout;
--   the session stores an estimate, the order carries the truth.
--   Payment is a delegated token only — verified, single-use,
--   scoped to one merchant and one max amount, short-lived. A raw
--   card through the agent is refused outright.
-- - agentic_delegated_tokens: the token itself is never stored —
--   only its sha256 hash. One merchant, one max amount, one short
--   window, single use.
-- - agentic_order_webhooks: signed order webhooks. The payload is
--   HMAC-SHA256 signed with the gateway signing secret; the row is
--   recorded pending, delivered by POST to the agent's delivery URL
--   when one is configured (sent/failed by HTTP status), and the
--   agent acknowledges receipt explicitly. No delivery URL means
--   the webhook stays pending with the reason — never fake-sent.
-- - agentic_discovery_events: append-only AI discovery analytics —
--   profile/feed/catalog fetches, checkout starts/completions,
--   orders — split by AI channel. Agent sessions are counted, never
--   attributed without evidence (an event with no agent identity
--   is anonymous traffic, not an agent order).
--
-- Machine rows: 22 (agent_sessions 7, checkout_sessions 6,
-- delegated_tokens 4, order_webhooks 5). State total 448 -> 470.

CREATE TABLE IF NOT EXISTS agentic_gateway_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  ucp_enabled BOOLEAN NOT NULL DEFAULT false,
  acp_enabled BOOLEAN NOT NULL DEFAULT false,
  signing_key_ref TEXT CHECK (signing_key_ref IS NULL OR signing_key_ref LIKE 'vault://%'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, store_id)
);
CREATE INDEX IF NOT EXISTS agentic_gateway_configs_store_idx ON agentic_gateway_configs (store_id);
ALTER TABLE agentic_gateway_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE agentic_gateway_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON agentic_gateway_configs;
CREATE POLICY org_isolation ON agentic_gateway_configs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON agentic_gateway_configs TO commerce_app;

CREATE TABLE IF NOT EXISTS agentic_agent_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('ucp', 'acp')),
  agent_id TEXT CHECK (char_length(btrim(agent_id)) BETWEEN 1 AND 500),
  agent_profile_url TEXT CHECK (agent_profile_url IS NULL OR agent_profile_url LIKE 'https://%'),
  delivery_url TEXT CHECK (delivery_url IS NULL OR delivery_url LIKE 'https://%'),
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'authorized', 'completed', 'cancelled', 'expired')),
  customer_id UUID REFERENCES customers (id) ON DELETE SET NULL,
  consent JSONB CHECK (consent IS NULL OR jsonb_typeof(consent) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (channel = 'acp' OR agent_profile_url IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS agentic_agent_sessions_store_idx ON agentic_agent_sessions (store_id, status);
ALTER TABLE agentic_agent_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE agentic_agent_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON agentic_agent_sessions;
CREATE POLICY org_isolation ON agentic_agent_sessions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON agentic_agent_sessions TO commerce_app;

CREATE TABLE IF NOT EXISTS agentic_checkout_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  agent_session_id UUID NOT NULL REFERENCES agentic_agent_sessions (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'completed', 'cancelled', 'expired')),
  currency CHAR(3) NOT NULL,
  country CHAR(2) NOT NULL,
  lines JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(lines) = 'array'),
  subtotal_minor INTEGER NOT NULL DEFAULT 0 CHECK (subtotal_minor >= 0),
  freight_minor INTEGER NOT NULL DEFAULT 0 CHECK (freight_minor >= 0),
  tax_minor INTEGER NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  total_minor INTEGER NOT NULL DEFAULT 0 CHECK (total_minor >= 0),
  order_id UUID REFERENCES merchant_orders (id) ON DELETE SET NULL,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agentic_checkout_sessions_agent_idx ON agentic_checkout_sessions (agent_session_id, status);
ALTER TABLE agentic_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE agentic_checkout_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON agentic_checkout_sessions;
CREATE POLICY org_isolation ON agentic_checkout_sessions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON agentic_checkout_sessions TO commerce_app;

CREATE TABLE IF NOT EXISTS agentic_delegated_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL CHECK (provider IN ('test')),
  max_amount_minor INTEGER NOT NULL CHECK (max_amount_minor > 0),
  currency CHAR(3) NOT NULL,
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'used', 'expired', 'revoked')),
  used_order_id UUID REFERENCES merchant_orders (id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agentic_delegated_tokens_org_idx ON agentic_delegated_tokens (org_id, status);
ALTER TABLE agentic_delegated_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE agentic_delegated_tokens FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON agentic_delegated_tokens;
CREATE POLICY org_isolation ON agentic_delegated_tokens FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON agentic_delegated_tokens TO commerce_app;

CREATE TABLE IF NOT EXISTS agentic_order_webhooks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  agent_session_id UUID REFERENCES agentic_agent_sessions (id) ON DELETE SET NULL,
  event TEXT NOT NULL CHECK (event IN ('order.created', 'order.paid', 'order.cancelled')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  signature TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'acknowledged')),
  delivery_url TEXT,
  delivery_status INTEGER,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agentic_order_webhooks_order_idx ON agentic_order_webhooks (order_id, status);
ALTER TABLE agentic_order_webhooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE agentic_order_webhooks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON agentic_order_webhooks;
CREATE POLICY org_isolation ON agentic_order_webhooks FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON agentic_order_webhooks TO commerce_app;

CREATE TABLE IF NOT EXISTS agentic_discovery_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('ucp', 'acp', 'anonymous')),
  agent_id TEXT,
  event TEXT NOT NULL CHECK (event IN ('profile_fetch', 'feed_fetch', 'catalog_query', 'checkout_started', 'checkout_completed', 'order_placed')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agentic_discovery_events_store_idx ON agentic_discovery_events (store_id, created_at DESC);
ALTER TABLE agentic_discovery_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE agentic_discovery_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON agentic_discovery_events;
CREATE POLICY org_isolation ON agentic_discovery_events FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON agentic_discovery_events TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('agentic_agent_sessions', NULL, 'created'),
  ('agentic_agent_sessions', 'created', 'authorized'),
  ('agentic_agent_sessions', 'created', 'cancelled'),
  ('agentic_agent_sessions', 'created', 'expired'),
  ('agentic_agent_sessions', 'authorized', 'completed'),
  ('agentic_agent_sessions', 'authorized', 'cancelled'),
  ('agentic_agent_sessions', 'authorized', 'expired'),
  ('agentic_checkout_sessions', NULL, 'draft'),
  ('agentic_checkout_sessions', 'draft', 'active'),
  ('agentic_checkout_sessions', 'draft', 'cancelled'),
  ('agentic_checkout_sessions', 'active', 'completed'),
  ('agentic_checkout_sessions', 'active', 'cancelled'),
  ('agentic_checkout_sessions', 'active', 'expired'),
  ('agentic_delegated_tokens', NULL, 'issued'),
  ('agentic_delegated_tokens', 'issued', 'used'),
  ('agentic_delegated_tokens', 'issued', 'expired'),
  ('agentic_delegated_tokens', 'issued', 'revoked'),
  ('agentic_order_webhooks', NULL, 'pending'),
  ('agentic_order_webhooks', 'pending', 'sent'),
  ('agentic_order_webhooks', 'pending', 'failed'),
  ('agentic_order_webhooks', 'sent', 'acknowledged'),
  ('agentic_order_webhooks', 'failed', 'sent')
ON CONFLICT DO NOTHING;
