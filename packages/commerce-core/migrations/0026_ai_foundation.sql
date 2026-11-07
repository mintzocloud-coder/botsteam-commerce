-- 0026_ai_foundation.sql — Phase 6 AI Content & Growth Suite, workstream A.
--
-- ai_jobs: one row per generation request. A job is born 'queued' and
-- walks the seeded machine only (queued -> running -> succeeded/failed,
-- queued/running -> cancelled). The provider that runs it is named in
-- `provider`; only providers the registry knows can be queued — today
-- that is 'test' only. A real provider (Azure OpenAI, Sarvam, image or
-- video) is added by registering its adapter AND its vault:// credential
-- ref; until then a job for it cannot even be created (fail-closed).
-- `input`/`output` are JSON: the job never invents a price, a stock
-- number or a legal claim — those come from the caller's real rows.
-- `cost_minor` records what the provider charged, when it reports one,
-- so generation spend is visible to the P1-09 budgets.
--
-- ai_contents: one row per generated artefact. A content is born 'draft'
-- and goes live only when an owner approves it (draft -> approved ->
-- published; draft/approved -> rejected). Nothing AI writes ever
-- publishes itself. `subject_type`/`subject_id` say what the content is
-- for (e.g. subject_type 'product', the product id); `job_id` links the
-- artefact to the job that made it. Reviews are NOT ai_contents and
-- never will be — reviews stay human, verified-purchase only.
--
-- Both machines are documented in state_transitions (the posts/reviews
-- precedent — no trigger). Callers drive transitions only through the
-- seeded pairs, via packages/ai/src/jobs.mjs.

CREATE TABLE IF NOT EXISTS ai_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'image', 'video', 'speech', 'transcribe', 'translate')),
  provider TEXT NOT NULL CHECK (provider IN ('test')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  input JSONB NOT NULL DEFAULT '{}'::jsonb,
  output JSONB,
  error TEXT,
  cost_minor INTEGER CHECK (cost_minor IS NULL OR cost_minor >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_jobs_org_status_idx ON ai_jobs (org_id, status, created_at DESC);
ALTER TABLE ai_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_jobs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_jobs;
CREATE POLICY org_isolation ON ai_jobs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_jobs TO commerce_app;

CREATE TABLE IF NOT EXISTS ai_contents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('a_plus', 'size_chart', 'translation', 'image', 'logo', 'video', 'voice', 'ad_copy', 'competitor_summary')),
  subject_type TEXT NOT NULL CHECK (subject_type IN ('product', 'store', 'collection', 'competitor', 'campaign')),
  subject_id UUID,
  job_id UUID REFERENCES ai_jobs (id) ON DELETE SET NULL,
  body JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'published', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_contents_subject_idx ON ai_contents (subject_type, subject_id, status, created_at DESC);
ALTER TABLE ai_contents ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_contents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON ai_contents;
CREATE POLICY org_isolation ON ai_contents FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_contents TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('ai_jobs', NULL, 'queued'),
  ('ai_jobs', 'queued', 'running'),
  ('ai_jobs', 'queued', 'cancelled'),
  ('ai_jobs', 'running', 'succeeded'),
  ('ai_jobs', 'running', 'failed'),
  ('ai_jobs', 'running', 'cancelled'),
  ('ai_contents', NULL, 'draft'),
  ('ai_contents', 'draft', 'approved'),
  ('ai_contents', 'draft', 'rejected'),
  ('ai_contents', 'approved', 'published'),
  ('ai_contents', 'approved', 'rejected')
ON CONFLICT DO NOTHING;
