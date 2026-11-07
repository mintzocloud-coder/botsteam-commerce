-- P1-08 migration: deterministic policy engine.
-- Authority for DDL + RLS. packages/commerce-core/src/schema.mjs is the
-- typed mirror; src/policy.test.mjs asserts they match (drift test).
--
-- Policies are DATA, not code. The AI CEO (and every other actor)
-- asks evaluate_policy() before acting; the engine answers from the
-- owner's policy rows and NOTHING else:
-- * Deterministic: same org + action + context => same decision.
--   No LLM, no randomness, no hidden state in the decision path.
--   The only time input is the policy validity window.
-- * First match wins, ordered by priority ASC (lower = earlier),
--   then created_at, then id (total order — no ties, ever).
-- * Fail-closed: when no policy matches, the decision is 'deny'
--   with reason 'no matching policy'. There is no implicit allow.
-- * Every evaluation is written to policy_decisions (append-only)
--   by the function itself — an action without a decision row did
--   not happen through the engine.
-- * The caller must have app.org_id set to the org being evaluated
--   (the API layer does this in P1-11). A mismatch RAISES — it is a
--   caller bug, and it must never be silently logged as the other
--   org's decision (RLS would block that write anyway) or silently
--   denied (a deny would look like a legitimate policy outcome).
--   RLS then confines both the policy read and the decision write to
--   that org.
--
-- Condition language (JSONB, evaluated by policy_condition_matches):
--   {"field": "amount_minor", "op": "<=", "value": 50000}
--   {"and": [cond, cond]}, {"or": [cond, cond]}, {"not": cond}
--   Ops: = != < <= > >= in not_in.
--   Known context fields (anything else never matches — fail-closed):
--     amount_minor (number), currency (string), store_id (string),
--     supplier_id (string), channel (string: web/chat/api),
--     actor_type (string: owner/ai_ceo/system).
--   Type rule: a numeric comparison only matches when BOTH sides are
--   JSON numbers; a string comparison only when both are strings.
--   'in'/'not_in' take a JSON array of numbers or strings.
--   A malformed condition (unknown op, unknown field, wrong types,
--   non-array 'and'/'or') evaluates to FALSE — the policy simply
--   does not match. The engine never raises on bad conditions.

-- ---- policies ----
CREATE TABLE IF NOT EXISTS policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  action TEXT NOT NULL CHECK (length(action) > 0),
  effect TEXT NOT NULL CHECK (effect IN ('allow', 'deny', 'require_approval')),
  priority INTEGER NOT NULL DEFAULT 100 CHECK (priority >= 0),
  conditions JSONB,
  valid_from TIMESTAMPTZ,
  valid_until TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_by UUID REFERENCES organization_members (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (valid_until IS NULL OR valid_from IS NULL OR valid_until > valid_from),
  UNIQUE (org_id, name)
);
CREATE INDEX IF NOT EXISTS policies_org_action_priority_idx ON policies (org_id, action, priority);

-- ---- policy_decisions (append-only audit of every evaluation) ----
CREATE TABLE IF NOT EXISTS policy_decisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  policy_id UUID REFERENCES policies (id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  context JSONB NOT NULL DEFAULT '{}'::jsonb,
  decision TEXT NOT NULL CHECK (decision IN ('allow', 'deny', 'require_approval')),
  reason TEXT NOT NULL,
  evaluated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS policy_decisions_org_evaluated_idx ON policy_decisions (org_id, evaluated_at);
CREATE INDEX IF NOT EXISTS policy_decisions_policy_id_idx ON policy_decisions (policy_id);

-- ---- condition evaluator ----
CREATE OR REPLACE FUNCTION policy_condition_matches(p_conditions JSONB, p_context JSONB) RETURNS BOOLEAN AS $$
DECLARE
  leaf_field TEXT;
  leaf_op TEXT;
  leaf_value JSONB;
  ctx_value JSONB;
  sub JSONB;
BEGIN
  IF p_conditions IS NULL THEN
    RETURN TRUE;
  END IF;
  IF jsonb_typeof(p_conditions) <> 'object' THEN
    RETURN FALSE;
  END IF;
  IF p_conditions ? 'and' THEN
    IF jsonb_typeof(p_conditions->'and') <> 'array' THEN RETURN FALSE; END IF;
    FOR sub IN SELECT * FROM jsonb_array_elements(p_conditions->'and') LOOP
      IF NOT policy_condition_matches(sub, p_context) THEN RETURN FALSE; END IF;
    END LOOP;
    RETURN TRUE;
  END IF;
  IF p_conditions ? 'or' THEN
    IF jsonb_typeof(p_conditions->'or') <> 'array' THEN RETURN FALSE; END IF;
    FOR sub IN SELECT * FROM jsonb_array_elements(p_conditions->'or') LOOP
      IF policy_condition_matches(sub, p_context) THEN RETURN TRUE; END IF;
    END LOOP;
    RETURN FALSE;
  END IF;
  IF p_conditions ? 'not' THEN
    RETURN NOT policy_condition_matches(p_conditions->'not', p_context);
  END IF;
  -- Leaf: {field, op, value}.
  leaf_field := p_conditions->>'field';
  leaf_op := p_conditions->>'op';
  leaf_value := p_conditions->'value';
  IF leaf_field IS NULL OR leaf_op IS NULL OR leaf_value IS NULL THEN
    RETURN FALSE;
  END IF;
  IF leaf_field NOT IN ('amount_minor', 'currency', 'store_id', 'supplier_id', 'channel', 'actor_type') THEN
    RETURN FALSE;
  END IF;
  ctx_value := p_context->leaf_field;
  IF ctx_value IS NULL THEN
    RETURN FALSE;
  END IF;
  IF leaf_op IN ('=', '!=', '<', '<=', '>', '>=') THEN
    IF jsonb_typeof(ctx_value) = 'number' AND jsonb_typeof(leaf_value) = 'number' THEN
      RETURN CASE leaf_op
        WHEN '=' THEN (ctx_value::text)::numeric = (leaf_value::text)::numeric
        WHEN '!=' THEN (ctx_value::text)::numeric <> (leaf_value::text)::numeric
        WHEN '<' THEN (ctx_value::text)::numeric < (leaf_value::text)::numeric
        WHEN '<=' THEN (ctx_value::text)::numeric <= (leaf_value::text)::numeric
        WHEN '>' THEN (ctx_value::text)::numeric > (leaf_value::text)::numeric
        WHEN '>=' THEN (ctx_value::text)::numeric >= (leaf_value::text)::numeric
      END;
    ELSIF jsonb_typeof(ctx_value) = 'string' AND jsonb_typeof(leaf_value) = 'string' THEN
      RETURN CASE leaf_op
        WHEN '=' THEN ctx_value = leaf_value
        WHEN '!=' THEN ctx_value <> leaf_value
        ELSE FALSE
      END;
    ELSE
      RETURN FALSE;
    END IF;
  ELSIF leaf_op IN ('in', 'not_in') THEN
    IF jsonb_typeof(leaf_value) <> 'array' THEN RETURN FALSE; END IF;
    IF jsonb_typeof(ctx_value) = 'number' THEN
      RETURN CASE leaf_op
        WHEN 'in' THEN EXISTS (SELECT 1 FROM jsonb_array_elements(leaf_value) v WHERE jsonb_typeof(v) = 'number' AND (v::text)::numeric = (ctx_value::text)::numeric)
        WHEN 'not_in' THEN NOT EXISTS (SELECT 1 FROM jsonb_array_elements(leaf_value) v WHERE jsonb_typeof(v) = 'number' AND (v::text)::numeric = (ctx_value::text)::numeric)
      END;
    ELSIF jsonb_typeof(ctx_value) = 'string' THEN
      RETURN CASE leaf_op
        WHEN 'in' THEN EXISTS (SELECT 1 FROM jsonb_array_elements(leaf_value) v WHERE v = ctx_value)
        WHEN 'not_in' THEN NOT EXISTS (SELECT 1 FROM jsonb_array_elements(leaf_value) v WHERE v = ctx_value)
      END;
    ELSE
      RETURN FALSE;
    END IF;
  ELSE
    RETURN FALSE;
  END IF;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

-- ---- the engine: first matching policy decides; none => deny ----
CREATE OR REPLACE FUNCTION evaluate_policy(p_org_id UUID, p_action TEXT, p_context JSONB)
RETURNS TABLE (decision TEXT, policy_id UUID, reason TEXT) AS $$
DECLARE
  pol RECORD;
BEGIN
  -- Caller-context guard: the evaluated org must be the org the
  -- caller is acting as. A mismatch is a caller bug — raise loudly
  -- rather than logging a decision under the wrong org or returning
  -- a deny that would look like a legitimate policy outcome.
  IF current_setting('app.org_id', true) IS DISTINCT FROM p_org_id::text THEN
    RAISE EXCEPTION 'evaluate_policy: app.org_id (%) does not match the evaluated org (%)', current_setting('app.org_id', true), p_org_id;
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

-- Decisions are append-only: corrections are new evaluations.
CREATE OR REPLACE FUNCTION prevent_policy_decision_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'policy_decisions are append-only: re-evaluate instead of editing history';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS prevent_policy_decision_change ON policy_decisions;
CREATE TRIGGER prevent_policy_decision_change BEFORE UPDATE OR DELETE ON policy_decisions
  FOR EACH ROW EXECUTE FUNCTION prevent_policy_decision_change();

-- ---- row-level security (FORCED, org_id is a direct column) ----
ALTER TABLE policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE policies FORCE ROW LEVEL SECURITY;
ALTER TABLE policy_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_decisions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_isolation ON policies;
CREATE POLICY org_isolation ON policies FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

DROP POLICY IF EXISTS org_isolation ON policy_decisions;
CREATE POLICY org_isolation ON policy_decisions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

GRANT USAGE ON SCHEMA public TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON policies, policy_decisions TO commerce_app;
