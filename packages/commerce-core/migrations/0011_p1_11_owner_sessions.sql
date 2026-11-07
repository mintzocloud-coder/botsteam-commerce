-- P1-11 migration: owner sessions (the API's owner auth).
-- Authority for DDL + RLS. packages/commerce-core/src/schema.mjs is the
-- typed mirror; apps/api/src/api.test.mjs asserts the contract.
--
-- Same pattern as customer_sessions (P1-07), because the API must
-- resolve an owner token BEFORE it knows the org (the token IS the
-- credential that discovers the org):
--   * org_id denormalized on the session row; a trigger pins
--     session org = member org.
--   * RLS ENABLED but deliberately NOT forced: the SECURITY
--     DEFINER resolver needs the owner bypass (FORCE would make
--     even the owner subject to RLS). The app role is still fully
--     RLS-enforced.
--   * Sessions are created with a future expiry (BEFORE INSERT
--     trigger); revocation is DELETE. Tokens are SHA-256 hashes only.
--
-- Boundary (P1-11): the API accepts customer sessions and owner
-- sessions as Bearer tokens. The anonymous cart token
-- (carts.session_token_hash, P1-03) is NOT accepted by the API in
-- v1 — carts are created and managed under a customer or owner
-- session. Cart-token auth arrives with the storefront service
-- (P2), which needs a resolver design the forced carts table
-- cannot support today (FORCE RLS blocks even a SECURITY DEFINER
-- owner). The cart row still gets a server-generated token hash
-- at creation; the API simply does not return or accept it yet.

-- ---- owner_sessions ----
CREATE TABLE IF NOT EXISTS owner_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  member_id UUID NOT NULL REFERENCES organization_members (id) ON DELETE CASCADE,
  session_token_hash TEXT NOT NULL UNIQUE CHECK (session_token_hash ~ '^[0-9a-f]{64}$'),
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS owner_sessions_member_id_idx ON owner_sessions (member_id);
CREATE INDEX IF NOT EXISTS owner_sessions_token_hash_idx ON owner_sessions (session_token_hash);

CREATE OR REPLACE FUNCTION check_owner_session_org() RETURNS trigger AS $$
DECLARE
  member_org UUID;
  prev_org TEXT := current_setting('app.org_id', true);
  member_found BOOLEAN;
BEGIN
  -- The lookup reads organization_members, whose RLS policy needs
  -- app.org_id — but this trigger also fires on UPDATEs issued
  -- without any org context (admin sweeps, expiry jobs), where the
  -- lookup would find nothing and raise a false mismatch. So the
  -- trigger sets the org from the row itself, checks, and restores
  -- the caller's context. (SECURITY DEFINER would NOT fix this:
  -- RLS still applies to the function owner. And a mismatch raises
  -- anyway, aborting the transaction, so the restore only matters
  -- on the success path.)
  PERFORM set_config('app.org_id', NEW.org_id::text, true);
  SELECT org_id INTO member_org FROM organization_members WHERE id = NEW.member_id;
  member_found := FOUND;
  PERFORM set_config('app.org_id', prev_org, true);
  IF NOT member_found OR member_org <> NEW.org_id THEN
    RAISE EXCEPTION 'owner session org must match the member org';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- Same fix for the customer-session trigger from P1-07, which had
-- the identical flaw (an org-less UPDATE could never pass it).
CREATE OR REPLACE FUNCTION check_session_org() RETURNS trigger AS $$
DECLARE
  cust_org UUID;
  prev_org TEXT := current_setting('app.org_id', true);
  customer_found BOOLEAN;
BEGIN
  PERFORM set_config('app.org_id', NEW.org_id::text, true);
  SELECT org_id INTO cust_org FROM customers WHERE id = NEW.customer_id;
  customer_found := FOUND;
  PERFORM set_config('app.org_id', prev_org, true);
  IF NOT customer_found OR cust_org <> NEW.org_id THEN
    RAISE EXCEPTION 'customer session org must match the customer org';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS check_owner_session_org ON owner_sessions;
CREATE TRIGGER check_owner_session_org BEFORE INSERT OR UPDATE ON owner_sessions
  FOR EACH ROW EXECUTE FUNCTION check_owner_session_org();

CREATE OR REPLACE FUNCTION check_owner_session_expiry() RETURNS trigger AS $$
BEGIN
  IF NEW.expires_at <= now() THEN
    RAISE EXCEPTION 'owner session must be created with a future expiry';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS check_owner_session_expiry ON owner_sessions;
CREATE TRIGGER check_owner_session_expiry BEFORE INSERT ON owner_sessions
  FOR EACH ROW EXECUTE FUNCTION check_owner_session_expiry();

-- SECURITY DEFINER on purpose: the API calls this BEFORE it knows
-- the org. It reads ONLY owner_sessions (denormalized org_id).
CREATE OR REPLACE FUNCTION resolve_owner_session(p_token_hash TEXT)
RETURNS TABLE (member_id UUID, org_id UUID) AS $$
  SELECT member_id, org_id FROM owner_sessions
  WHERE session_token_hash = p_token_hash AND expires_at > now();
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public;

-- ---- row-level security (ENABLED, deliberately NOT forced — see header) ----
ALTER TABLE owner_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_isolation ON owner_sessions;
CREATE POLICY org_isolation ON owner_sessions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

GRANT USAGE ON SCHEMA public TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON owner_sessions TO commerce_app;
