-- P1-07 migration: owner roles + customer session boundaries.
-- Authority for DDL + RLS. packages/commerce-core/src/schema.mjs is the
-- typed mirror; src/access.test.mjs asserts they match (drift test).
--
-- This item makes the customer link REAL: carts.customer_ref and
-- merchant_orders.customer_ref (opaque TEXT since P1-03/P1-04) become
-- customer_id UUID FKs to customers(id) ON DELETE SET NULL. Deleting a
-- customer anonymizes their carts/orders instead of deleting history.
-- (The migration runs on empty tables in this repo's flow — fresh DB
-- per test run, migrations in order — so the type change is safe.)
--
-- Authorization primitives (the API layer in P1-11 and the policy
-- engine in P1-08 call these; the DB is the source of truth):
-- * has_permission(member_id, permission) — true when the member's
--   organization_members.role is 'owner' (owners can do everything),
--   otherwise true only when a role assigned to the member grants the
--   permission. 'admin'/'member'/'viewer' get NO implicit permissions.
-- * resolve_customer_session(token_hash) — returns (customer_id,
--   org_id, store_id) for a live session, or no rows when the token
--   is unknown or expired. The API sets app.org_id from this result
--   and filters every query to that customer: a session can never see
--   another customer's carts, orders, or addresses.
-- * Revoking a customer session is DELETE on customer_sessions.
-- * Session tokens are stored as SHA-256 hashes only, never raw —
--   same rule as carts (P1-03).

-- ---- customers ----
CREATE TABLE IF NOT EXISTS customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  email TEXT NOT NULL CHECK (email LIKE '%@%'),
  name TEXT,
  phone TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, email)
);
CREATE INDEX IF NOT EXISTS customers_org_id_idx ON customers (org_id);

-- ---- customer_addresses ----
CREATE TABLE IF NOT EXISTS customer_addresses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  label TEXT,
  line1 TEXT NOT NULL,
  line2 TEXT,
  city TEXT NOT NULL,
  state TEXT,
  postal_code TEXT,
  country CHAR(2) NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customer_addresses_customer_id_idx ON customer_addresses (customer_id);
CREATE UNIQUE INDEX IF NOT EXISTS customer_addresses_one_default_per_customer
  ON customer_addresses (customer_id) WHERE is_default;

-- ---- customer_sessions ----
-- org_id is denormalized here ON PURPOSE: resolve_customer_session()
-- must read this table before any org context exists (the token IS the
-- credential), so it runs SECURITY DEFINER as the table owner. The
-- table is RLS-enabled but NOT FORCED: the owner bypass is what lets
-- the resolver work, while the app role (non-owner) is still fully
-- RLS-enforced. A trigger pins session org = customer org.
CREATE TABLE IF NOT EXISTS customer_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  customer_id UUID NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  session_token_hash TEXT NOT NULL UNIQUE CHECK (session_token_hash ~ '^[0-9a-f]{64}$'),
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customer_sessions_customer_id_idx ON customer_sessions (customer_id);
CREATE INDEX IF NOT EXISTS customer_sessions_token_hash_idx ON customer_sessions (session_token_hash);

-- A session must be created with a future expiry. This is a BEFORE
-- INSERT trigger (not a CHECK) on purpose: the expiry itself is
-- allowed to pass afterwards, and an UPDATE that moves expires_at
-- into the past (e.g. forced expiry) must not be blocked.
CREATE OR REPLACE FUNCTION check_session_expiry() RETURNS trigger AS $$
BEGIN
  IF NEW.expires_at <= now() THEN
    RAISE EXCEPTION 'customer session must be created with a future expiry';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS check_session_expiry ON customer_sessions;
CREATE TRIGGER check_session_expiry BEFORE INSERT ON customer_sessions
  FOR EACH ROW EXECUTE FUNCTION check_session_expiry();

CREATE OR REPLACE FUNCTION check_session_org() RETURNS trigger AS $$
DECLARE
  cust_org UUID;
BEGIN
  SELECT org_id INTO cust_org FROM customers WHERE id = NEW.customer_id;
  IF NOT FOUND OR cust_org <> NEW.org_id THEN
    RAISE EXCEPTION 'customer session org must match the customer org';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS check_session_org ON customer_sessions;
CREATE TRIGGER check_session_org BEFORE INSERT OR UPDATE ON customer_sessions
  FOR EACH ROW EXECUTE FUNCTION check_session_org();

-- ---- owner_roles / role_permissions / role_assignments ----
CREATE TABLE IF NOT EXISTS owner_roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);
CREATE INDEX IF NOT EXISTS owner_roles_org_id_idx ON owner_roles (org_id);

CREATE TABLE IF NOT EXISTS role_permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role_id UUID NOT NULL REFERENCES owner_roles (id) ON DELETE CASCADE,
  permission TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (role_id, permission)
);
CREATE INDEX IF NOT EXISTS role_permissions_role_id_idx ON role_permissions (role_id);

CREATE TABLE IF NOT EXISTS role_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role_id UUID NOT NULL REFERENCES owner_roles (id) ON DELETE CASCADE,
  member_id UUID NOT NULL REFERENCES organization_members (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (role_id, member_id)
);
CREATE INDEX IF NOT EXISTS role_assignments_member_id_idx ON role_assignments (member_id);

-- ---- customer link: opaque refs become real FKs ----
ALTER TABLE carts RENAME COLUMN customer_ref TO customer_id;
ALTER TABLE carts ALTER COLUMN customer_id TYPE UUID USING customer_id::uuid;
ALTER TABLE carts ADD CONSTRAINT carts_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE SET NULL;

ALTER TABLE merchant_orders RENAME COLUMN customer_ref TO customer_id;
ALTER TABLE merchant_orders ALTER COLUMN customer_id TYPE UUID USING customer_id::uuid;
ALTER TABLE merchant_orders ADD CONSTRAINT merchant_orders_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE SET NULL;

-- ---- authorization primitives ----
CREATE OR REPLACE FUNCTION has_permission(p_member_id UUID, p_permission TEXT) RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM organization_members m WHERE m.id = p_member_id AND m.role = 'owner'
  ) OR EXISTS (
    SELECT 1 FROM role_assignments ra
    JOIN role_permissions rp ON rp.role_id = ra.role_id
    WHERE ra.member_id = p_member_id AND rp.permission = p_permission
  );
$$ LANGUAGE sql STABLE;

-- SECURITY DEFINER on purpose: the API calls this BEFORE it knows the
-- org (the token hash IS the credential that discovers the org). It
-- reads ONLY customer_sessions, whose org_id is denormalized, and that
-- table is RLS-enabled but NOT forced — the owner bypass is what lets
-- the resolver work. The function returns only (customer_id, org_id,
-- store_id) for a valid 256-bit token hash — nothing else leaks.
CREATE OR REPLACE FUNCTION resolve_customer_session(p_token_hash TEXT)
RETURNS TABLE (customer_id UUID, org_id UUID, store_id UUID) AS $$
  SELECT customer_id, org_id, store_id FROM customer_sessions
  WHERE session_token_hash = p_token_hash AND expires_at > now();
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public;

-- ---- row-level security (FORCED) ----
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
ALTER TABLE customer_addresses ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_addresses FORCE ROW LEVEL SECURITY;
-- customer_sessions: ENABLED but deliberately NOT forced (see the
-- table comment — the SECURITY DEFINER resolver needs the owner
-- bypass; the app role is still fully RLS-enforced).
ALTER TABLE customer_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE owner_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE owner_roles FORCE ROW LEVEL SECURITY;
ALTER TABLE role_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE role_permissions FORCE ROW LEVEL SECURITY;
ALTER TABLE role_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE role_assignments FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_isolation ON customers;
CREATE POLICY org_isolation ON customers FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

DROP POLICY IF EXISTS org_isolation ON customer_addresses;
CREATE POLICY org_isolation ON customer_addresses FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM customers c WHERE c.id = customer_addresses.customer_id
      AND c.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM customers c WHERE c.id = customer_addresses.customer_id
      AND c.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON customer_sessions;
CREATE POLICY org_isolation ON customer_sessions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

DROP POLICY IF EXISTS org_isolation ON owner_roles;
CREATE POLICY org_isolation ON owner_roles FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

DROP POLICY IF EXISTS org_isolation ON role_permissions;
CREATE POLICY org_isolation ON role_permissions FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM owner_roles r WHERE r.id = role_permissions.role_id
      AND r.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM owner_roles r WHERE r.id = role_permissions.role_id
      AND r.org_id::text = current_setting('app.org_id', true)
  ));

DROP POLICY IF EXISTS org_isolation ON role_assignments;
CREATE POLICY org_isolation ON role_assignments FOR ALL TO PUBLIC
  USING (EXISTS (
    SELECT 1 FROM owner_roles r WHERE r.id = role_assignments.role_id
      AND r.org_id::text = current_setting('app.org_id', true)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM owner_roles r WHERE r.id = role_assignments.role_id
      AND r.org_id::text = current_setting('app.org_id', true)
  ));

GRANT USAGE ON SCHEMA public TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  customers, customer_addresses, customer_sessions,
  owner_roles, role_permissions, role_assignments
  TO commerce_app;
