-- 0036_supplier_capabilities.sql — Phase 3 remainder: supplier adapter
-- framework + capability matrix (master plan §7.2/7.3/38).
--
-- A supplier adapter is NOT a supplier: it is the boundary to CJ /
-- Doba / Printful / ... / the test supplier. Every adapter
-- implements the same thirteen methods (§7.2); every method has a
-- capability, and NO method may be invoked unless its capability is
-- verified_sandbox or verified_live for the specific account,
-- country, currency and permission (§7.2 rule, §38.2). A provider
-- may support only a subset — partial support is the normal case,
-- never a failure to hide. An adapter may be read-only and still
-- drive sourcing; it must never be labelled full_auto_fulfillment.
--
-- supplier_capabilities is the capability matrix (§38.3): one row
-- per (org, supplier, capability). A missing row means unverified.
-- scope is the verified coverage: countries + currencies the
-- verification actually covered. proof is the evidence (sandbox
-- run id, docs URL, owner note) — never a credential.
--
-- New machine rows: 11 (state total 160 -> 171).

-- The P1-02 suppliers.adapter CHECK lists only the eight named
-- providers + custom_url. The test adapter needs its own code:
-- extend the CHECK (drop + re-add; 0002 is frozen once pushed, so
-- the change lives here).
ALTER TABLE suppliers DROP CONSTRAINT IF EXISTS suppliers_adapter_check;
ALTER TABLE suppliers ADD CONSTRAINT suppliers_adapter_check
  CHECK (adapter IN ('test', 'cj', 'doba', 'printful', 'printify', 'bigbuy', 'hypersku', 'eprolo', 'zendrop', 'custom_url'));

CREATE TABLE IF NOT EXISTS supplier_capabilities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  capability TEXT NOT NULL CHECK (capability IN (
    'health', 'search', 'product', 'variants', 'availability', 'freight_quote',
    'balance', 'create_order', 'pay_order', 'order_status', 'tracking',
    'cancel_order', 'open_dispute'
  )),
  status TEXT NOT NULL DEFAULT 'unverified' CHECK (status IN (
    'unverified', 'verified_sandbox', 'verified_live', 'unsupported', 'failed'
  )),
  scope JSONB NOT NULL DEFAULT '{"countries": [], "currencies": []}'::jsonb,
  proof TEXT,
  verified_at TIMESTAMPTZ,
  verified_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, supplier_id, capability)
);
CREATE INDEX IF NOT EXISTS supplier_capabilities_supplier_id_idx ON supplier_capabilities (supplier_id);
ALTER TABLE supplier_capabilities ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_capabilities FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON supplier_capabilities;
CREATE POLICY org_isolation ON supplier_capabilities FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON supplier_capabilities TO commerce_app;

-- Capability lifecycle: unverified is the starting state (a missing
-- row means the same). A capability can be verified in a sandbox,
-- then live; it can fail or turn out unsupported at any verified
-- stage; a failed or unsupported capability can be re-verified in
-- the sandbox when the provider gains it.
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('supplier_capabilities', NULL, 'unverified'),
  ('supplier_capabilities', 'unverified', 'verified_sandbox'),
  ('supplier_capabilities', 'unverified', 'unsupported'),
  ('supplier_capabilities', 'unverified', 'failed'),
  ('supplier_capabilities', 'verified_sandbox', 'verified_live'),
  ('supplier_capabilities', 'verified_sandbox', 'failed'),
  ('supplier_capabilities', 'verified_sandbox', 'unsupported'),
  ('supplier_capabilities', 'verified_live', 'failed'),
  ('supplier_capabilities', 'verified_live', 'unsupported'),
  ('supplier_capabilities', 'failed', 'verified_sandbox'),
  ('supplier_capabilities', 'unsupported', 'verified_sandbox')
ON CONFLICT DO NOTHING;
