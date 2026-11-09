# Owner Single-Chat UI (Wave 0071)

Wave 0071 adds one chat window for the owner to run everything from: the
owner types, the assistant answers from real rows, suggestions are listed,
and a "haan"/"nahi" approves or rejects through the EXISTING AI Manager
approval flow (`requestApproval` / `decideApproval`) and `executePlan`.
There is no second approval path and no chat-side execution of a money
step — a money step still refuses without its own per-execution approval
(`approval_required`) and an `observe_only` policy still refuses
everything (`ai_observe_only`).

Status: built + verified, pushed + deployed (see the Implementation
Report record for the push/CI/deploy numbers).
Through-0071 tree state: state total 758 (755 → 758), 70 migrations,
30 scheduler jobs (unchanged — this wave adds no scheduler job).
This document is the design + operations record for the wave.

## Design

### Principles

- **One brain, no second approval path.** The chat is a window onto the
  existing AI Manager, not a second brain. Approve / reject go through
  `decideApproval` + `executePlan`; suggestions come from the existing
  opportunities and pending approvals. The voice loop (0068) and the
  Telegram bot (0075) reuse the same engine function.
- **No new write path.** The chat creates no store, product, order, or
  campaign by itself. Every mutation runs through an existing engine
  behind an approval + `executePlan`. A creation request the chat cannot
  perform says so and points at the wizard (`create_store` refuses with
  a pointer to `/admin/stores/new`).
- **Deterministic, closed intent vocabulary.** Intent parsing is
  rule-based over a closed Hindi + English vocabulary (see below).
  Anything outside it is `unknown`: a helpful refusal, never an action.
  Reject beats approve when both words appear — a stray "nahi" must
  never be read as a yes for a money action.
- **Real rows only.** Status, order, store, and product answers come
  from real database rows. Zero rows is reported as zero with the date
  — never a guessed figure. Revenue is grouped per currency and never
  mixed.
- **Approve / reject disambiguation is exact.** 0 pending approves
  nothing, >1 refuses and lists them by id, exactly 1 decides that
  approval and executes its plan. The admin Approve / Reject buttons
  add two more checks: the named approval must be referenced by a
  message in THIS conversation and be the only pending approval.
- **The execution result is an explicit signal, not wording.**
  `postOwnerMessage` returns `executed: true` only on the single
  success path (the plan really ran to `done`). Every other path
  returns `executed: false`. The API returns the same field; the
  router keeps the old "Done — plan …" text-prefix check only as a
  defensive fallback.
- **Money is integer minor units.** No minor-unit field exists in any
  chat shape. Totals in replies are formatted from integer minor
  units per currency.
- **Replies are plain text.** No HTML is ever stored. Titles are
  derived from the first message (truncated), never invented.
- **Fail closed across orgs.** A conversation from another org reads
  as 404 with the same code as a missing one — existence is never
  leaked across orgs.

### Intent vocabulary (closed, deterministic)

| Intent | Trigger (examples) |
|---|---|
| `reject` | "nahi", "no", "reject", "mat karo", "नहीं" — checked FIRST |
| `help` | "help", "madad", "kya kar sakte ho" |
| `approve` | "haan", "yes", "approve", "ok", "kar do", "हाँ", "ठीक है" |
| `lookup_order` | "order ORD-000123" (a real order number is required) |
| `status_today` | a today word AND a metric word ("aaj ke orders", "today's sales") |
| `list_suggestions` | "suggestion batao", "koi sujhav do", "kya karun" |
| `create_store` | "nayi dukaan banao", "new store", "create a store" (refuses, points at the wizard) |
| `lookup_store` | "store Sharma", "dukaan Sharma" |
| `lookup_product` | "product Widget" |
| `unknown` | anything else — helpful refusal, no action |

### Engine

Engine: `packages/commerce-core/src/owner-chat.mjs`.

```js
parseOwnerChatIntent(text)
  // -> { intent, matched, reason? } — pure, deterministic, no DB

createConversation(client, orgId, { title })
  // -> conversation row ("New chat" until the first message names it)
listConversations(client, orgId)
  // -> newest first (updated_at DESC)
getConversation(client, orgId, conversationId)
  // -> { conversation, messages } — messages created_at ASC
archiveConversation(client, orgId, conversationId)
  // -> walks the owner_conversations machine (active <-> archived)

postOwnerMessage(client, orgId, conversationId, text)
  // -> { conversation, ownerMessage, aiMessage, intent, executed }
  // executed is true only when an approval's plan really ran to done.
  // executePlan runs under a SAVEPOINT: a refusal inside it (money
  // gate, observe_only) cannot abort the chat transaction — the
  // owner's yes/no decision stands and a failure reply is stored.
```

Functions take `(client, orgId, ...)` and NEVER BEGIN/COMMIT (the caller
owns the transaction), matching `ai-manager.mjs` and `voice.mjs`.

### Voice link

`voice_turns.conversation_id` (nullable, FK to `owner_conversations`,
ON DELETE SET NULL) is added by this wave's migration. Wave 0068
deliberately SKIPPED this FK — 0068 pushed before 0071, so
`owner_conversations` did not exist yet. A voice turn may link to the
owner conversation it belongs to; NULL when the turn has no
conversation. No machine rows: a voice turn has no state machine.

## API

Routes (owner-only, BearerAuth; an API-key caller gets 403 — no
`chat.*` API-key scope was added):

- `POST /v1/chat/messages` — `{ text, conversationId? }` → 201
  `{ conversationId, intent, replyText, messageId, executed, approvalId? }`.
  No `conversationId` creates one in the same transaction, so a failed
  post leaves no empty conversation behind.
- `GET /v1/chat/conversations/:conversationId` — 200, the conversation
  with messages in `created_at` ASC order.
- `GET /v1/chat/conversations?limit=&offset=` — 200, newest first,
  paginated (the page is cut in the router; the engine returns newest
  first).

Errors: empty/whitespace/missing text → 400 `validation_error`;
unknown conversation (or another org's) → 404
`owner_conversation_not_found`; unauthenticated → 401; customer →
403 on all three routes. The engine's `*_not_found` codes map to 404
via the generic `mapPgError` rule (any code ending `_not_found` → 404
with the code preserved) — this also moves the voice engine's
`*_not_found` codes from 500s to 404s, which is semantically correct.

OpenAPI: `owner-chat` tag, 3 `/v1/chat` paths, schemas
`ChatMessage`, `ChatConversation`, `ChatConversationDetail`,
`PostChatMessageBody`, `ChatMessageResponse`,
`ChatConversationListResponse`. Router ↔ OpenAPI contract is checked
by the API tests (routes = documented routes, no diff).

## Admin

Page: `/admin/chat` (`apps/storefront/src/chat-pages.mjs`), linked from
ADMIN_NAV as "Chat". A conversation list (newest first) + the selected
thread, owner messages on the right and AI messages on the left, plain
form POSTs (no JS framework, no websockets), a "New chat" button, and
Approve / Reject buttons on suggestion cards when the AI reply
references a pending approval.

- `GET /admin/chat` — the chat window (`chatPage`).
- `POST /admin/chat/new` — create a conversation, redirect to it.
- `POST /admin/chat/send` — post one owner message, redirect back.
- `POST /admin/chat/:id/approve` / `/admin/chat/:id/reject` — decide
  the named pending suggestion (only when it is still pending in this
  org, referenced by a message in this conversation, and the only
  pending approval — then the decision is posted as the owner's
  "haan"/"nahi" through the engine).

Permission: `chat.use` (RBAC, `rbac.mjs`). Owners always pass; a
non-owner member without the permission gets a 403 on every POST and
on the GET. Every write is audited via `writeAdminAudit`. All POSTs are
CSRF-checked by `handleAdmin` before dispatch, exactly as for the other
admin routes.

Suggestion cards: the engine's list-suggestions reply is plain text
listing pending approvals as `<uuid>: <action> — <summary>`. The page
extracts those UUIDs and renders a card only for the ones still
pending in this org (summary read back from the `ai_approvals` row —
never invented). A decided approval renders no buttons; its outcome is
already in the follow-up AI message text ("Done" + what changed, or
failure + reason).

## Migration

`packages/commerce-core/migrations/0071_owner_chat.sql` — 2 tables,
3 machine rows, state total 755 → 758:

- `owner_conversations` (id, org_id, title, status
  `active|archived`, created_at, updated_at) — machine NULL →
  active → archived → active. RLS ENABLED + FORCED, org isolation,
  GRANTs to `commerce_app`.
- `owner_messages` (id, org_id, conversation_id, role
  `owner|ai|system`, text, intent, action_plan_id, approval_id,
  execution_ref, created_at) — log rows, no machine. RLS ENABLED +
  FORCED, org isolation, GRANTs.
- `voice_turns.conversation_id` — nullable FK (see "Voice link"
  above) + index.

Registered in all three places: `MIGRATIONS` in `db-setup.mjs`,
`ALL_TABLES` (`owner_conversations`, `owner_messages`), and
`RELIABILITY_DRILL_MIGRATIONS` in `reliability-dr.mjs`. This wave
does NOT re-issue the scheduler CHECK — it inherits 0069's list (30
jobs, including `voice_suggestion_digest`), and adds no scheduler job.

## Tests

Per-file, on the combined tree (`commerce_test_chat`):

- `packages/commerce-core/src/owner-chat.test.mjs` — 15/15: migration
  (both tables, columns, RLS forced, state total), machine walk,
  intent parsing (closed Hindi + English vocabulary), posting +
  title derivation, `status_today` exact seeded counts per currency,
  suggestions (honest when empty), lookups from real rows, unknown
  intent, approve 0 / >1 / round-trip (suggestion → approve →
  execute → Done over real rows), money gate (refuses without
  approval; `nahi` rejects), money executes exactly once after the
  chat `haan`, per-org isolation, and the `voice_turns` FK (column
  exists + nullable, exactly one FK with ON DELETE SET NULL, NULL
  allowed, dangling id refused 23503, real id links). The `executed`
  flag is asserted true on both real-execution paths and false on the
  0-pending, >1-pending, and reject paths.
- `apps/api/src/chat-api.test.mjs` — 10/10: create/append, 400s, 404s,
  thread order, list pagination, cross-org 404s, auth (401/403), and
  the live approval-execution path (POST "haan" → 201,
  `executed: true`, "Done — plan …" reply, the alert row really
  created).
- `apps/storefront/src/chat-pages.test.mjs` — 13/13: no-session 404,
  renders the window, ADMIN_NAV link, new/send, empty refused,
  suggestion cards with Approve/Reject, approve executes + renders
  Done, reject decides + renders Rejected, cross-org invisible,
  non-owner 403s.

Full suite: see the Implementation Report record — CI on the pushed
tree is the authoritative gate.

## Honest NOT-done

- No streaming / websockets — plain form POSTs, the page reloads
  after each message.
- No voice input inside the chat window — voice is Wave 0068's
  separate loop; the two are linked only by the
  `voice_turns.conversation_id` FK.
- Typed approve/reject targets THE single pending approval — there is
  no "approve approval <id>" syntax in chat text. With >1 pending,
  the chat refuses and lists them; the admin buttons decide a named
  one (with the three checks above).
- `create_store` refuses from chat and points at the wizard — no
  chat-side store creation.
- No per-approval targeting, no multi-turn memory beyond the thread
  rows, no mobile app.
- No `chat.*` API-key scope — BearerAuth owner tokens only.

## Harshal-side gates

None. Chat UI only — no provider, key, or account is needed.
