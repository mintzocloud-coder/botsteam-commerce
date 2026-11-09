-- 0069_llm_brain.sql — Wave 0069: Self-hosted LLM Brain (engine only).
--
-- The brain is a DRAFTING loop, never an executing one: once per
-- cycle it runs the existing health scoreboard, lists the top open
-- opportunities, and drafts one suggestion per opportunity through
-- the configured LLM. Drafts are labelled, the deterministic
-- numbers stay authoritative, and a job NEVER fails because the
-- LLM is down — a failed LLM call falls back to rules text with a
-- named reason. No money step, no approval request, no plan
-- execution ever happens inside the cycle.
--
-- - llm_providers: one LLM provider config per org. Only 'test'
--   and 'self-hosted' exist; Azure is never called. base_url_ref
--   is a REFERENCE only ('env:NAME' or 'vault://...') — never a
--   raw credential or URL. The model names are the CONFIGURED
--   intent ('sarvam-30b' is the flagship default per the Sutra
--   decision); the provider is unreachable until provisioned, and
--   the status / probe result — not the name — carries that truth.
--   No machine (config).
-- - llm_calls: one audit row per LLM attempt. The prompt itself
--   is NEVER stored — only its sha256 (prompt_sha256). tokens is
--   NULL unless the provider reported usage; it is never
--   invented. A PII-guarded refusal writes NO row at all (the
--   call was refused before sending). No machine (log rows).
-- - brain_cycles: one brain run. Machine NULL -> running;
--   running -> done / failed. outcome holds counts plus the
--   labelled draft texts (drafts live here, not on the
--   opportunity row — no opportunity/plan field exists cleanly
--   to hold them, and the llm_calls audit holds the same
--   attempts). Draft text is PII-screened before it is stored.
--
-- Machine rows: 3 (brain_cycles running/done/failed).
-- State total 752 -> 755.
CREATE TABLE IF NOT EXISTS llm_providers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('test', 'self-hosted')),
  base_url_ref TEXT CHECK (base_url_ref IS NULL OR base_url_ref ~ '^env:[A-Z0-9_]+$' OR base_url_ref LIKE 'vault://%'),
  model_draft TEXT NOT NULL DEFAULT 'sarvam-30b',
  model_suggest TEXT NOT NULL DEFAULT 'sarvam-30b',
  model_summarize TEXT NOT NULL DEFAULT 'sarvam-30b',
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, provider)
);
CREATE INDEX IF NOT EXISTS llm_providers_org_idx ON llm_providers (org_id, provider, enabled);
ALTER TABLE llm_providers ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm_providers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON llm_providers;
CREATE POLICY org_isolation ON llm_providers FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON llm_providers TO commerce_app;

CREATE TABLE IF NOT EXISTS llm_calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  task TEXT NOT NULL CHECK (task IN ('draft_suggestion', 'draft_brief_narrative')),
  tier TEXT NOT NULL CHECK (tier IN ('draft', 'suggest', 'summarize')),
  model TEXT,
  prompt_sha256 TEXT NOT NULL CHECK (prompt_sha256 ~ '^[0-9a-f]{64}$'),
  tokens INTEGER CHECK (tokens IS NULL OR tokens >= 0),
  latency_ms INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
  llm_used BOOLEAN NOT NULL,
  fallback_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS llm_calls_org_idx ON llm_calls (org_id, task, created_at DESC);
ALTER TABLE llm_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm_calls FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON llm_calls;
CREATE POLICY org_isolation ON llm_calls FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON llm_calls TO commerce_app;

CREATE TABLE IF NOT EXISTS brain_cycles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  outcome JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS brain_cycles_org_idx ON brain_cycles (org_id, status, created_at DESC);
ALTER TABLE brain_cycles ENABLE ROW LEVEL SECURITY;
ALTER TABLE brain_cycles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON brain_cycles;
CREATE POLICY org_isolation ON brain_cycles FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON brain_cycles TO commerce_app;

-- Scheduler job CHECKs: the new brain_cycle job must be a legal
-- scheduler_jobs / scheduler_runs job. Prior waves re-issue the
-- full list when they add a job; this wave appends 'brain_cycle'.
-- It MUST also carry 'voice_suggestion_digest' forward from 0068:
-- dropping it breaks ensureSchedulerJobs on the through-0069 tree
-- (found by the 0072 strip validation, 9 Nov 2026).
ALTER TABLE scheduler_runs DROP CONSTRAINT IF EXISTS scheduler_runs_job_check;
ALTER TABLE scheduler_runs ADD CONSTRAINT scheduler_runs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute', 'slo_evaluate', 'ops_alerting_scan', 'dr_restore_drill', 'outbox_relay', 'retention_enforce', 'preorder_capture_sweep', 'b2b_collections_scan', 'edi_document_poll', 'substitute_expiry_sweep', 'voice_suggestion_digest', 'brain_cycle'));
ALTER TABLE scheduler_jobs DROP CONSTRAINT IF EXISTS scheduler_jobs_job_check;
ALTER TABLE scheduler_jobs ADD CONSTRAINT scheduler_jobs_job_check
  CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges', 'profit_leakage_detect', 'catalog_quality_recompute', 'supplier_risk_score', 'dunning_retry', 'promise_accuracy_recompute', 'abandoned_cart_mark', 'winback_send', 'replenishment_remind', 'usage_metering_rollup', 'saas_trial_expiry', 'health_scoreboard', 'lifecycle_recompute', 'sentiment_recompute', 'trend_recompute', 'market_ranking_recompute', 'returns_prevention_recompute', 'slo_evaluate', 'ops_alerting_scan', 'dr_restore_drill', 'outbox_relay', 'retention_enforce', 'preorder_capture_sweep', 'b2b_collections_scan', 'edi_document_poll', 'substitute_expiry_sweep', 'voice_suggestion_digest', 'brain_cycle'));

-- State-machine edges for the brain_cycles machine (3 rows).
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('brain_cycles', NULL, 'running'),
  ('brain_cycles', 'running', 'done'),
  ('brain_cycles', 'running', 'failed')
ON CONFLICT DO NOTHING;
