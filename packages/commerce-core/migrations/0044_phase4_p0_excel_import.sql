-- 0044_phase4_p0_excel_import.sql — Master Spec v1.1 §35:
-- Enterprise spreadsheet catalog import/export.
--
-- import_jobs: one durable job per upload. The uploaded file lives
-- in the job row (file_bytes, max 25 MB) so the job is
-- self-contained: dry-run, commit, retry and rollback never depend
-- on an orphan file. The job carries the mapping, the settings, the
-- dry-run manifest, and the recovery snapshot.
-- import_job_rows: one row per imported data row (only rows with an
-- outcome worth tracking: failed rows and the rows a retry needs).
-- The job status machine (10 rows) + the row machine (4 rows)
-- = 14 new rows (state total 227 -> 241).
--
-- Three catalog tables the canonical model requires but the platform
-- did not have yet (§24 entities): inventory_records, seo_overrides,
-- product_media. The import creates them; the storefront renders
-- media/SEO in the §36 delight build — the job manifest says so,
-- the data is never claimed as rendered before then.
-- product_variants gains min_price_minor: the Prices sheet's
-- minimum_allowed_price, enforced by the margin-floor check (the
-- floor is max(policy floor, variant minimum)).

CREATE TABLE IF NOT EXISTS import_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID REFERENCES stores (id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('create', 'update', 'upsert', 'append_variants', 'stock_only', 'price_only', 'seo_only', 'media_only', 'supplier_mapping', 'translations', 'category_assignment', 'bundle_components', 'b2b_tier_prices')),
  status TEXT NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded', 'validating', 'awaiting_approval', 'approved', 'committing', 'done', 'failed', 'cancelled', 'rolled_back')),
  filename TEXT NOT NULL CHECK (char_length(btrim(filename)) BETWEEN 1 AND 255),
  content_type TEXT NOT NULL CHECK (char_length(btrim(content_type)) BETWEEN 1 AND 100),
  file_bytes BYTEA NOT NULL,
  file_sha256 TEXT NOT NULL CHECK (char_length(file_sha256) = 64),
  schema_version TEXT NOT NULL DEFAULT '1.1' CHECK (char_length(btrim(schema_version)) BETWEEN 1 AND 20),
  mapping JSONB NOT NULL DEFAULT '{}'::jsonb,
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  manifest JSONB,
  snapshot JSONB,
  idempotency_key TEXT NOT NULL,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS import_jobs_org_created_idx ON import_jobs (org_id, created_at DESC);
ALTER TABLE import_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_jobs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON import_jobs;
CREATE POLICY org_isolation ON import_jobs FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON import_jobs TO commerce_app;

CREATE TABLE IF NOT EXISTS import_job_rows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id UUID NOT NULL REFERENCES import_jobs (id) ON DELETE CASCADE,
  sheet TEXT NOT NULL CHECK (char_length(btrim(sheet)) BETWEEN 1 AND 50),
  row_number INTEGER NOT NULL CHECK (row_number >= 2),
  raw JSONB NOT NULL DEFAULT '{}'::jsonb,
  action TEXT CHECK (action IN ('create', 'update', 'unchanged', 'conflict', 'invalid', 'duplicate', 'skipped')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  error JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (job_id, sheet, row_number)
);
CREATE INDEX IF NOT EXISTS import_job_rows_job_idx ON import_job_rows (job_id, sheet, row_number);
ALTER TABLE import_job_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_job_rows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON import_job_rows;
CREATE POLICY org_isolation ON import_job_rows FOR ALL TO PUBLIC
  USING (EXISTS (SELECT 1 FROM import_jobs j WHERE j.id = import_job_rows.job_id AND j.org_id::text = current_setting('app.org_id', true)))
  WITH CHECK (EXISTS (SELECT 1 FROM import_jobs j WHERE j.id = import_job_rows.job_id AND j.org_id::text = current_setting('app.org_id', true)));
GRANT SELECT, INSERT, UPDATE, DELETE ON import_job_rows TO commerce_app;

CREATE TABLE IF NOT EXISTS inventory_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  location_id TEXT NOT NULL DEFAULT 'default' CHECK (char_length(btrim(location_id)) BETWEEN 1 AND 100),
  supplier_id UUID REFERENCES suppliers (id) ON DELETE SET NULL,
  available_quantity INTEGER NOT NULL DEFAULT 0 CHECK (available_quantity >= 0),
  reserved_quantity INTEGER NOT NULL DEFAULT 0 CHECK (reserved_quantity >= 0),
  lead_time_days INTEGER CHECK (lead_time_days IS NULL OR lead_time_days >= 0),
  inventory_policy TEXT NOT NULL DEFAULT 'deny_oversell' CHECK (inventory_policy IN ('deny_oversell', 'allow_oversell', 'track_only')),
  last_synced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (variant_id, location_id),
  CHECK (reserved_quantity <= available_quantity)
);
CREATE INDEX IF NOT EXISTS inventory_records_org_variant_idx ON inventory_records (org_id, variant_id);
ALTER TABLE inventory_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_records FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON inventory_records;
CREATE POLICY org_isolation ON inventory_records FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON inventory_records TO commerce_app;

CREATE TABLE IF NOT EXISTS seo_overrides (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  locale TEXT NOT NULL DEFAULT 'en' CHECK (char_length(btrim(locale)) BETWEEN 2 AND 10),
  meta_title TEXT CHECK (meta_title IS NULL OR char_length(meta_title) <= 200),
  meta_description TEXT CHECK (meta_description IS NULL OR char_length(meta_description) <= 300),
  canonical_path TEXT,
  slug TEXT,
  index_policy TEXT NOT NULL DEFAULT 'index' CHECK (index_policy IN ('index', 'noindex')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (product_id, locale)
);
CREATE INDEX IF NOT EXISTS seo_overrides_org_product_idx ON seo_overrides (org_id, product_id);
ALTER TABLE seo_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE seo_overrides FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON seo_overrides;
CREATE POLICY org_isolation ON seo_overrides FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON seo_overrides TO commerce_app;

CREATE TABLE IF NOT EXISTS product_media (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  variant_id UUID REFERENCES product_variants (id) ON DELETE CASCADE,
  source_url TEXT NOT NULL CHECK (char_length(btrim(source_url)) BETWEEN 1 AND 2000),
  asset_id TEXT,
  position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
  alt_text TEXT CHECK (alt_text IS NULL OR char_length(alt_text) <= 200),
  media_type TEXT NOT NULL DEFAULT 'image' CHECK (media_type IN ('image', 'video', 'model')),
  is_primary BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (product_id, source_url)
);
CREATE INDEX IF NOT EXISTS product_media_org_product_idx ON product_media (org_id, product_id, position);
ALTER TABLE product_media ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_media FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON product_media;
CREATE POLICY org_isolation ON product_media FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON product_media TO commerce_app;

ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS min_price_minor INTEGER CHECK (min_price_minor IS NULL OR min_price_minor >= 0);

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('import_jobs', NULL, 'uploaded'),
  ('import_jobs', 'uploaded', 'validating'),
  ('import_jobs', 'validating', 'awaiting_approval'),
  ('import_jobs', 'validating', 'failed'),
  ('import_jobs', 'awaiting_approval', 'approved'),
  ('import_jobs', 'awaiting_approval', 'cancelled'),
  ('import_jobs', 'approved', 'committing'),
  ('import_jobs', 'committing', 'done'),
  ('import_jobs', 'committing', 'failed'),
  ('import_jobs', 'done', 'rolled_back'),
  ('import_jobs', 'failed', 'validating'),
  ('import_jobs', 'done', 'validating'),
  ('import_job_rows', NULL, 'pending'),
  ('import_job_rows', 'pending', 'done'),
  ('import_job_rows', 'pending', 'failed'),
  ('import_job_rows', 'failed', 'done')
ON CONFLICT DO NOTHING;
