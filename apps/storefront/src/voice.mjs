// @botsteam-commerce/storefront — voice AI (Phase 6 workstream H).
//
// Voice product descriptions (TTS), voice search (ASR) and voice
// notes, on the standing Sutra stack (Indic-Parler-TTS +
// faster-whisper). Hindi/Hinglish first — the store's customers
// speak the owner's language, not just English.
//
// THE AUDIO RULE: the test adapter returns the text that WOULD be
// spoken and no audio, so the voice flow (draft -> approve ->
// publish -> render) is testable with no TTS model and no audio
// storage. A voice asset is born 'draft' and only a 'published'
// one renders on the storefront — the owner reviews every voice
// asset first. The PDP renders the transcript (the narration
// script / the note) and an audio player only when an audio_url
// exists — never a dead player. Voice search writes no asset: the
// query is transcribed by an ai_job and the visitor is redirected
// to /search?q=<transcript>; the transcription job is the trail.

import { escapeHtml } from "./render.mjs";
import {
  SUPPORTED_LOCALES,
  draftVoiceDescriptionSchema,
  draftVoiceNoteSchema,
} from "@botsteam-commerce/commerce-core";
import { createAiJob, transitionAiJob } from "../../../packages/ai/src/jobs.mjs";
import { createTestProvider } from "../../../packages/ai/src/test-provider.mjs";

const SUBJECT_TABLES = { product: "products", page: "pages", post: "posts", store: "stores" };
const SUBJECT_TEXT_FIELDS = {
  product: ["name", "description"],
  page: ["title"],
  post: ["title", "body"],
  store: ["name"],
};

/** The subject's own text (what a voice description speaks by default). */
async function subjectText(client, storeId, subjectType, subjectId) {
  const table = SUBJECT_TABLES[subjectType];
  const fields = SUBJECT_TEXT_FIELDS[subjectType];
  const { rows: [row] } = await client.query(
    `SELECT ${fields.join(", ")} FROM ${table} WHERE id = $1 AND store_id = $2`,
    [subjectId, storeId],
  );
  if (!row) return null;
  return fields.map((f) => row[f]).filter(Boolean).join(". ").slice(0, 5000) || null;
}

async function runJob(client, orgId, storeId, kind, input, call) {
  const job = await createAiJob(client, orgId, { storeId, kind, provider: "test", input });
  await transitionAiJob(client, job.id, "running");
  try {
    const out = await call();
    await transitionAiJob(client, job.id, "succeeded", { output: out, costMinor: 0 });
    return { job, out };
  } catch (err) {
    await transitionAiJob(client, job.id, "failed", { error: err.message });
    throw err;
  }
}

/**
 * Draft a voice description (TTS) for a subject. The spoken text is
 * the given text, or the subject's own text by default. Returns the
 * asset (born draft) and the job id.
 */
export async function draftVoiceDescription(client, orgId, input) {
  const parsed = draftVoiceDescriptionSchema.parse(input);
  const text = parsed.text ?? await subjectText(client, parsed.storeId, parsed.subjectType, parsed.subjectId);
  if (!text) throw new Error("That subject does not exist.");
  const { job, out } = await runJob(client, orgId, parsed.storeId, "speech", { text, language: parsed.language }, () =>
    createTestProvider().speak({ text, language: parsed.language }),
  );
  const { rows: [row] } = await client.query(
    `INSERT INTO voice_assets (org_id, store_id, subject_type, subject_id, kind, language, transcript, audio_url, status, ai_job_id)
     VALUES ($1, $2, $3, $4, 'tts', $5, $6, NULL, 'draft', $7) RETURNING id, kind, status`,
    [orgId, parsed.storeId, parsed.subjectType, parsed.subjectId, parsed.language, out.text, job.id],
  );
  return { asset: row, jobId: job.id };
}

/**
 * Draft a voice note (ASR): the owner's spoken note on a subject,
 * transcribed from the given audio reference. Returns the asset
 * (born draft) and the job id.
 */
export async function draftVoiceNote(client, orgId, input) {
  const parsed = draftVoiceNoteSchema.parse(input);
  const text = await subjectText(client, parsed.storeId, parsed.subjectType, parsed.subjectId);
  if (!text) throw new Error("That subject does not exist.");
  const { job, out } = await runJob(client, orgId, parsed.storeId, "transcribe", { audioRef: parsed.audioRef }, () =>
    createTestProvider().transcribe({ audioRef: parsed.audioRef }),
  );
  const { rows: [row] } = await client.query(
    `INSERT INTO voice_assets (org_id, store_id, subject_type, subject_id, kind, language, transcript, audio_url, status, ai_job_id)
     VALUES ($1, $2, $3, $4, 'voice_note', $5, $6, NULL, 'draft', $7) RETURNING id, kind, status`,
    [orgId, parsed.storeId, parsed.subjectType, parsed.subjectId, parsed.language, out.text, job.id],
  );
  return { asset: row, jobId: job.id };
}

/** Transcribe a voice-search query (no asset row — the search URL is the result, the job is the trail). */
export async function transcribeSearchQuery(client, orgId, { storeId, audioRef }) {
  const { out } = await runJob(client, orgId, storeId, "transcribe", { audioRef }, () =>
    createTestProvider().transcribe({ audioRef }),
  );
  return out.text;
}

/** Published voice assets for a subject, oldest first. Drafts never resolve. */
export async function getPublishedVoiceAssets(client, storeId, subjectType, subjectId) {
  const { rows } = await client.query(
    `SELECT kind, language, transcript, audio_url FROM voice_assets
      WHERE store_id = $1 AND subject_type = $2 AND subject_id = $3 AND status = 'published'
      ORDER BY created_at`,
    [storeId, subjectType, subjectId],
  );
  return rows;
}

/** Move a voice asset along its machine; null when it is not this org's or the edge does not exist. */
export async function transitionVoiceAsset(client, orgId, assetId, toStatus) {
  const { rows: [row] } = await client.query(
    "SELECT id, status FROM voice_assets WHERE id = $1 AND org_id = $2",
    [assetId, orgId],
  );
  if (!row) return null;
  const { rows: [edge] } = await client.query(
    "SELECT 1 FROM state_transitions WHERE entity = 'voice_assets' AND from_status IS NOT DISTINCT FROM $1 AND to_status = $2",
    [row.status, toStatus],
  );
  if (!edge) return null;
  const { rows: [updated] } = await client.query(
    "UPDATE voice_assets SET status = $2, updated_at = now() WHERE id = $1 RETURNING id, kind, status",
    [assetId, toStatus],
  );
  return updated;
}

function languageName(code) {
  return SUPPORTED_LOCALES.find((l) => l.code === code)?.name ?? code;
}

/** PDP section for published voice assets; empty when there are none. The player renders only when audio exists. */
export function renderVoiceSection(assets) {
  if (!assets || assets.length === 0) return "";
  const parts = assets.map((a) => {
    const heading = a.kind === "tts" ? "Voice description" : "Owner's note";
    const audio = a.audio_url ? `<p><audio controls src="${escapeHtml(a.audio_url)}"></audio></p>` : "";
    return `<section class="voice"><h2>${heading} (${escapeHtml(languageName(a.language))})</h2>${audio}<p lang="${escapeHtml(a.language)}">${escapeHtml(a.transcript)}</p></section>`;
  });
  return parts.join("\n");
}
