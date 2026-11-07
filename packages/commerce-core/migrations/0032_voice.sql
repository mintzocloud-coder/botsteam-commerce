-- 0032_voice.sql — Phase 6 AI Suite workstream H: voice AI.
--
-- Voice product descriptions (TTS), voice search (ASR) and voice
-- notes, on the standing Sutra stack (Indic-Parler-TTS +
-- faster-whisper). Hindi/Hinglish first — the store's customers
-- speak the owner's language, not just English.
--
-- - voice_assets: a spoken thing attached to a subject. kind 'tts'
--   is a voice description of a product / page / post (the text
--   that would be spoken, in the chosen language); kind
--   'voice_note' is the owner's spoken note on a subject, transcribed
--   by ASR. Both are born 'draft' and only a 'published' one renders
--   on the storefront — the owner reviews every voice asset first.
-- - audio_url is NULL until a real TTS provider is connected: the
--   test adapter returns the text that WOULD be spoken and no audio,
--   so the voice flow (draft -> approve -> publish -> render) is
--   testable with no TTS model and no audio storage. The PDP renders
--   the transcript (the narration script / the note) and an audio
--   player only when an audio_url exists — never a dead player.
-- - Voice search does NOT write a voice_asset: the query is
--   transcribed by an ai_job and the visitor is redirected to
--   /search?q=<transcript>. The transcription job is the audit trail.
--
-- The test adapter speaks/transcribes deterministically ([TEST]
-- tagged). No keys are involved in this slice.

CREATE TABLE IF NOT EXISTS voice_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('product', 'page', 'post', 'store')),
  subject_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('tts', 'voice_note')),
  language VARCHAR(5) NOT NULL DEFAULT 'en',
  transcript TEXT NOT NULL CHECK (char_length(btrim(transcript)) BETWEEN 1 AND 5000),
  audio_url TEXT,
  duration_seconds INTEGER,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'published', 'rejected')),
  ai_job_id UUID REFERENCES ai_jobs (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voice_assets_subject_idx ON voice_assets (store_id, subject_type, subject_id, status);
ALTER TABLE voice_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_assets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON voice_assets;
CREATE POLICY org_isolation ON voice_assets FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON voice_assets TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('voice_assets', NULL, 'draft'),
  ('voice_assets', 'draft', 'approved'),
  ('voice_assets', 'draft', 'rejected'),
  ('voice_assets', 'approved', 'published'),
  ('voice_assets', 'approved', 'rejected')
ON CONFLICT DO NOTHING;
