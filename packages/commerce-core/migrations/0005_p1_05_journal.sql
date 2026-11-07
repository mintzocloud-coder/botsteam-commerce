-- P1-05 migration: audit / inbox / outbox / event journal.
-- Authority for DDL + RLS. packages/commerce-core/src/schema.mjs is the
-- typed mirror; src/journal.test.mjs asserts they match (drift test).
--
-- What each table is:
-- * audit_events — the event journal AND the audit trail: who (actor)
--   did what (action) to which entity, when. The app records these
--   explicitly (P1-11 API layer); no auto-audit triggers in v1.
-- * inbox_messages — idempotency for INCOMING provider events
--   (PSP webhooks, supplier callbacks). UNIQUE (org_id, provider,
--   message_id): the same provider event can never be recorded twice
--   for one org. The app inserts with ON CONFLICT DO NOTHING and treats
--   "0 rows inserted" as "already seen".
-- * outbox_messages — the transactional outbox: domain events written
--   in the SAME transaction as the business change, picked up by a
--   relay (P2/worker) via claim_outbox_messages(). UNIQUE
--   (org_id, idempotency_key): a retried business operation cannot
--   create a duplicate outbox row.
--
-- State machines reuse the P1-04 table-driven machine
-- (state_transitions + enforce_state_transition trigger):
-- * inbox_messages: received -> processing -> processed/failed;
--   failed -> processing (retry) or dead; received -> dead.
-- * outbox_messages: pending -> sending -> sent/failed; failed ->
--   pending (explicit retry) or dead. A failed row is NOT claimed
--   again until the app resets it to pending.
--
-- Scrubbing rule (enforced by the app, verified by P1-05 audit rule
-- in code review, not by the DB): payload/details JSONB must NEVER
-- contain PAN, CVV, full card numbers, or provider secrets. Only
-- references (intent ids, event ids, last-4) belong here.

-- ---- state machine seeds for the two new entities ----
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('inbox_messages', NULL, 'received'),
  ('inbox_messages', 'received', 'processing'), ('inbox_messages', 'received', 'dead'),
  ('inbox_messages', 'processing', 'processed'), ('inbox_messages', 'processing', 'failed'),
  ('inbox_messages', 'failed', 'processing'), ('inbox_messages', 'failed', 'dead'),
  ('outbox_messages', NULL, 'pending'),
  ('outbox_messages', 'pending', 'sending'), ('outbox_messages', 'pending', 'cancelled'),
  ('outbox_messages', 'sending', 'sent'), ('outbox_messages', 'sending', 'failed'),
  ('outbox_messages', 'failed', 'pending'), ('outbox_messages', 'failed', 'dead')
ON CONFLICT (entity, from_status, to_status) DO NOTHING;

-- ---- audit_events (append-only) ----
CREATE TABLE IF NOT EXISTS audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('owner', 'ai_ceo', 'system', 'customer', 'provider')),
  actor_ref TEXT,
  entity_type TEXT NOT NULL,
  entity_id UUID,
  action TEXT NOT NULL,
  details JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_events_org_entity_idx ON audit_events (org_id, entity_type, entity_id, created_at);

CREATE OR REPLACE FUNCTION prevent_audit_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_events are append-only: the journal is never edited or deleted';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS prevent_audit_change ON audit_events;
CREATE TRIGGER prevent_audit_change BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_change();

-- ---- inbox_messages ----
CREATE TABLE IF NOT EXISTS inbox_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  message_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB,
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processing', 'processed', 'failed', 'dead')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, provider, message_id)
);
CREATE INDEX IF NOT EXISTS inbox_messages_org_provider_idx ON inbox_messages (org_id, provider, status);

-- ---- outbox_messages ----
CREATE TABLE IF NOT EXISTS outbox_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  destination TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'cancelled', 'dead')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS outbox_messages_claim_idx ON outbox_messages (status, next_attempt_at, created_at);

-- The relay's claim: atomically mark up to p_limit due pending rows as
-- 'sending' and return them. FOR UPDATE SKIP LOCKED lets several relays
-- run without stepping on each other. Only 'pending' rows are claimed;
-- a 'failed' row must be reset to 'pending' by the app first.
CREATE OR REPLACE FUNCTION claim_outbox_messages(p_limit INTEGER) RETURNS SETOF outbox_messages AS $$
  UPDATE outbox_messages
  SET status = 'sending', attempts = attempts + 1, updated_at = now()
  WHERE id IN (
    SELECT id FROM outbox_messages
    WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= now())
    ORDER BY created_at ASC
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  RETURNING *;
$$ LANGUAGE sql;

-- ---- state-machine triggers ----
DROP TRIGGER IF EXISTS enforce_inbox_transition ON inbox_messages;
CREATE TRIGGER enforce_inbox_transition BEFORE INSERT OR UPDATE ON inbox_messages
  FOR EACH ROW EXECUTE FUNCTION enforce_state_transition();
DROP TRIGGER IF EXISTS enforce_outbox_transition ON outbox_messages;
CREATE TRIGGER enforce_outbox_transition BEFORE INSERT OR UPDATE ON outbox_messages
  FOR EACH ROW EXECUTE FUNCTION enforce_state_transition();

-- ---- row-level security (FORCED, org_id is a direct column here) ----
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;
ALTER TABLE inbox_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE inbox_messages FORCE ROW LEVEL SECURITY;
ALTER TABLE outbox_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_messages FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_isolation ON audit_events;
CREATE POLICY org_isolation ON audit_events FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

DROP POLICY IF EXISTS org_isolation ON inbox_messages;
CREATE POLICY org_isolation ON inbox_messages FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

DROP POLICY IF EXISTS org_isolation ON outbox_messages;
CREATE POLICY org_isolation ON outbox_messages FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

GRANT USAGE ON SCHEMA public TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON audit_events, inbox_messages, outbox_messages TO commerce_app;
