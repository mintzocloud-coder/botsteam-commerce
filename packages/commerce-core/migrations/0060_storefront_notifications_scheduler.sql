-- 0060_storefront_notifications_scheduler.sql — Wave 0060: storefront
-- must-haves + prerequisites (Blueprint §61/§69 reorder).
--
-- This migration adds the DATABASE objects only. The storefront
-- rendering (PDP gallery, product cards, homepage sections, missing
-- routes, mobile nav, country/currency picker), the checkout payment
-- UI, and the RBAC engine are code changes in this wave; they need
-- no new tables. The tables here are:
--
-- - notifications: outbound messages (email first; sms/whatsapp are
--   channels for later providers). Status machine queued -> sent /
--   failed, failed -> queued for a retry. Idempotency is enforced by
--   UNIQUE (org_id, idempotency_key) — the same key queues one row
--   and records one send attempt, never two sends. provider 'test'
--   records the message and never actually sends; 'email' is the
--   real provider and stays needs_credential until Harshal connects
--   one (auth lives in notification_providers as a vault:// ref).
-- - notification_providers: per org/channel provider connection.
--   auth_ref is a vault:// ref only — a plaintext credential is
--   refused, the secret itself is never stored.
-- - scheduler_runs: one row per scheduler run (job, started/finished,
--   outcome). Append-only run records — no machine, no
--   state_transitions rows. A partial unique index on open runs per
--   (org, job) refuses a concurrent run of the same job.
-- - scheduler_jobs: per org/job enablement + last-run bookkeeping.
--   No machine rows. There is no in-repo scheduler (no setInterval /
--   cron / worker anywhere): the scheduler module + trigger entry
--   point in this wave is what runs these jobs, and external
--   scheduling (Cloud Scheduler / cron) is a later ops step.
--
-- Machine rows: 10 (notifications 4, notification_providers 6).
-- State total 492 -> 502.

CREATE TABLE IF NOT EXISTS notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp')),
  provider TEXT NOT NULL DEFAULT 'test' CHECK (provider IN ('test', 'email')),
  template TEXT NOT NULL CHECK (char_length(btrim(template)) BETWEEN 1 AND 200),
  recipient TEXT NOT NULL CHECK (char_length(btrim(recipient)) BETWEEN 1 AND 320),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed')),
  idempotency_key TEXT NOT NULL CHECK (char_length(btrim(idempotency_key)) BETWEEN 1 AND 200),
  error TEXT CHECK (error IS NULL OR char_length(error) BETWEEN 1 AND 2000),
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS notifications_queue_idx ON notifications (org_id, status, created_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS notifications_store_idx ON notifications (store_id, created_at DESC);
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON notifications;
CREATE POLICY org_isolation ON notifications FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON notifications TO commerce_app;

CREATE TABLE IF NOT EXISTS notification_providers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp')),
  provider TEXT NOT NULL CHECK (provider IN ('test', 'email')),
  status TEXT NOT NULL DEFAULT 'disconnected' CHECK (status IN ('disconnected', 'connected', 'error')),
  auth_ref TEXT CHECK (auth_ref IS NULL OR auth_ref LIKE 'vault://%'),
  config JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config) = 'object'),
  connected_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, channel, provider)
);
CREATE INDEX IF NOT EXISTS notification_providers_org_idx ON notification_providers (org_id, channel);
ALTER TABLE notification_providers ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_providers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON notification_providers;
CREATE POLICY org_isolation ON notification_providers FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON notification_providers TO commerce_app;

CREATE TABLE IF NOT EXISTS scheduler_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  job TEXT NOT NULL CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges')),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  outcome JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(outcome) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS scheduler_runs_org_idx ON scheduler_runs (org_id, job, started_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS scheduler_runs_one_open_idx
  ON scheduler_runs (org_id, job) WHERE status = 'running';
ALTER TABLE scheduler_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduler_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON scheduler_runs;
CREATE POLICY org_isolation ON scheduler_runs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON scheduler_runs TO commerce_app;

CREATE TABLE IF NOT EXISTS scheduler_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  job TEXT NOT NULL CHECK (job IN ('notification_flush', 'stale_outbox_probe', 'subscription_charges')),
  enabled BOOLEAN NOT NULL DEFAULT true,
  last_run_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, job)
);
CREATE INDEX IF NOT EXISTS scheduler_jobs_org_idx ON scheduler_jobs (org_id, job);
ALTER TABLE scheduler_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduler_jobs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON scheduler_jobs;
CREATE POLICY org_isolation ON scheduler_jobs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON scheduler_jobs TO commerce_app;

-- page_blocks.type CHECK (migration 0014, five types) is widened
-- to the 16 types renderBlock actually renders (the five original
-- + category_grid + the 10 Wave 0060 homepage types). Without this
-- the new homepage sections render from the default homepage but a
-- merchant cannot save them in the page builder. The matching Zod
-- enums in validation.mjs (pageBlockInsertSchema,
-- siteRevisionSnapshotSchema) are widened in the same wave.
ALTER TABLE page_blocks DROP CONSTRAINT IF EXISTS page_blocks_type_check;
ALTER TABLE page_blocks ADD CONSTRAINT page_blocks_type_check
  CHECK (type IN ('hero', 'product_grid', 'text', 'image', 'spacer',
    'category_grid', 'trending', 'best_sellers', 'bundles',
    'new_arrivals', 'reviews', 'shoppable_video', 'trust', 'guides',
    'newsletter', 'deals'));

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('notifications', NULL, 'queued'),
  ('notifications', 'queued', 'sent'),
  ('notifications', 'queued', 'failed'),
  ('notifications', 'failed', 'queued'),
  ('notification_providers', NULL, 'disconnected'),
  ('notification_providers', 'disconnected', 'connected'),
  ('notification_providers', 'disconnected', 'error'),
  ('notification_providers', 'connected', 'disconnected'),
  ('notification_providers', 'connected', 'error'),
  ('notification_providers', 'error', 'disconnected')
ON CONFLICT DO NOTHING;
