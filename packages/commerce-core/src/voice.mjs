// @botsteam-commerce/commerce-core — Wave 0068: Voice AI (owner voice assistant loop).
//
// The OWNER speaks, the assistant answers, a suggestion is spoken,
// the owner says haan/nahi by voice, and the plan executes — or
// refuses, exactly as the AI Manager would refuse it without the
// owner's yes. This is NOT the 0032 content voice (voice_assets:
// TTS descriptions / voice notes / voice search via ai_jobs).
//
// Fail-closed throughout:
//   - Only the 'test' provider exists. It transcribes nothing and
//     synthesises no audio: a turn records transcript NULL with
//     transcript_reason 'test_provider_no_transcription' and
//     audio_status 'test_provider_no_audio'. A missing transcript
//     or missing audio is recorded as missing — never faked.
//   - No raw audio bytes are ever stored: audio_ref is a reference
//     only (a key / URL the caller holds), capped at 500 chars.
//   - Approval goes through the EXISTING ai-manager flow
//     (requestApproval / decideApproval) and then executePlan.
//     There is no second approval path. A money step still needs
//     its own per-execution approval (approval_required) and an
//     observe_only policy still refuses everything
//     (ai_observe_only) — in both cases the suggestion stays
//     'spoken' and nothing executes.
//   - Hinglish transcripts are stored as given under 'hi'; no
//     language code is ever invented.
//   - Functions take (client, orgId, {...}) and NEVER BEGIN/COMMIT
//     (the caller owns the transaction), matching ai-manager.mjs.

import {
  walkMachine,
  MONEY_STEPS,
  requestApproval,
  decideApproval,
  transitionPlan,
  executePlan,
} from "./ai-manager.mjs";

export const KNOWN_VOICE_PROVIDERS = ["test"];
export const VOICE_LANGUAGES = ["hi", "en"];
export const VOICE_AUDIO_MIME_TYPES = [
  "audio/webm",
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/mp4",
  "audio/x-wav",
];
const VOICE_AUDIO_REF_MAX = 500;
const VOICE_TRANSCRIPT_MAX = 5000;

function voiceError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function loadVoiceSession(client, orgId, sessionId) {
  const { rows: [row] } = await client.query(
    "SELECT id, org_id, owner_id, language, status FROM voice_sessions WHERE id = $1 AND org_id = $2",
    [sessionId, orgId],
  );
  if (!row) throw voiceError("voice_session_not_found", "no such voice session");
  return row;
}

async function loadVoiceSuggestion(client, orgId, suggestionId) {
  const { rows: [row] } = await client.query(
    "SELECT id, org_id, session_id, plan_id, speakable_text, status FROM voice_suggestions WHERE id = $1 AND org_id = $2",
    [suggestionId, orgId],
  );
  if (!row) throw voiceError("voice_suggestion_not_found", "no such voice suggestion");
  return row;
}

async function insertVoiceTurn(client, orgId, { sessionId, direction, transcript = null, transcriptReason = null, audioRef = null, audioStatus = null, intent = null }) {
  const { rows: [turn] } = await client.query(
    `INSERT INTO voice_turns (org_id, session_id, direction, transcript, transcript_reason, audio_ref, audio_status, intent)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, org_id, session_id, direction, transcript, transcript_reason AS "transcriptReason",
       audio_ref AS "audioRef", audio_status AS "audioStatus", intent, created_at AS "createdAt"`,
    [orgId, sessionId, direction, transcript, transcriptReason, audioRef, audioStatus, intent],
  );
  return turn;
}

async function readVoiceSession(client, sessionId) {
  const { rows: [row] } = await client.query(
    "SELECT id, org_id, owner_id, language, status, created_at, updated_at FROM voice_sessions WHERE id = $1",
    [sessionId],
  );
  return row;
}

// ---- Sessions ----

export async function createVoiceSession(client, orgId, { language = "hi", ownerId = null } = {}) {
  if (!VOICE_LANGUAGES.includes(language)) throw voiceError("voice_language_unknown", `unknown voice language: ${language}`);
  const { rows: [session] } = await client.query(
    `INSERT INTO voice_sessions (org_id, owner_id, language)
     VALUES ($1, $2, $3)
     RETURNING id, org_id, owner_id, language, status, created_at AS "createdAt", updated_at AS "updatedAt"`,
    [orgId, ownerId, language],
  );
  return session;
}

// ---- Provider configs (fail-closed: only 'test' exists) ----

export async function connectVoiceProvider(client, orgId, { kind, provider }) {
  if (kind !== "stt" && kind !== "tts") throw voiceError("voice_kind_unknown", `unknown voice provider kind: ${kind}`);
  if (!KNOWN_VOICE_PROVIDERS.includes(provider)) throw voiceError("voice_provider_unknown", `unknown voice provider: ${provider}`);
  const { rows: [row] } = await client.query(
    `INSERT INTO voice_configs (org_id, kind, provider, status)
     VALUES ($1, $2, $3, 'active')
     ON CONFLICT (org_id, kind) DO UPDATE SET provider = EXCLUDED.provider, status = 'active', updated_at = now()
     RETURNING id, org_id, kind, provider, status, created_at AS "createdAt", updated_at AS "updatedAt"`,
    [orgId, kind, provider],
  );
  return row;
}

export async function getVoiceProviderConfig(client, orgId, kind) {
  const { rows: [row] } = await client.query(
    "SELECT id, org_id, kind, provider, status FROM voice_configs WHERE org_id = $1 AND kind = $2 AND status = 'active' LIMIT 1",
    [orgId, kind],
  );
  return row ?? null;
}

// ---- STT (test provider: records the attempt, transcribes nothing) ----

export async function transcribeVoiceAudio(client, orgId, { sessionId, audioRef, mimeType }) {
  const session = await loadVoiceSession(client, orgId, sessionId);
  if (typeof audioRef !== "string" || audioRef.trim().length === 0 || audioRef.length > VOICE_AUDIO_REF_MAX) {
    throw voiceError("voice_audio_ref_invalid", "audioRef must be a non-empty string of at most 500 characters");
  }
  if (!VOICE_AUDIO_MIME_TYPES.includes(mimeType)) {
    throw voiceError("voice_audio_type_unsupported", `unsupported audio type: ${mimeType}`);
  }
  const config = await getVoiceProviderConfig(client, orgId, "stt");
  if (!config) throw voiceError("voice_stt_not_configured", "no active STT provider is configured for this org");
  // walkMachine enforces the session state: only 'listening' may move
  // to 'transcribed'. Walk first so an illegal state writes no turn.
  await walkMachine(client, "voice_sessions", "voice_sessions", session.id, "transcribed");
  const turn = await insertVoiceTurn(client, orgId, {
    sessionId: session.id,
    direction: "in",
    transcript: null,
    transcriptReason: "test_provider_no_transcription",
    audioRef,
    audioStatus: "test_provider_no_audio",
  });
  return { turn, session: await readVoiceSession(client, session.id) };
}

// ---- Intent parsing (pure, deterministic, rule-based) ----

const VOICE_INTENT_TOKENS = {
  // Reject is checked before approve inside the first tier:
  // a stray 'nahi' must never be read as a yes for a money action.
  reject: {
    tokens: ["nahi", "nahin", "no", "reject", "mana", "नहीं", "नही"],
    phrases: ["mat karo", "मत करो"],
  },
  approve: {
    tokens: ["haan", "ha", "yes", "approve", "ok", "karo", "manzoor", "हाँ", "हां"],
    phrases: ["theek hai", "kar do", "ठीक है", "कर दो"],
  },
  status: {
    tokens: ["status", "haalat", "aaj", "order", "orders", "sale", "sales", "kitne", "bikri", "आज", "ऑर्डर", "बिक्री", "हालत"],
    phrases: [],
  },
  suggest: {
    tokens: ["suggestion", "sujhav", "sujhaav", "batao", "salah", "सुझाव", "बताओ", "सलाह"],
    phrases: ["kya karu"],
  },
};

function voiceIntentMatches(normalized, tokens, phrases) {
  const words = new Set(normalized.split(/[\s,.;:!?]+/).filter(Boolean));
  for (const token of tokens) if (words.has(token)) return token;
  for (const phrase of phrases) if (normalized.includes(phrase)) return phrase;
  return null;
}

export function parseVoiceIntent(transcript) {
  const normalized = String(transcript ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!normalized) return { intent: "unknown", matched: null, reason: "unknown_intent" };
  // Priority: approve/reject first, then status, then suggest.
  for (const intent of ["reject", "approve", "status", "suggest"]) {
    const { tokens, phrases } = VOICE_INTENT_TOKENS[intent];
    const matched = voiceIntentMatches(normalized, tokens, phrases);
    if (matched) return { intent, matched };
  }
  return { intent: "unknown", matched: null, reason: "unknown_intent" };
}

// ---- Status answer (real rows only; zero is a measured count) ----

function formatVoiceMinor(minor, currency) {
  const amount = (minor / 100).toFixed(2);
  if (currency === "INR") return `₹${amount}`;
  if (currency === "USD") return `$${amount}`;
  return `${amount} ${currency}`;
}

export async function answerVoiceStatus(client, orgId, { storeId = null } = {}) {
  const { rows: stores } = await client.query(
    "SELECT id, default_currency FROM stores WHERE org_id = $1 ORDER BY created_at ASC",
    [orgId],
  );
  const store = storeId ? stores.find((s) => s.id === storeId) : stores[0];
  if (!store) {
    return {
      ordersToday: 0,
      salesTodayMinor: 0,
      currency: null,
      reason: "no_store",
      replyText: "Abhi koi store nahi hai — pehle store banaiye, phir status poochhiye.",
    };
  }
  // created_at::date = CURRENT_DATE is evaluated in the DB session
  // timezone (Etc/UTC on the test DB) — 'today' means the
  // session-timezone date, never a guessed local date.
  const { rows: [row] } = await client.query(
    `SELECT COUNT(*)::int AS "ordersToday",
            COALESCE(SUM(o.total_minor), 0)::int AS "salesTodayMinor",
            MIN(o.currency) AS currency
       FROM merchant_orders o
       JOIN stores s ON s.id = o.store_id
      WHERE s.org_id = $1 AND s.id = $2 AND o.status = 'paid'
        AND o.created_at::date = CURRENT_DATE`,
    [orgId, store.id],
  );
  const ordersToday = row.ordersToday;
  const salesTodayMinor = row.salesTodayMinor;
  const currency = row.currency ?? store.default_currency;
  const replyText = ordersToday === 0
    ? "Aaj abhi tak koi paid order nahi aaya."
    : `Aaj ${ordersToday} paid order aaye, kul bikri ${formatVoiceMinor(salesTodayMinor, currency)} hai.`;
  return { ordersToday, salesTodayMinor, currency, reason: "ok", replyText };
}

// ---- Suggestions (derived from existing AI Manager plans) ----

export function speakableSuggestionText(plan) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const title = plan?.title ?? plan?.opportunityTitle ?? plan?.opportunity_title ?? `plan ${plan?.id ?? "unknown"}`;
  let text = `Plan: ${title}. Steps: ${steps.length}.`;
  if (steps.some((step) => MONEY_STEPS.has(step?.kind))) {
    text += " Is mein paise wala kaam hai — approval chahiye.";
  }
  return text;
}

export async function getVoiceSuggestions(client, orgId) {
  const { rows } = await client.query(
    `SELECT vs.id, vs.org_id AS "orgId", vs.session_id AS "sessionId", vs.plan_id AS "planId",
            vs.speakable_text AS "speakableText", vs.status, vs.created_at AS "createdAt",
            p.steps, o.title AS "opportunityTitle"
       FROM voice_suggestions vs
       JOIN ai_action_plans p ON p.id = vs.plan_id
       LEFT JOIN ai_opportunities o ON o.id = p.opportunity_id
      WHERE vs.org_id = $1 AND vs.status = 'spoken'
      ORDER BY vs.created_at DESC`,
    [orgId],
  );
  return rows;
}

export async function speakVoiceSuggestion(client, orgId, { sessionId, planId }) {
  const session = await loadVoiceSession(client, orgId, sessionId);
  const { rows: [plan] } = await client.query(
    `SELECT p.id, p.org_id, p.opportunity_id, p.steps, p.status, o.title AS "opportunityTitle"
       FROM ai_action_plans p
       LEFT JOIN ai_opportunities o ON o.id = p.opportunity_id
      WHERE p.id = $1 AND p.org_id = $2`,
    [planId, orgId],
  );
  if (!plan) throw voiceError("plan_not_found", "no such action plan");
  const speakableText = speakableSuggestionText({ ...plan, title: plan.opportunityTitle ?? undefined });
  // walkMachine enforces: only an 'answered' session may move to
  // 'awaiting_approval'. Walk first so a wrong state writes nothing.
  await walkMachine(client, "voice_sessions", "voice_sessions", session.id, "awaiting_approval");
  const { rows: [suggestion] } = await client.query(
    `INSERT INTO voice_suggestions (org_id, session_id, plan_id, speakable_text)
     VALUES ($1, $2, $3, $4)
     RETURNING id, org_id, session_id AS "sessionId", plan_id AS "planId",
       speakable_text AS "speakableText", status, created_at AS "createdAt"`,
    [orgId, session.id, plan.id, speakableText],
  );
  await insertVoiceTurn(client, orgId, {
    sessionId: session.id,
    direction: "out",
    transcript: speakableText,
    audioStatus: "text_reply_no_audio",
  });
  return { suggestionId: suggestion.id, speakableText };
}

// ---- Approve / reject (through the existing ai-manager flow) ----

async function findPendingVoiceSuggestion(client, orgId, sessionId) {
  // Prefer a suggestion spoken in this session; otherwise the
  // newest spoken suggestion in the org (the owner may approve in
  // a fresh session — the suggestion's own session is the one that
  // walks awaiting_approval -> approved -> executed).
  const { rows: [row] } = await client.query(
    `SELECT id FROM voice_suggestions
      WHERE org_id = $1 AND status = 'spoken'
      ORDER BY (session_id = $2) DESC, created_at DESC LIMIT 1`,
    [orgId, sessionId],
  );
  return row ?? null;
}

export async function approveVoiceSuggestion(client, orgId, { suggestionId, decidedBy = "owner_voice" }) {
  const suggestion = await loadVoiceSuggestion(client, orgId, suggestionId);
  if (suggestion.status !== "spoken") throw voiceError("voice_no_pending_suggestion", "there is no spoken suggestion waiting for a voice decision");
  const session = await loadVoiceSession(client, orgId, suggestion.session_id);
  if (session.status !== "awaiting_approval") {
    throw voiceError("invalid_transition", `voice_sessions cannot move from ${session.status} to approved`);
  }
  const { rows: [plan] } = await client.query(
    "SELECT id, steps, status FROM ai_action_plans WHERE id = $1 AND org_id = $2",
    [suggestion.plan_id, orgId],
  );
  if (!plan) throw voiceError("plan_not_found", "no such action plan");
  // The owner's voice yes, recorded through the EXISTING approval
  // flow — never a second approval path.
  const approval = await requestApproval(client, orgId, {
    action: "voice_approve_plan",
    risk: "high",
    summary: `Voice approval for plan ${plan.id} (suggestion ${suggestion.id}).`,
  });
  await decideApproval(client, orgId, approval.id, "approved", decidedBy);
  if (plan.status !== "approved") {
    await transitionPlan(client, orgId, plan.id, "approved");
  }
  let result;
  try {
    result = await executePlan(client, orgId, { planId: plan.id });
  } catch (err) {
    if (err?.code === "ai_observe_only") {
      // Nothing executed; the suggestion stays 'spoken'.
      return { executed: false, error: "ai_observe_only", planId: plan.id, suggestionId: suggestion.id };
    }
    throw err;
  }
  if (result.status !== "done") {
    const failed = result.results.find((r) => r.state === "failed");
    // A money step refused (approval_required) or a step failed:
    // nothing is marked approved/executed; the suggestion stays
    // 'spoken' and the plan can be approved again after the owner
    // decides the pending per-execution approval.
    return { executed: false, error: failed?.error ?? "plan_failed", planId: plan.id, suggestionId: suggestion.id, status: result.status, results: result.results };
  }
  // The approval itself is recorded in ai_approvals (requestApproval
  // / decideApproval above). The suggestion machine has no
  // approved -> executed edge — its legal success path is a single
  // spoken -> executed walk (4 edges total, see 0068_voice_ai.sql).
  await walkMachine(client, "voice_suggestions", "voice_suggestions", suggestion.id, "executed");
  await walkMachine(client, "voice_sessions", "voice_sessions", session.id, "approved");
  await walkMachine(client, "voice_sessions", "voice_sessions", session.id, "executed");
  return { executed: true, planId: plan.id, suggestionId: suggestion.id, status: result.status, results: result.results };
}

export async function rejectVoiceSuggestion(client, orgId, { suggestionId, decidedBy = "owner_voice" }) {
  const suggestion = await loadVoiceSuggestion(client, orgId, suggestionId);
  if (suggestion.status !== "spoken") throw voiceError("voice_no_pending_suggestion", "there is no spoken suggestion waiting for a voice decision");
  const session = await loadVoiceSession(client, orgId, suggestion.session_id);
  if (session.status !== "awaiting_approval") {
    throw voiceError("invalid_transition", `voice_sessions cannot move from ${session.status} to rejected`);
  }
  void decidedBy;
  await walkMachine(client, "voice_suggestions", "voice_suggestions", suggestion.id, "rejected");
  await walkMachine(client, "voice_sessions", "voice_sessions", session.id, "rejected");
  return { suggestionId: suggestion.id, status: "rejected" };
}

// ---- Transcript submit (owner-supplied transcript / text-input path) ----

export async function submitVoiceTranscript(client, orgId, { sessionId, transcript, language = null }) {
  if (typeof transcript !== "string" || transcript.trim().length === 0 || transcript.length > VOICE_TRANSCRIPT_MAX) {
    throw voiceError("voice_transcript_invalid", "transcript must be 1..5000 characters");
  }
  const session = await loadVoiceSession(client, orgId, sessionId);
  if (language !== null && !VOICE_LANGUAGES.includes(language)) {
    throw voiceError("voice_language_unknown", `unknown voice language: ${language}`);
  }
  if (session.status !== "created" && session.status !== "listening") {
    throw voiceError("invalid_transition", `voice_sessions cannot move from ${session.status} to transcribed`);
  }
  const { intent } = parseVoiceIntent(transcript);
  // created -> listening -> transcribed -> answered (there is no
  // direct created -> transcribed edge).
  if (session.status === "created") {
    await walkMachine(client, "voice_sessions", "voice_sessions", session.id, "listening");
  }
  await walkMachine(client, "voice_sessions", "voice_sessions", session.id, "transcribed");
  await walkMachine(client, "voice_sessions", "voice_sessions", session.id, "answered");
  await insertVoiceTurn(client, orgId, {
    sessionId: session.id,
    direction: "in",
    transcript: transcript.trim(),
    audioStatus: "text_input_no_audio",
    intent,
  });

  let replyText;
  if (intent === "status") {
    const status = await answerVoiceStatus(client, orgId, {});
    replyText = status.replyText;
  } else if (intent === "suggest") {
    const pending = await getVoiceSuggestions(client, orgId);
    replyText = pending.length > 0
      ? pending[0].speakableText
      : "Abhi koi suggestion nahi hai — pehle ek plan taiyaar hona chahiye, phir main sunaunga.";
  } else if (intent === "approve" || intent === "reject") {
    const pending = await findPendingVoiceSuggestion(client, orgId, session.id);
    if (!pending) {
      replyText = "Abhi koi pending suggestion nahi hai — pehle koi suggestion suniye, phir haan ya nahi kahiye.";
    } else if (intent === "approve") {
      const res = await approveVoiceSuggestion(client, orgId, { suggestionId: pending.id });
      replyText = res.executed
        ? "Ho gaya — plan approve karke execute kar diya."
        : `Approval ruk gaya: ${res.error} — paise wala kaam ya policy ke kaaran plan execute nahi hua.`;
    } else {
      await rejectVoiceSuggestion(client, orgId, { suggestionId: pending.id });
      replyText = "Theek hai — suggestion reject kar diya, kuch execute nahi hua.";
    }
  } else {
    replyText = "Samajh nahi aaya — koi action nahi liya. Status poochhiye ya suggestion maangiye.";
  }

  await insertVoiceTurn(client, orgId, {
    sessionId: session.id,
    direction: "out",
    transcript: replyText,
    audioStatus: "text_reply_no_audio",
    intent,
  });
  return { session: await readVoiceSession(client, session.id), intent, replyText };
}

// ---- TTS (test provider: records the text, synthesises no audio) ----

export async function speakVoiceReply(client, orgId, { sessionId, text }) {
  if (typeof text !== "string" || text.trim().length === 0 || text.length > VOICE_TRANSCRIPT_MAX) {
    throw voiceError("voice_reply_text_invalid", "reply text must be 1..5000 characters");
  }
  const session = await loadVoiceSession(client, orgId, sessionId);
  const config = await getVoiceProviderConfig(client, orgId, "tts");
  if (!config) throw voiceError("voice_tts_not_configured", "no active TTS provider is configured for this org");
  const turn = await insertVoiceTurn(client, orgId, {
    sessionId: session.id,
    direction: "out",
    transcript: text.trim(),
    audioStatus: "test_provider_no_audio",
  });
  return { audioStatus: "test_provider_no_audio", turnId: turn.id };
}
