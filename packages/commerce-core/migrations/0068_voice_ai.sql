-- 0068_voice_ai.sql — Wave 0068: Voice AI (owner voice assistant loop).
--
-- This is the OWNER voice assistant, not the 0032 content voice:
-- 0032 voice_assets is TTS descriptions / voice notes / voice
-- search via ai_jobs (customer-facing content). This wave is the
-- loop owner speaks -> assistant answers -> suggestion spoken ->
-- owner approves/rejects by voice -> plan executes. No duplication
-- of voice_assets; no raw audio is ever stored (audio_ref is a
-- reference only, and the test provider stores no audio at all).
--
-- - voice_configs: one STT / TTS provider config per org. Only the
--   'test' provider exists; a real provider is never claimed.
--   No machine (config).
-- - voice_sessions: one spoken loop. Machine NULL -> created;
--   created -> listening; listening -> transcribed;
--   transcribed -> answered; answered -> awaiting_approval;
--   awaiting_approval -> approved / rejected;
--   approved -> executed; created / listening /
--   awaiting_approval -> cancelled; listening / transcribed ->
--   failed.
-- - voice_turns: the transcript of a session (in = owner, out =
--   assistant). transcript is NULL when the test provider could
--   not transcribe — a missing transcript is recorded as such
--   (transcript_reason), never faked. No machine (log rows).
-- - voice_suggestions: a spoken AI Manager plan, awaiting the
--   owner's voice yes/no. Machine NULL -> spoken;
--   spoken -> approved / rejected; spoken -> executed.
--   Approval goes through the EXISTING ai-manager approval flow
--   (requestApproval / decideApproval) and executePlan — there is
--   no second approval path. A money step still refuses without
--   its own per-execution approval (approval_required) and an
--   observe_only policy still refuses everything (ai_observe_only).
--
-- Machine rows: 17 (13 voice_sessions + 4 voice_suggestions).
-- State total 735 -> 752.
CREATE TABLE IF NOT EXISTS voice_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('stt', 'tts')),
  provider TEXT NOT NULL CHECK (provider IN ('test')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, kind)
);
CREATE INDEX IF NOT EXISTS voice_configs_org_idx ON voice_configs (org_id, kind, status);
ALTER TABLE voice_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON voice_configs;
CREATE POLICY org_isolation ON voice_configs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON voice_configs TO commerce_app;

CREATE TABLE IF NOT EXISTS voice_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  owner_id UUID,
  language VARCHAR(5) NOT NULL DEFAULT 'hi' CHECK (language IN ('hi', 'en')),
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'listening', 'transcribed', 'answered', 'awaiting_approval', 'approved', 'rejected', 'executed', 'cancelled', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voice_sessions_org_idx ON voice_sessions (org_id, status, created_at DESC);
ALTER TABLE voice_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON voice_sessions;
CREATE POLICY org_isolation ON voice_sessions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON voice_sessions TO commerce_app;

CREATE TABLE IF NOT EXISTS voice_turns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES voice_sessions (id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  transcript TEXT,
  transcript_reason TEXT,
  audio_ref TEXT,
  audio_status TEXT,
  intent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voice_turns_org_idx ON voice_turns (org_id, session_id, created_at);
ALTER TABLE voice_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_turns FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON voice_turns;
CREATE POLICY org_isolation ON voice_turns FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON voice_turns TO commerce_app;

CREATE TABLE IF NOT EXISTS voice_suggestions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES voice_sessions (id) ON DELETE CASCADE,
  plan_id UUID NOT NULL REFERENCES ai_action_plans (id) ON DELETE CASCADE,
  speakable_text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'spoken' CHECK (status IN ('spoken', 'approved', 'rejected', 'executed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voice_suggestions_org_idx ON voice_suggestions (org_id, session_id, plan_id, status);
ALTER TABLE voice_suggestions ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_suggestions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON voice_suggestions;
CREATE POLICY org_isolation ON voice_suggestions FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON voice_suggestions TO commerce_app;

-- State-machine edges for the two new machines (17 rows).
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('voice_sessions', NULL, 'created'),
  ('voice_sessions', 'created', 'listening'),
  ('voice_sessions', 'listening', 'transcribed'),
  ('voice_sessions', 'transcribed', 'answered'),
  ('voice_sessions', 'answered', 'awaiting_approval'),
  ('voice_sessions', 'awaiting_approval', 'approved'),
  ('voice_sessions', 'awaiting_approval', 'rejected'),
  ('voice_sessions', 'approved', 'executed'),
  ('voice_sessions', 'created', 'cancelled'),
  ('voice_sessions', 'listening', 'cancelled'),
  ('voice_sessions', 'awaiting_approval', 'cancelled'),
  ('voice_sessions', 'listening', 'failed'),
  ('voice_sessions', 'transcribed', 'failed'),
  ('voice_suggestions', NULL, 'spoken'),
  ('voice_suggestions', 'spoken', 'approved'),
  ('voice_suggestions', 'spoken', 'rejected'),
  ('voice_suggestions', 'spoken', 'executed')
ON CONFLICT DO NOTHING;

-- Scheduler job CHECKs: the new voice_suggestion_digest job must be
-- a legal scheduler_jobs / scheduler_runs job, or ensureSchedulerJobs
-- throws and runScheduler fails for ALL jobs (same failure mode as
-- Waves 0063/0064/0065/0066). Re-issue the full list (28 jobs from
-- 0067 + voice_suggestion_digest). Later waves that re-issue this
-- list MUST carry voice_suggestion_digest forward.
ALTER TABLE scheduler_runs DROP CONSTRAINT IF EXISTS scheduler_runs_job_check;
ALTER TABLE scheduler_runs ADD CONSTRAINT scheduler_runs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute', 'slo_evaluate', 'ops_alerting_scan', 'dr_restore_drill', 'outbox_relay', 'retention_enforce', 'preorder_capture_sweep', 'b2b_collections_scan', 'edi_document_poll', 'substitute_expiry_sweep', 'voice_suggestion_digest'));
ALTER TABLE scheduler_jobs DROP CONSTRAINT IF EXISTS scheduler_jobs_job_check;
ALTER TABLE scheduler_jobs ADD CONSTRAINT scheduler_jobs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute', 'slo_evaluate', 'ops_alerting_scan', 'dr_restore_drill', 'outbox_relay', 'retention_enforce', 'preorder_capture_sweep', 'b2b_collections_scan', 'edi_document_poll', 'substitute_expiry_sweep', 'voice_suggestion_digest'));
