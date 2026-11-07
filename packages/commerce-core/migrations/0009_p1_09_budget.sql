-- P1-09 migration: budget reservation + kill switches.
-- Authority for DDL + RLS. packages/commerce-core/src/schema.mjs is the
-- typed mirror; src/budget.test.mjs asserts they match (drift test).
--
-- Money is held BEFORE it is spent. A reservation locks part of a
-- budget for one reference (one order, one purchase, one intent):
--   reserve -> held -> consumed (the money moved) or released /
--   expired (the money is free again).
-- The budget cap is the ceiling; unconfigured budget = no budget
-- row = reserve fails (there is nothing to reserve against).
-- Reservations are the ONLY way money leaves a budget in v1 — the
-- API never decrements a cap directly.
--
-- Kill switches are the emergency brake, INDEPENDENT of the AI:
-- a plain database flag the owner flips. While a switch is engaged
-- for a scope (or for 'all'), three things stop:
--   1. reserve_budget() raises ('kill switch active');
--   2. evaluate_policy() returns deny with reason 'kill switch
--      active: <scope>' — the pause beats any allow policy
--      (evaluate_policy is REPLACED here with the brake added;
--      functions are replaceable, tables are not);
--   3. the API layer checks is_kill_switch_active() before
--      checkout/order actions (P1-11).
-- Releasing a switch records who released it and when; a released
-- switch is history, never deleted. Only one active switch per
-- (org, scope) can exist at a time.
--
-- Period windows (UTC, from the reservation's created_at):
--   daily = since 00:00 UTC today; weekly = since Monday 00:00 UTC;
--   monthly = since the 1st 00:00 UTC; all_time = everything.
-- budget_available() returns cap minus held+consumed in the window.
-- A lowered cap can make it negative — the caller sees the overrun
-- instead of a clamped zero.
--
-- Reservation status uses the table-driven machine (P1-04):
--   held -> consumed | released | expired. Nothing else is legal.

-- ---- budgets ----
CREATE TABLE IF NOT EXISTS budgets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (length(scope) > 0),
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  currency CHAR(3) NOT NULL,
  period TEXT NOT NULL CHECK (period IN ('daily', 'weekly', 'monthly', 'all_time')),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, store_id, scope, currency, period)
);
CREATE INDEX IF NOT EXISTS budgets_org_id_idx ON budgets (org_id);

-- ---- budget_reservations ----
CREATE TABLE IF NOT EXISTS budget_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  budget_id UUID NOT NULL REFERENCES budgets (id) ON DELETE CASCADE,
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  reference_type TEXT NOT NULL,
  reference_id UUID NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL,
  status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'consumed', 'released', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (budget_id, reference_type, reference_id)
);
CREATE INDEX IF NOT EXISTS budget_reservations_budget_id_idx ON budget_reservations (budget_id);
CREATE INDEX IF NOT EXISTS budget_reservations_org_id_idx ON budget_reservations (org_id);

-- ---- kill_switches ----
CREATE TABLE IF NOT EXISTS kill_switches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (length(scope) > 0),
  reason TEXT NOT NULL,
  engaged_by UUID REFERENCES organization_members (id) ON DELETE SET NULL,
  engaged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at TIMESTAMPTZ,
  released_by UUID REFERENCES organization_members (id) ON DELETE SET NULL,
-- a released switch records WHO released it (released_by is
-- required whenever released_at is set). Engaging may be anonymous
-- (a system circuit-breaker can engage); restarting always needs a
-- named human. A released switch is history, never deleted.
  CHECK ((released_at IS NULL) = (released_by IS NULL))
);
CREATE INDEX IF NOT EXISTS kill_switches_org_id_idx ON kill_switches (org_id);
CREATE UNIQUE INDEX IF NOT EXISTS kill_switches_one_active_per_scope
  ON kill_switches (org_id, scope) WHERE released_at IS NULL;

-- Reservation status machine: held -> consumed | released | expired.
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('budget_reservations', 'held', 'consumed'),
  ('budget_reservations', 'held', 'released'),
  ('budget_reservations', 'held', 'expired')
ON CONFLICT DO NOTHING;

-- ---- kill switch primitives ----
CREATE OR REPLACE FUNCTION is_kill_switch_active(p_org_id UUID, p_scope TEXT) RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM kill_switches
    WHERE org_id = p_org_id AND released_at IS NULL AND scope IN (p_scope, 'all')
  );
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION engage_kill_switch(p_org_id UUID, p_scope TEXT, p_reason TEXT, p_member_id UUID)
RETURNS UUID AS $$
DECLARE
  switch_id UUID;
BEGIN
  INSERT INTO kill_switches (org_id, scope, reason, engaged_by)
  VALUES (p_org_id, p_scope, p_reason, p_member_id)
  RETURNING id INTO switch_id;
  RETURN switch_id;
END;
$$ LANGUAGE plpgsql VOLATILE;

CREATE OR REPLACE FUNCTION release_kill_switch(p_switch_id UUID, p_member_id UUID) RETURNS VOID AS $$
BEGIN
  IF p_member_id IS NULL THEN
    RAISE EXCEPTION 'releasing a kill switch requires a member id';
  END IF;
  UPDATE kill_switches SET released_at = now(), released_by = p_member_id
  WHERE id = p_switch_id AND released_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kill switch % is already released or does not exist', p_switch_id;
  END IF;
END;
$$ LANGUAGE plpgsql VOLATILE;

-- ---- budget primitives ----
CREATE OR REPLACE FUNCTION budget_available(p_budget_id UUID) RETURNS BIGINT AS $$
DECLARE
  cap BIGINT;
  spent BIGINT;
  period_kind TEXT;
BEGIN
  SELECT amount_minor, period INTO cap, period_kind FROM budgets WHERE id = p_budget_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'budget % does not exist', p_budget_id;
  END IF;
  SELECT COALESCE(SUM(amount_minor), 0) INTO spent FROM budget_reservations
  WHERE budget_id = p_budget_id AND status IN ('held', 'consumed')
    AND (period_kind = 'all_time'
      OR (period_kind = 'daily' AND created_at >= date_trunc('day', now()))
      OR (period_kind = 'weekly' AND created_at >= date_trunc('week', now()))
      OR (period_kind = 'monthly' AND created_at >= date_trunc('month', now())));
  RETURN cap - spent;
END;
$$ LANGUAGE plpgsql STABLE;

CREATE OR REPLACE FUNCTION reserve_budget(p_budget_id UUID, p_reference_type TEXT, p_reference_id UUID, p_amount_minor BIGINT, p_expires_at TIMESTAMPTZ)
RETURNS UUID AS $$
DECLARE
  b RECORD;
  available BIGINT;
  reservation_id UUID;
BEGIN
  IF p_amount_minor <= 0 THEN
    RAISE EXCEPTION 'reservation amount must be positive';
  END IF;
  SELECT * INTO b FROM budgets WHERE id = p_budget_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'budget % does not exist', p_budget_id;
  END IF;
  IF NOT b.is_active THEN
    RAISE EXCEPTION 'budget % is not active', p_budget_id;
  END IF;
  IF is_kill_switch_active(b.org_id, b.scope) THEN
    RAISE EXCEPTION 'kill switch active for scope %', b.scope;
  END IF;
  available := budget_available(p_budget_id);
  IF p_amount_minor > available THEN
    RAISE EXCEPTION 'insufficient budget: % available, % requested', available, p_amount_minor;
  END IF;
  INSERT INTO budget_reservations (budget_id, org_id, reference_type, reference_id, amount_minor, currency, expires_at)
  VALUES (p_budget_id, b.org_id, p_reference_type, p_reference_id, p_amount_minor, b.currency, p_expires_at)
  RETURNING id INTO reservation_id;
  RETURN reservation_id;
END;
$$ LANGUAGE plpgsql VOLATILE;

CREATE OR REPLACE FUNCTION consume_reservation(p_reservation_id UUID) RETURNS VOID AS $$
BEGIN
  UPDATE budget_reservations SET status = 'consumed', updated_at = now() WHERE id = p_reservation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reservation % does not exist', p_reservation_id;
  END IF;
END;
$$ LANGUAGE plpgsql VOLATILE;

CREATE OR REPLACE FUNCTION release_reservation(p_reservation_id UUID) RETURNS VOID AS $$
BEGIN
  UPDATE budget_reservations SET status = 'released', updated_at = now() WHERE id = p_reservation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reservation % does not exist', p_reservation_id;
  END IF;
END;
$$ LANGUAGE plpgsql VOLATILE;

CREATE OR REPLACE FUNCTION expire_reservations() RETURNS INTEGER AS $$
DECLARE
  expired_count INTEGER;
BEGIN
  WITH expired AS (
    UPDATE budget_reservations SET status = 'expired', updated_at = now()
    WHERE status = 'held' AND expires_at <= now()
    RETURNING 1
  )
  SELECT COUNT(*) INTO expired_count FROM expired;
  RETURN expired_count;
END;
$$ LANGUAGE plpgsql VOLATILE;

-- ---- evaluate_policy gains the kill-switch brake (0008 replacement) ----
CREATE OR REPLACE FUNCTION evaluate_policy(p_org_id UUID, p_action TEXT, p_context JSONB)
RETURNS TABLE (decision TEXT, policy_id UUID, reason TEXT) AS $$
DECLARE
  pol RECORD;
  active_scope TEXT;
BEGIN
  IF current_setting('app.org_id', true) IS DISTINCT FROM p_org_id::text THEN
    RAISE EXCEPTION 'evaluate_policy: app.org_id (%) does not match the evaluated org (%)', current_setting('app.org_id', true), p_org_id;
  END IF;
  -- The emergency brake beats any allow policy. Check the action's
  -- own scope first, then the global 'all' scope.
  SELECT scope INTO active_scope FROM kill_switches
  WHERE org_id = p_org_id AND released_at IS NULL AND scope IN (p_action, 'all')
  ORDER BY CASE WHEN scope = 'all' THEN 1 ELSE 0 END, engaged_at ASC
  LIMIT 1;
  IF active_scope IS NOT NULL THEN
    INSERT INTO policy_decisions (org_id, policy_id, action, context, decision, reason)
    VALUES (p_org_id, NULL, p_action, COALESCE(p_context, '{}'::jsonb), 'deny', 'kill switch active: ' || active_scope);
    RETURN QUERY SELECT 'deny'::TEXT, NULL::UUID, 'kill switch active: ' || active_scope;
    RETURN;
  END IF;
  FOR pol IN
    SELECT id, effect, conditions FROM policies
    WHERE org_id = p_org_id AND action = p_action AND is_active
      AND (valid_from IS NULL OR valid_from <= now())
      AND (valid_until IS NULL OR valid_until > now())
    ORDER BY priority ASC, created_at ASC, id ASC
  LOOP
    IF policy_condition_matches(pol.conditions, p_context) THEN
      INSERT INTO policy_decisions (org_id, policy_id, action, context, decision, reason)
      VALUES (p_org_id, pol.id, p_action, COALESCE(p_context, '{}'::jsonb), pol.effect, 'matched policy ' || pol.id::text);
      RETURN QUERY SELECT pol.effect, pol.id, 'matched policy ' || pol.id::text;
      RETURN;
    END IF;
  END LOOP;
  INSERT INTO policy_decisions (org_id, policy_id, action, context, decision, reason)
  VALUES (p_org_id, NULL, p_action, COALESCE(p_context, '{}'::jsonb), 'deny', 'no matching policy');
  RETURN QUERY SELECT 'deny'::TEXT, NULL::UUID, 'no matching policy'::TEXT;
END;
$$ LANGUAGE plpgsql VOLATILE;

-- Reservation status changes go through the table-driven machine.
DROP TRIGGER IF EXISTS enforce_state_transition ON budget_reservations;
CREATE TRIGGER enforce_state_transition BEFORE UPDATE OF status ON budget_reservations
  FOR EACH ROW EXECUTE FUNCTION enforce_state_transition();

-- ---- row-level security (FORCED, org_id is a direct column) ----
ALTER TABLE budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE budgets FORCE ROW LEVEL SECURITY;
ALTER TABLE budget_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE budget_reservations FORCE ROW LEVEL SECURITY;
ALTER TABLE kill_switches ENABLE ROW LEVEL SECURITY;
ALTER TABLE kill_switches FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_isolation ON budgets;
CREATE POLICY org_isolation ON budgets FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

DROP POLICY IF EXISTS org_isolation ON budget_reservations;
CREATE POLICY org_isolation ON budget_reservations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

DROP POLICY IF EXISTS org_isolation ON kill_switches;
CREATE POLICY org_isolation ON kill_switches FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

GRANT USAGE ON SCHEMA public TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON budgets, budget_reservations, kill_switches TO commerce_app;
