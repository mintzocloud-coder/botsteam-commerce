-- 0030_translations.sql — Phase 6 AI Suite workstream E: entire store in your own language.
--
-- Locale framework (§17 multi-locale, was MISSING): a store enables
-- languages (store_locales — English plus the 22 scheduled languages
-- IndicTrans2 covers), and AI translation jobs draft translations of
-- product names/descriptions, collection/page titles and blog post
-- titles/bodies (translations). Machine translation is a draft until
-- a human approves it — a wrong translation on a PDP is a wrong
-- product — so a translation is born 'draft' and only a 'published'
-- one ever renders, via draft -> approved -> published
-- (draft/approved -> rejected). One live translation per (subject,
-- field, locale): the partial unique index frees the slot when the
-- old one is rejected, so the owner can re-draft.
--
-- The test adapter translates deterministically ([TEST:hi] text);
-- the real adapter is IndicTrans2 (standing Sutra decision). No
-- keys are involved in this slice.

CREATE TABLE IF NOT EXISTS store_locales (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  locale VARCHAR(10) NOT NULL CHECK (locale ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  is_default BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, locale)
);
CREATE INDEX IF NOT EXISTS store_locales_store_idx ON store_locales (store_id);
ALTER TABLE store_locales ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_locales FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON store_locales;
CREATE POLICY org_isolation ON store_locales FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON store_locales TO commerce_app;

CREATE TABLE IF NOT EXISTS translations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('product', 'collection', 'page', 'post')),
  subject_id UUID NOT NULL,
  field TEXT NOT NULL CHECK (field IN ('name', 'description', 'title', 'body')),
  locale VARCHAR(10) NOT NULL CHECK (locale ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  source_text TEXT NOT NULL CHECK (char_length(btrim(source_text)) BETWEEN 1 AND 10000),
  translated_text TEXT NOT NULL CHECK (char_length(btrim(translated_text)) BETWEEN 1 AND 10000),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'published', 'rejected')),
  ai_job_id UUID REFERENCES ai_jobs (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS translations_subject_idx ON translations (subject_type, subject_id, field, locale);
CREATE UNIQUE INDEX IF NOT EXISTS translations_one_live_idx ON translations (subject_type, subject_id, field, locale) WHERE status <> 'rejected';
ALTER TABLE translations ENABLE ROW LEVEL SECURITY;
ALTER TABLE translations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON translations;
CREATE POLICY org_isolation ON translations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON translations TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('translations', NULL, 'draft'),
  ('translations', 'draft', 'approved'),
  ('translations', 'draft', 'rejected'),
  ('translations', 'approved', 'published'),
  ('translations', 'approved', 'rejected')
ON CONFLICT DO NOTHING;
