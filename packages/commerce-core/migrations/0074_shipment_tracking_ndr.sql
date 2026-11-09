-- 0074_shipment_tracking_ndr.sql — Wave 0074: Shipment Tracking + NDR
-- (Blueprint §61; Harshal 9 Nov 2026).
--
-- Shipment IS the fulfilment row (no duplicate shipments table):
-- fulfillments (0004) already carries status / tracking_number /
-- carrier / shipped_at / delivered_at, and tracking_events (0004)
-- is the append-only carrier journey. This wave adds a CLOSED
-- event vocabulary to tracking_events, derives the coarse
-- fulfilment status from events, and adds the NDR machine.
--
-- - tracking_events gains carrier_event_id / source / payload_hash
--   plus a partial UNIQUE index for idempotent intake:
--   (fulfillment_id, carrier_event_id) where carrier_event_id IS
--   NOT NULL. A repeated carrier event is a dedupe, never a
--   second row or a second customer message.
-- - shipment_carriers: one row per (org, carrier code). Kinds:
--   webhook / poll / manual. The built-in 'test' carrier lives
--   in CODE, not as a row. Config is JSONB; secrets live ONLY as
--   vault:// refs — the engine refuses plaintext secrets and
--   never stores them (notifications.mjs pattern).
-- - shipment_ndr_cases: one OPEN case per fulfilment (open =
--   status NOT IN ('rma', 'returned_to_origin')). SLA is 48h
--   from opening; max_attempts defaults to 3. Escalation writes
--   an ai_alerts row (the owner alert surface) and stamps
--   escalated_at — it queues NO notification without a real
--   recipient address.
-- - ndr_attempts: append-only (prevent_event_change, 0004).
--   Outbound rows record the contact attempt; inbound rows
--   record the customer's reply text. Free-text intent guessing
--   is forbidden: a reply is recorded, never auto-interpreted —
--   the owner moves the case with an explicit action.
-- - ndr_reasons: the closed NDR taxonomy, seeded on first use
--   (cx-returns.mjs pattern).
--
-- Fulfilment status derivation (walkMachine in shipments.mjs):
--   label_created / picked_up / in_transit / out_for_delivery
--   -> 'shipped'; delivered -> 'delivered';
--   returned_to_origin -> 'cancelled' (NEW edge
--   shipped->cancelled — the 0004 CHECK already allows
--   'cancelled'); lost -> 'failed'. Terminal states
--   (delivered/cancelled/failed): later events are still
--   RECORDED but move no status and send no further message.
--
-- Machine rows: 19 (1 fulfillments + 5 shipment_carriers +
-- 13 shipment_ndr_cases). State total 771 (through 0072) + 35 (0073)
-- + 19 (0074) = 825.
ALTER TABLE tracking_events ADD COLUMN IF NOT EXISTS carrier_event_id TEXT;
ALTER TABLE tracking_events ADD COLUMN IF NOT EXISTS source TEXT
  CHECK (source IN ('manual', 'webhook', 'poll', 'test'));
ALTER TABLE tracking_events ADD COLUMN IF NOT EXISTS payload_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS tracking_events_carrier_event_uidx
  ON tracking_events (fulfillment_id, carrier_event_id) WHERE carrier_event_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS shipment_carriers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  code TEXT NOT NULL CHECK (char_length(btrim(code)) BETWEEN 1 AND 100),
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  kind TEXT NOT NULL CHECK (kind IN ('webhook', 'poll', 'manual')),
  status TEXT NOT NULL DEFAULT 'needs_credential' CHECK (status IN ('needs_credential', 'configured', 'disabled')),
  config JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, code)
);
CREATE INDEX IF NOT EXISTS shipment_carriers_org_idx ON shipment_carriers (org_id, code);
ALTER TABLE shipment_carriers ENABLE ROW LEVEL SECURITY;
ALTER TABLE shipment_carriers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON shipment_carriers;
CREATE POLICY org_isolation ON shipment_carriers FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON shipment_carriers TO commerce_app;

CREATE TABLE IF NOT EXISTS shipment_ndr_cases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  fulfillment_id UUID NOT NULL REFERENCES fulfillments (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  customer_id UUID REFERENCES customers (id) ON DELETE SET NULL,
  reason TEXT NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 100),
  status TEXT NOT NULL DEFAULT 'ndr_raised' CHECK (status IN ('ndr_raised', 'customer_contacted', 'rescheduled', 'address_corrected', 'refused', 'rma', 'returned_to_origin')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts > 0),
  last_carrier_reason TEXT,
  customer_phone TEXT CHECK (customer_phone IS NULL OR customer_phone ~ '^\+[1-9][0-9]{7,14}$'),
  customer_email TEXT,
  resolution TEXT,
  sla_due_at TIMESTAMPTZ,
  escalated_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shipment_ndr_cases_org_idx ON shipment_ndr_cases (org_id, fulfillment_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS shipment_ndr_cases_sla_idx ON shipment_ndr_cases (org_id, sla_due_at) WHERE escalated_at IS NULL;
ALTER TABLE shipment_ndr_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE shipment_ndr_cases FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON shipment_ndr_cases;
CREATE POLICY org_isolation ON shipment_ndr_cases FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON shipment_ndr_cases TO commerce_app;

CREATE TABLE IF NOT EXISTS ndr_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  case_id UUID NOT NULL REFERENCES shipment_ndr_cases (id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL CHECK (attempt_no > 0),
  direction TEXT NOT NULL CHECK (direction IN ('outbound', 'inbound')),
  channel TEXT NOT NULL CHECK (channel IN ('whatsapp', 'email', 'sms')),
  template TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed', 'skipped')),
  carrier_reason TEXT,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ndr_attempts_case_idx ON ndr_attempts (org_id, case_id, created_at);
ALTER TABLE ndr_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ndr_attempts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ndr_attempts;
CREATE POLICY org_isolation ON ndr_attempts FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ndr_attempts TO commerce_app;
DROP TRIGGER IF EXISTS prevent_ndr_attempt_change ON ndr_attempts;
CREATE TRIGGER prevent_ndr_attempt_change BEFORE UPDATE OR DELETE ON ndr_attempts
  FOR EACH ROW EXECUTE FUNCTION prevent_event_change();

CREATE TABLE IF NOT EXISTS ndr_reasons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 100),
  label TEXT NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 200),
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, reason)
);
CREATE INDEX IF NOT EXISTS ndr_reasons_org_idx ON ndr_reasons (org_id, active);
ALTER TABLE ndr_reasons ENABLE ROW LEVEL SECURITY;
ALTER TABLE ndr_reasons FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ndr_reasons;
CREATE POLICY org_isolation ON ndr_reasons FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ndr_reasons TO commerce_app;

-- State-machine triggers (enforce_state_transition, 0004 — the
-- trigger reads TG_TABLE_NAME as the entity).
DROP TRIGGER IF EXISTS enforce_shipment_carrier_transition ON shipment_carriers;
CREATE TRIGGER enforce_shipment_carrier_transition BEFORE INSERT OR UPDATE ON shipment_carriers
  FOR EACH ROW EXECUTE FUNCTION enforce_state_transition();
DROP TRIGGER IF EXISTS enforce_shipment_ndr_case_transition ON shipment_ndr_cases;
CREATE TRIGGER enforce_shipment_ndr_case_transition BEFORE INSERT OR UPDATE ON shipment_ndr_cases
  FOR EACH ROW EXECUTE FUNCTION enforce_state_transition();

-- Scheduler job CHECKs: the new tracking_poll and
-- ndr_escalation_scan jobs must be legal scheduler_jobs /
-- scheduler_runs jobs. Prior waves re-issue the full list when
-- they add a job; this wave appends both jobs to the 0073 list
-- (after 'supplier_feed_refresh').
-- Wave 0068 note: the voice_suggestion_digest job (Wave 0068)
-- was missing from every re-issued list — its own migration
-- predates the later re-issues, so it is carried here, in the
-- final list, or the job can never be registered. No state rows
-- or counts change; this only admits the job name.
ALTER TABLE scheduler_runs DROP CONSTRAINT IF EXISTS scheduler_runs_job_check;
ALTER TABLE scheduler_runs ADD CONSTRAINT scheduler_runs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute', 'slo_evaluate', 'ops_alerting_scan', 'dr_restore_drill', 'outbox_relay', 'retention_enforce', 'preorder_capture_sweep', 'b2b_collections_scan', 'edi_document_poll', 'substitute_expiry_sweep', 'brain_cycle', 'whatsapp_cart_recovery_sweep', 'supplier_feed_refresh', 'tracking_poll', 'ndr_escalation_scan', 'voice_suggestion_digest'));
ALTER TABLE scheduler_jobs DROP CONSTRAINT IF EXISTS scheduler_jobs_job_check;
ALTER TABLE scheduler_jobs ADD CONSTRAINT scheduler_jobs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute', 'slo_evaluate', 'ops_alerting_scan', 'dr_restore_drill', 'outbox_relay', 'retention_enforce', 'preorder_capture_sweep', 'b2b_collections_scan', 'edi_document_poll', 'substitute_expiry_sweep', 'brain_cycle', 'whatsapp_cart_recovery_sweep', 'supplier_feed_refresh', 'tracking_poll', 'ndr_escalation_scan', 'voice_suggestion_digest'));

-- State-machine edges for the two new machines + the new
-- fulfilment edge (19 rows).
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('fulfillments', 'shipped', 'cancelled'),
  ('shipment_carriers', NULL, 'needs_credential'),
  ('shipment_carriers', 'needs_credential', 'configured'),
  ('shipment_carriers', 'configured', 'disabled'),
  ('shipment_carriers', 'disabled', 'configured'),
  ('shipment_carriers', 'configured', 'needs_credential'),
  ('shipment_ndr_cases', NULL, 'ndr_raised'),
  ('shipment_ndr_cases', 'ndr_raised', 'customer_contacted'),
  ('shipment_ndr_cases', 'ndr_raised', 'returned_to_origin'),
  ('shipment_ndr_cases', 'customer_contacted', 'rescheduled'),
  ('shipment_ndr_cases', 'customer_contacted', 'address_corrected'),
  ('shipment_ndr_cases', 'customer_contacted', 'refused'),
  ('shipment_ndr_cases', 'customer_contacted', 'returned_to_origin'),
  ('shipment_ndr_cases', 'rescheduled', 'customer_contacted'),
  ('shipment_ndr_cases', 'rescheduled', 'returned_to_origin'),
  ('shipment_ndr_cases', 'address_corrected', 'customer_contacted'),
  ('shipment_ndr_cases', 'address_corrected', 'returned_to_origin'),
  ('shipment_ndr_cases', 'refused', 'rma'),
  ('shipment_ndr_cases', 'rma', 'returned_to_origin')
ON CONFLICT DO NOTHING;

-- PUBLIC-TRACK refs (Wave 0074 integration fix): the API GET /v1/track
-- lookup needs the org for a bare tracking number + order number pair, and
-- FORCED RLS on fulfillments / merchant_orders / stores empties any
-- unscoped query. The precedent is payment_intent_refs (0020) and
-- api_keys (0064): RLS ENABLED but deliberately NOT forced, so the
-- SECURITY DEFINER resolver below — owned by the migration runner, the
-- table owner — reads the refs while every other role still hits the
-- org_isolation policy. The refs carry NO customer data, only the
-- (tracking_number, order_number) -> (fulfillment_id, org_id) mapping,
-- and the pair itself is the caller's proof of possession.
CREATE TABLE IF NOT EXISTS shipment_tracking_refs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  fulfillment_id UUID NOT NULL REFERENCES fulfillments (id) ON DELETE CASCADE,
  tracking_number TEXT NOT NULL,
  order_number TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tracking_number, order_number)
);
ALTER TABLE shipment_tracking_refs ENABLE ROW LEVEL SECURITY;
-- NOT forced, deliberately (payment_intent_refs precedent, 0020).
DROP POLICY IF EXISTS org_isolation ON shipment_tracking_refs;
CREATE POLICY org_isolation ON shipment_tracking_refs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON shipment_tracking_refs TO commerce_app;

CREATE OR REPLACE FUNCTION maintain_shipment_tracking_ref() RETURNS trigger AS $$
DECLARE
  v_org UUID;
  v_store UUID;
  v_order_number TEXT;
BEGIN
  -- A fulfilment with no tracking number yet has nothing to resolve by.
  IF NEW.tracking_number IS NULL THEN
    RETURN NEW;
  END IF;
  -- A changed tracking number retires the old ref, so a lookup for a
  -- superseded number cannot resolve to this fulfilment anymore.
  IF TG_OP = 'UPDATE' AND OLD.tracking_number IS DISTINCT FROM NEW.tracking_number THEN
    DELETE FROM shipment_tracking_refs WHERE fulfillment_id = OLD.id;
  END IF;
  SELECT st.org_id, o.store_id, o.order_number INTO v_org, v_store, v_order_number
  FROM merchant_orders o JOIN stores st ON st.id = o.store_id
  WHERE o.id = NEW.order_id;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'fulfilment has no resolvable org for order %', NEW.order_id;
  END IF;
  INSERT INTO shipment_tracking_refs (org_id, store_id, fulfillment_id, tracking_number, order_number)
  VALUES (v_org, v_store, NEW.id, NEW.tracking_number, v_order_number)
  ON CONFLICT (tracking_number, order_number) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS shipment_tracking_ref_maintain ON fulfillments;
CREATE TRIGGER shipment_tracking_ref_maintain AFTER INSERT OR UPDATE OF tracking_number ON fulfillments
  FOR EACH ROW EXECUTE FUNCTION maintain_shipment_tracking_ref();

-- Best-effort backfill for fulfillments that already carry a tracking
-- number. On a fresh DB this inserts nothing; on an existing DB it only
-- sees rows visible to the migration role (FORCED RLS on the source
-- tables). The trigger is the source of truth going forward.
INSERT INTO shipment_tracking_refs (org_id, store_id, fulfillment_id, tracking_number, order_number)
SELECT st.org_id, o.store_id, f.id, f.tracking_number, o.order_number
FROM fulfillments f
JOIN merchant_orders o ON o.id = f.order_id
JOIN stores st ON st.id = o.store_id
WHERE f.tracking_number IS NOT NULL
ON CONFLICT (tracking_number, order_number) DO NOTHING;

-- PUBLIC-TRACK resolver (Wave 0074 integration fix): the API GET /v1/track
-- lookup needs the org for a bare tracking number + order number pair, and
-- FORCED RLS empties any unscoped query. SECURITY DEFINER, minimal columns
-- only (fulfillment_id + org_id), reading ONLY shipment_tracking_refs —
-- the NOT-forced table above, so the function owner bypasses RLS exactly
-- like resolve_payment_intent_by_ref (0020). The caller re-reads the full
-- row scoped by that org. Returns nothing for blank inputs; a wrong pair is
-- indistinguishable from an unknown tracking number (the caller 404s either
-- way).
DROP FUNCTION IF EXISTS resolve_fulfillment_by_tracking(TEXT, TEXT);
CREATE OR REPLACE FUNCTION resolve_fulfillment_by_tracking(p_tracking_number TEXT, p_order_number TEXT)
RETURNS TABLE (fulfillment_id UUID, org_id UUID)
AS $$
BEGIN
  IF p_tracking_number IS NULL OR btrim(p_tracking_number) = '' OR p_order_number IS NULL OR btrim(p_order_number) = '' THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT r.fulfillment_id, r.org_id
    FROM shipment_tracking_refs r
    WHERE r.tracking_number = p_tracking_number AND r.order_number = p_order_number;
  RETURN;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = pg_catalog, public;

GRANT EXECUTE ON FUNCTION resolve_fulfillment_by_tracking(TEXT, TEXT) TO commerce_app;
