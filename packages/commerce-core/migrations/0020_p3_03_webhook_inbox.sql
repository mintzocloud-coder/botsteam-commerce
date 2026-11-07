-- 0020_p3_03_webhook_inbox.sql — P3-03: signed webhook verification + inbox dedup.
--
-- The webhook endpoint (POST /webhooks/psp/:provider) verifies the
-- provider signature on the unaltered raw body (P3-01 primitive),
-- then records the event in payment_events and applies it to the
-- payment intent through the table-driven machine. Two fences:
--
--   * Dedup: payment_events already carries UNIQUE (payment_intent_id,
--     provider_event_id) (P1-04). A redelivery returns 200 with
--     duplicate: true and writes nothing new.
--   * Apply-only-if-clean: the event is recorded with applied=true
--     only when its type drives a legal transition from the intent's
--     CURRENT status AND its amount/currency match the intent. Anything
--     else is still recorded (the provider said it — keep it) with
--     applied=false and apply_error naming the reason, and the intent
--     does not move. Mismatched-amount recovery is P3-06's job.
--
-- payment_events.applied defaults true: rows the internal provider
-- flow wrote (P3-01 insertEvent) were applied by construction.
--
-- ---- unauthenticated resolution: payment_intent_refs ----
-- A webhook arrives with a provider ref, not an org — and the API
-- cannot read payment_intents before it knows the org, because that
-- table is RLS FORCED (even the table owner is subject to the policy;
-- SECURITY DEFINER alone cannot read it, and row_security=off is a
-- superuser-only escape — verified live on PG 16: both fail with
-- "query would be affected by row-level security policy").
-- So the ref lives in its own table, RLS ENABLED but deliberately NOT
-- forced — the same posture as domains (P2-01): the table owner
-- bypasses non-forced RLS, so the SECURITY DEFINER resolver below can
-- read it before any org context exists. The table holds no PII, only
-- ids, and the resolver answers only an exact (provider, ref) match —
-- no enumeration. Rows are maintained by a trigger on payment_intents
-- (never written by the app directly), so no adapter can forget one.
-- The resolver returns ONLY the intent id + org; the handler reads
-- the intent row itself once org context is set.

ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS applied BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS apply_error TEXT;

CREATE TABLE IF NOT EXISTS payment_intent_refs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  payment_intent_id UUID NOT NULL REFERENCES payment_intents (id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('razorpay', 'stripe', 'test')),
  provider_intent_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_intent_id)
);
ALTER TABLE payment_intent_refs ENABLE ROW LEVEL SECURITY;
-- NOT forced, deliberately (see the header note).
DROP POLICY IF EXISTS org_isolation ON payment_intent_refs;
CREATE POLICY org_isolation ON payment_intent_refs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON payment_intent_refs TO commerce_app;

CREATE OR REPLACE FUNCTION maintain_payment_intent_ref() RETURNS trigger AS $$
DECLARE
  v_org UUID;
BEGIN
  -- An intent with no provider ref yet has nothing to resolve by; the
  -- ref row is created when the ref is assigned (see the UPDATE arm).
  IF NEW.provider_intent_id IS NULL THEN
    RETURN NEW;
  END IF;
  -- A changed ref retires the old one, so a webhook for a superseded
  -- ref cannot resolve to this intent anymore.
  IF TG_OP = 'UPDATE' AND OLD.provider_intent_id IS DISTINCT FROM NEW.provider_intent_id THEN
    DELETE FROM payment_intent_refs WHERE provider = OLD.provider AND provider_intent_id = OLD.provider_intent_id;
  END IF;
  SELECT st.org_id INTO v_org
  FROM merchant_orders o JOIN stores st ON st.id = o.store_id
  WHERE o.id = NEW.order_id;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'payment intent has no resolvable org for order %', NEW.order_id;
  END IF;
  INSERT INTO payment_intent_refs (org_id, payment_intent_id, provider, provider_intent_id)
  VALUES (v_org, NEW.id, NEW.provider, NEW.provider_intent_id)
  ON CONFLICT (provider, provider_intent_id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS payment_intent_ref_maintain ON payment_intents;
CREATE TRIGGER payment_intent_ref_maintain AFTER INSERT OR UPDATE OF provider_intent_id ON payment_intents
  FOR EACH ROW EXECUTE FUNCTION maintain_payment_intent_ref();

-- CREATE OR REPLACE cannot change a function's return type; drop first
-- (the earlier revision of this migration returned more columns).
DROP FUNCTION IF EXISTS resolve_payment_intent_by_ref(TEXT, TEXT);
CREATE OR REPLACE FUNCTION resolve_payment_intent_by_ref(p_provider TEXT, p_ref TEXT)
RETURNS TABLE (intent_id UUID, org_id UUID)
AS $$
BEGIN
  IF p_provider IS NULL OR btrim(p_provider) = '' OR p_ref IS NULL OR btrim(p_ref) = '' THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT r.payment_intent_id, r.org_id
    FROM payment_intent_refs r
    WHERE r.provider = p_provider AND r.provider_intent_id = p_ref;
  RETURN;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = pg_catalog, public;

GRANT EXECUTE ON FUNCTION resolve_payment_intent_by_ref(TEXT, TEXT) TO commerce_app;
