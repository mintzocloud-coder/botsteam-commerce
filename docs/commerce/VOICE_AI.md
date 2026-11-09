# Voice AI — owner voice assistant loop (Wave 0068)

The owner talks; the store listens, answers, and — only with approval —
acts. Voice AI is a thin loop on top of the existing engine: a session
records turns, a rule-based intent parser reads the transcript, and any
actionable suggestion goes through the AI Manager approval flow. Voice
never executes anything on its own, and it never moves money.

## The loop

1. **Create a session** (`POST /v1/voice/sessions`, language `hi` by
   default, `en` also accepted). The session starts in `created`.
2. **Listen** — the owner speaks. Audio arrives as multipart/form-data
   (`POST /v1/voice/sessions/{sessionId}/audio`, 10 MB cap). The test
   provider stores no audio.
3. **Transcribe** — a transcript is submitted
   (`POST /v1/voice/sessions/{sessionId}/transcript`, max 5000 chars).
   With the test provider the turn records transcript NULL and
   `audio_status = 'test_provider_no_audio'`; a real provider would fill
   the transcript here.
4. **Answer** — the intent parser reads the transcript and the session
   answers (`answered`). Intents are rule-based and Hindi/Hinglish first:
   - **approve** — haan / ha / yes / approve / ok / karo / manzoor / हाँ / हां,
     "theek hai", "kar do"
   - **reject** — nahi / nahin / no / reject / mana / नहीं / नही, "mat karo"
     (checked **before** approve, so a "no" is never misread as a "yes")
   - **status** — status / haalat / aaj / order / orders / sale / sales /
     kitne / bikri (+ Devanagari)
   - **suggest** — suggestion / sujhav / sujhaav / batao / salah
     (+ Devanagari), "kya karu"
5. **Suggest** — a suggest intent creates a row in `voice_suggestions`
   (status `spoken`) linked to an AI Manager action plan.
6. **Approve or reject** — in the admin UI
   (`/admin/voice/sessions/:id`) or the API
   (`POST /v1/voice/sessions/{sessionId}/approve|reject`). Approving runs
   the existing approval flow; rejecting runs nothing.

## Session machine

`created → listening → transcribed → answered → awaiting_approval →
approved → rejected → executed | cancelled | failed`

Every transition is recorded (13 `voice_sessions` transition rows) and
every suggestion transition is recorded (4 `voice_suggestions` rows).
An invalid transition fails with `invalid_transition` (409).

## Provider interface — how a real STT/TTS provider plugs in later

`voice_configs` holds one row per kind (`stt` | `tts`) with a `provider`
name and a status (`active` | `disabled`). Today the only known provider
is `test` (`KNOWN_VOICE_PROVIDERS = ["test"]`).

A real provider plugs in **without a schema change**:

- add its name to `KNOWN_VOICE_PROVIDERS` and teach the engine its
  `transcribe` / `synthesize` calls (the engine calls the provider by
  kind, never by name, so the session machine, turns, suggestions, API,
  and admin UI do not change);
- connect it from `/admin/voice` (`POST /admin/voice/providers`, RBAC
  `voice.manage`) or `POST /v1/voice/sessions` config;
- the transcript flow stays the same: the provider fills `transcript`
  on the turn instead of the test provider's NULL +
  `audio_status = 'test_provider_no_audio'`.

Until a real provider is connected, the engine is **fail-closed**: an
unconfigured STT/TTS provider fails with `voice_stt_not_configured` /
`voice_tts_not_configured` (409). It never returns a fake transcript, a
fake reply, or a fake audio file.

## Approval → execution, with the money gate

A voice suggestion is a *proposal*, never an action. It stays `spoken`
until a human approves it in the admin UI or the API. Approval runs the
existing AI Manager approval flow (`approveVoiceSuggestion`), which
itself enforces the money gate: an action that needs approval or is
observe-only fails with `approval_required` / `ai_observe_only` (409)
and nothing executes. Voice can surface a suggestion; it can never
spend, refund, or move money on its own.

## Scheduler

`voice_suggestion_digest` (the 29th scheduler job) queues at most one
digest per day for spoken suggestions that are still awaiting a human
(idempotency key carries the date, so a repeat run queues nothing).
The digest uses the test notification provider: it is recorded, never
sent.

## Honest limits

- No live STT/TTS provider; no real audio is stored or transcribed.
- No real transcription — the test provider records transcript NULL
  with the named reason, never a hallucinated transcript.
- Hindi/Hinglish first: `hi` is the default language, `en` is also
  accepted; other languages fail with `voice_language_unknown` (400).
- Voice never executes and never moves money; every action goes through
  the human approval flow.
- A future follow-up (not part of this wave): linking a voice session to
  an owner-chat conversation (`conversation_id`, nullable) once the
  owner-chat work lands.

## Files

- `packages/commerce-core/migrations/0068_voice_ai.sql` — the 4 tables
- `packages/commerce-core/src/voice.mjs` (+ `voice.test.mjs`, 18 tests) —
  engine, intents, provider interface
- `apps/api/src/router.mjs`, `apps/api/src/schemas.mjs`,
  `apps/api/openapi.json`, `apps/api/src/multipart.mjs`
  (+ `multipart.test.mjs`, 4 tests), `apps/api/src/voice.test.mjs`
  (18 tests) — API routes and the audio upload reader
- `apps/storefront/src/admin.mjs`,
  `apps/storefront/src/voice-ai-pages.test.mjs` (8 tests) — admin UI
- `packages/commerce-core/src/scheduler.mjs` (+ `scheduler.test.mjs`) —
  the `voice_suggestion_digest` job
