-- P2-01 migration: multi-domain routing.
-- Authority for DDL + RLS. packages/commerce-core/src/schema.mjs is the
-- typed mirror; src/index.test.mjs (P1-01) asserts the columns match.
--
-- A storefront request arrives with only a Host header — no session,
-- no org context. The hostname IS what discovers the store. So the
-- resolver must read the domains table before any org exists, and
-- that forces two structural choices (both documented, both the
-- same pattern P1-07 used for customer_sessions):
--
--   1. domains is RLS-enabled but NO LONGER FORCED. A SECURITY
--      DEFINER resolver runs as the migration owner, and the owner
--      bypasses RLS only on a non-forced table. The app role
--      (commerce_app) is still fully RLS-enforced — its ordinary
--      queries are confined by the policy below.
--   2. org_id is DENORMALIZED onto domains and pinned by a trigger.
--      The resolver reads domains ONLY (never stores, which stays
--      FORCED — a SECURITY DEFINER function cannot read a forced
--      table without org context, owner or not). The trigger sets
--      NEW.org_id from the store on every INSERT/UPDATE, and it
--      reads stores in the CALLER's org context — so a domain can
--      only ever be created for a store the caller can see.
--      The column stays NULLABLE in the DDL so pre-existing rows
--      (if any) don't block the migration; the trigger guarantees
--      every row written after this migration carries an org.
--      (At migration time the table is empty in a fresh setup.)
--
-- Resolution rules (pinned by the storefront tests):
--   * Hostnames are normalized: lowercase, port stripped, one
--     trailing dot stripped. No www magic — www.shop.example.com
--     resolves only if it is registered (or a wildcard covers it).
--   * Exact match on a VERIFIED domain wins. Unverified domains
--     (verified_at NULL) never route.
--   * Else a single-level wildcard: a.example.com matches a
--     registered *.example.com, but a.b.example.com does not, and
--     the bare example.com does not.
--   * The function returns no rows when nothing matches — the
--     storefront answers 404 (never a default store).

-- ---- domains: denormalized org_id + trigger ----
ALTER TABLE domains ADD COLUMN IF NOT EXISTS org_id UUID REFERENCES organizations (id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS domains_org_id_idx ON domains (org_id);

CREATE OR REPLACE FUNCTION pin_domain_org() RETURNS trigger AS $$
BEGIN
  SELECT org_id INTO NEW.org_id FROM stores WHERE id = NEW.store_id;
  IF NEW.org_id IS NULL THEN
    RAISE EXCEPTION 'domain store must exist';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS pin_domain_org ON domains;
CREATE TRIGGER pin_domain_org BEFORE INSERT OR UPDATE ON domains
  FOR EACH ROW EXECUTE FUNCTION pin_domain_org();

-- ---- domains: RLS enabled, NOT forced (see header) ----
ALTER TABLE domains NO FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_isolation ON domains;
CREATE POLICY org_isolation ON domains FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

-- ---- the resolver ----
CREATE OR REPLACE FUNCTION resolve_store_by_domain(p_hostname TEXT)
RETURNS TABLE (store_id UUID, org_id UUID, domain_id UUID, hostname TEXT, is_primary BOOLEAN)
AS $$
DECLARE
  v_host TEXT := lower(btrim(COALESCE(p_hostname, '')));
BEGIN
  v_host := split_part(v_host, ':', 1);
  v_host := rtrim(v_host, '.');
  IF v_host = '' THEN
    RETURN;
  END IF;
  -- (1) exact match on a verified domain.
  RETURN QUERY
    SELECT d.store_id, d.org_id, d.id, d.hostname, d.is_primary
    FROM domains d
    WHERE d.hostname = v_host AND d.verified_at IS NOT NULL;
  IF FOUND THEN
    RETURN;
  END IF;
  -- (2) single-level wildcard: a.example.com -> *.example.com.
  IF strpos(v_host, '.') > 0 THEN
    RETURN QUERY
      SELECT d.store_id, d.org_id, d.id, d.hostname, d.is_primary
      FROM domains d
      WHERE d.hostname = '*.' || substr(v_host, strpos(v_host, '.') + 1)
        AND d.verified_at IS NOT NULL;
  END IF;
  RETURN;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = pg_catalog, public;

GRANT EXECUTE ON FUNCTION resolve_store_by_domain(TEXT) TO commerce_app;
