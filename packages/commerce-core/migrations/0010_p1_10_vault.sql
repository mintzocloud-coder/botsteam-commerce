-- P1-10 migration: provider vault refs + error mapping.
-- Authority for DDL + RLS. packages/commerce-core/src/schema.mjs is the
-- typed mirror; src/vault.test.mjs asserts they match (drift test).
--
-- Secrets NEVER live in this database. A provider credential row
-- holds only a REFERENCE into the vault (Secret Manager / KMS,
-- resolved by the runtime at call time in P2) plus metadata about
-- it. The fence is structural, not a promise:
--   * vault_ref must start with 'vault://' (CHECK). A raw key, a
--     token, a password cannot even be inserted — the shape is wrong.
--   * No column exists that could hold a secret. There is nowhere
--     to put one by accident.
--   * A supplier credential MUST name its supplier row; a non-
--     supplier credential MUST NOT (CHECK on provider_type).
-- Revoking is a status change (active -> revoked | expired) through
-- the table-driven machine; a revoked credential stays in the table
-- as history. rotate = insert a new row + revoke the old one.
--
-- Error mapping turns every provider's raw error code into one of
-- four categories (the F-2.4 taxonomy from the Amazon Seller audit):
--   retryable       — safe to retry after retry_after_seconds.
--   rejected        — the request itself is wrong; retrying the
--                     same call will fail the same way.
--   uncertain_write — the call may or may not have gone through;
--                     NEVER auto-retry a write without an
--                     idempotency key; reconcile first.
--   blocked         — account/auth/policy gate; stop and escalate.
-- An unmapped provider/code maps to 'blocked' (fail-closed: never
-- retry blindly, never treat an unknown error as rejected).
-- provider_error_map is GLOBAL config (no org, no RLS — like
-- fx_rates and state_transitions). The app role gets SELECT only:
-- the map is curated data, changed by migration, not at runtime.
--
-- SEED HONESTY: the 14 seeded rows are a starter set from public
-- knowledge of CJ/Razorpay/Stripe error shapes. They are NOT
-- verified against live provider docs — each row must be checked
-- against the provider's official error reference at integration
-- time (P2) before it governs a real call.

-- ---- provider_credentials ----
CREATE TABLE IF NOT EXISTS provider_credentials (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  supplier_id UUID REFERENCES suppliers (id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (length(provider) > 0),
  provider_type TEXT NOT NULL CHECK (provider_type IN ('supplier', 'psp', 'ai', 'media', 'email', 'sms', 'ads')),
  vault_ref TEXT NOT NULL CHECK (vault_ref LIKE 'vault://%' AND length(vault_ref) <= 500),
  label TEXT,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
  last_rotated_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revoked_by UUID REFERENCES organization_members (id) ON DELETE SET NULL,
  created_by UUID REFERENCES organization_members (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((provider_type = 'supplier') = (supplier_id IS NOT NULL)),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  CHECK ((status <> 'revoked') OR (revoked_at IS NOT NULL)),
  UNIQUE (org_id, provider, provider_type, environment)
);
CREATE INDEX IF NOT EXISTS provider_credentials_org_id_idx ON provider_credentials (org_id);
CREATE INDEX IF NOT EXISTS provider_credentials_supplier_id_idx ON provider_credentials (supplier_id);

-- ---- provider_error_map (global, no RLS) ----
CREATE TABLE IF NOT EXISTS provider_error_map (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL CHECK (length(provider) > 0),
  provider_code TEXT NOT NULL CHECK (length(provider_code) > 0),
  category TEXT NOT NULL CHECK (category IN ('retryable', 'rejected', 'uncertain_write', 'blocked')),
  retry_after_seconds INTEGER CHECK (retry_after_seconds IS NULL OR retry_after_seconds >= 0),
  message_template TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_code)
);
CREATE INDEX IF NOT EXISTS provider_error_map_provider_idx ON provider_error_map (provider);

-- Credential status machine: active -> revoked | expired.
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('provider_credentials', 'active', 'revoked'),
  ('provider_credentials', 'active', 'expired')
ON CONFLICT DO NOTHING;

-- Starter seed (UNVERIFIED against live provider docs — see header).
INSERT INTO provider_error_map (provider, provider_code, category, retry_after_seconds, message_template) VALUES
  ('cj', 'RATE_LIMIT', 'retryable', 60, 'CJ rate limit hit — retry after a minute.'),
  ('cj', 'UNAUTHORIZED', 'blocked', NULL, 'CJ credentials rejected — check the vault reference and re-authorize.'),
  ('cj', 'INVALID_API_KEY', 'blocked', NULL, 'CJ API key invalid — rotate the credential.'),
  ('cj', 'OUT_OF_STOCK', 'rejected', NULL, 'CJ reports the item out of stock — do not retry the same order.'),
  ('cj', 'TIMEOUT', 'uncertain_write', NULL, 'CJ call timed out — reconcile before retrying; the order may exist.'),
  ('razorpay', 'BAD_REQUEST_ERROR', 'rejected', NULL, 'Razorpay rejected the request — fix the payload, do not retry as-is.'),
  ('razorpay', 'GATEWAY_ERROR', 'retryable', 30, 'Razorpay gateway error — retry after 30 seconds.'),
  ('razorpay', 'SERVER_ERROR', 'retryable', 30, 'Razorpay server error — retry after 30 seconds.'),
  ('razorpay', 'RATE_LIMIT', 'retryable', 60, 'Razorpay rate limit hit — retry after a minute.'),
  ('stripe', 'rate_limit', 'retryable', 60, 'Stripe rate limit hit — retry after a minute.'),
  ('stripe', 'card_declined', 'rejected', NULL, 'Stripe declined the card — do not retry the same charge.'),
  ('stripe', 'authentication_required', 'blocked', NULL, 'Stripe needs authentication — escalate to the owner.'),
  ('stripe', 'api_connection_error', 'retryable', 30, 'Stripe connection failed — retry after 30 seconds.'),
  ('stripe', 'idempotency_key_in_use', 'uncertain_write', NULL, 'Stripe idempotency key already in use — reconcile before retrying.')
ON CONFLICT DO NOTHING;

-- ---- credential primitives ----
CREATE OR REPLACE FUNCTION revoke_provider_credential(p_credential_id UUID, p_member_id UUID) RETURNS VOID AS $$
BEGIN
  IF p_member_id IS NULL THEN
    RAISE EXCEPTION 'revoking a credential requires a member id';
  END IF;
  UPDATE provider_credentials SET status = 'revoked', revoked_at = now(), revoked_by = p_member_id, updated_at = now()
  WHERE id = p_credential_id AND status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'credential % is not active or does not exist', p_credential_id;
  END IF;
END;
$$ LANGUAGE plpgsql VOLATILE;

CREATE OR REPLACE FUNCTION expire_provider_credentials() RETURNS INTEGER AS $$
DECLARE
  expired_count INTEGER;
BEGIN
  WITH expired AS (
    UPDATE provider_credentials SET status = 'expired', updated_at = now()
    WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= now()
    RETURNING 1
  )
  SELECT COUNT(*) INTO expired_count FROM expired;
  RETURN expired_count;
END;
$$ LANGUAGE plpgsql VOLATILE;

-- ---- error mapping ----
CREATE OR REPLACE FUNCTION map_provider_error(p_provider TEXT, p_provider_code TEXT)
RETURNS TABLE (category TEXT, retry_after_seconds INTEGER, message_template TEXT) AS $$
  SELECT category, retry_after_seconds, message_template FROM provider_error_map
  WHERE provider = p_provider AND provider_code = p_provider_code AND is_active
  UNION ALL
  SELECT 'blocked'::TEXT, NULL::INTEGER, 'Unknown provider error — stopped, escalate to the owner.'::TEXT
  WHERE NOT EXISTS (
    SELECT 1 FROM provider_error_map
    WHERE provider = p_provider AND provider_code = p_provider_code AND is_active
  )
  LIMIT 1;
$$ LANGUAGE sql STABLE;

-- Credential status changes go through the table-driven machine.
DROP TRIGGER IF EXISTS enforce_state_transition ON provider_credentials;
CREATE TRIGGER enforce_state_transition BEFORE UPDATE OF status ON provider_credentials
  FOR EACH ROW EXECUTE FUNCTION enforce_state_transition();

-- ---- row-level security (FORCED on credentials; error map is global) ----
ALTER TABLE provider_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE provider_credentials FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_isolation ON provider_credentials;
CREATE POLICY org_isolation ON provider_credentials FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

GRANT USAGE ON SCHEMA public TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON provider_credentials TO commerce_app;
GRANT SELECT ON provider_error_map TO commerce_app;
