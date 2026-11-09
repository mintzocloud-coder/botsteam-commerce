# Telegram Bot + Channel Monitoring (Wave 0075)

Owner talks to a Telegram bot; the bot runs the same brain as the owner
chat (Wave 0071). Launch channels are monitored for announced products;
each announcement is matched to the catalog/supplier offers and its live
stock is checked. Status: DONE + PUSHED + DEPLOYED on staging 9 Nov
2026 (wave commit `ac2a741a`, CI 42637627580, deploy 42637627690;
staging storefront 00043-zgl / api 00042-zhw). Pushed LAST (eighth),
after Wave 0074.

## What it is

Two parts, one wave:

1. **Owner bot.** Harshal messages the bot in Telegram ("ye products list
   karo", "stock check X", "stock report", "haan"/"nahi"). The bot answers
   from real rows, surfaces suggestions, and executes only through the
   existing approval flow (`requestApproval` / `decideApproval` /
   `executePlan`). There is no second brain and no second approval path.
2. **Channel monitoring.** The bot reads posts from launch channels it was
   added to as admin, parses product mentions (name, SKU, price), matches
   each to the catalog or supplier offers, checks live stock, and reports
   in-stock vs out-of-stock. An unmatched mention can be imported as a
   DRAFT product (approval-gated) — never auto-listed, never auto-ordered.

## Setup (Harshal-side gates — nothing here is provisioned by the wave)

1. Create the bot in Telegram via BotFather; put its token in the vault
   (vault:// ref only — never in chat, code, tests, or docs).
2. Add the bot as **admin** to each launch channel to monitor. A bot reads
   channel posts ONLY when it is an admin of that channel — this is a
   Telegram platform limit, not our gap. Third-party channels the bot was
   not added to CANNOT be monitored by a bot.
3. Set the webhook URL (or leave it unset and use the polling fallback —
   the `telegram_update_poll` scheduler job long-polls `getUpdates` only
   when no webhook is configured).

## Bot connection

- Registry: `telegram_bots` (one row per org; `token_ref` + optional
  `webhook_secret_ref`, both vault:// refs — plaintext is refused with
  `telegram_token_ref_invalid` and never stored).
- Webhook: `POST /webhooks/telegram` (auth-exempt, like the PSP webhook).
  Verifies the `X-Telegram-Bot-Api-Secret-Token` header with a timing-safe
  compare against the vault-resolved secret; wrong/missing secret → 401
  `telegram_webhook_unauthorized`, nothing processed. Intake dedupes on
  `update_id` (`UNIQUE(org_id, update_id)` — a re-delivered update is
  `already_seen`, never a second row or a second action).
- Owner binding: only the bound Telegram chat can issue commands.
  `telegram_chats` maps a Telegram chat id to one `owner_conversations`
  row (created at bind time, titled "Telegram"). Any other chat gets a
  polite refusal, nothing executes, and the refusal is audited
  (`telegram_commands`, `executed=false`, `chat_id` NULL). First
  `/start` from the owner's chat auto-binds; one active chat per org.
- Webhook secret/org resolution is **env-based** in this wave
  (`TELEGRAM_WEBHOOK_ORG_ID`, `TELEGRAM_BOT_TOKEN`,
  `TELEGRAM_WEBHOOK_SECRET` — the PSP-webhook precedent; no vault
  resolver or cross-org bot lookup exists in the tree). Consequence:
  **multi-org webhook routing is not possible with this design** — a
  deployment gate, recorded honestly. Unset org → fail-closed 401.
- Outbound sends (`sendTelegramMessage`) take an injectable fetch: tests
  pass a stub and NO real `api.telegram.org` call is ever made in tests.
  Without a configured bot, sends fail closed with
  `telegram_not_configured`. Every reply is recorded in
  `telegram_commands.reply` regardless of transport — the audit log is
  the proof surface.

## Commands (Telegram intent layer)

The bot's own parser handles only Telegram-specific intents; every
shared intent is delegated to the owner-chat engine
(`postOwnerMessage`, Wave 0071) so there is one brain:

| Intent | Example | What happens |
|---|---|---|
| `stock_check` | `stock check TG-100` / `stock check Handloom Scarf` | Resolves the product/SKU, checks live stock, replies in-stock (with available count) / out-of-stock / unknown + named reason |
| `stock_report` | `stock report` | Lists recent mentions (newest first) with stock status + counts by status — from `telegram_product_mentions` rows only |
| `list_products` | `ye products list karo: A, B, C` | Resolves each name to catalog products; creates DRAFT `telegram_listings` rows (one per product × every store × every MV channel web/agent/pos/manual); opens ONE approval for the batch; publish happens only after the owner's `haan` flows through `postOwnerMessage` → `decideApproval` → `executePlan` (`publish_telegram_listings` step kind) |
| `approve` / `reject` | `haan` / `nahi` | Delegated to `postOwnerMessage` — 0 pending approves nothing, >1 refuses and lists them, exactly 1 decides it |
| `status_today`, `list_suggestions`, `lookup_order`, `lookup_store`, `lookup_product`, `help` | — | Delegated to `postOwnerMessage` (real rows only, revenue per currency, never mixed) |
| unknown | anything else | Helpful refusal naming what the bot CAN do; no action |

`executed` is derived from the reply (`Done — plan` prefix +
`actionPlanId` presence) because `postOwnerMessage` returns no
`executed` boolean (Wave 0071 integration item, not this wave's).
Money actions refuse without approval, always (the `executePlan`
gates). Publish is NOT a money step, but it never happens without
the approval. Products have no state trigger, so draft → active is
a direct UPDATE + audit row (the design note's accepted fallback).

## Channel monitoring

- Registry: `telegram_monitored_channels` (`active` / `not_added` /
  `disabled`). A post arriving for a channel with no row auto-creates
  a `not_added` row so the owner can add it from admin — it is never
  monitored until `active`.
- Parser (deterministic, no ML): a post is split into lines/bullets. A
  line is a candidate mention if it contains a price pattern
  (₹|Rs.?|$ + number) OR an SKU pattern (`[A-Z0-9][A-Z0-9-]{3,}`) OR
  is a short standalone line (≤ 120 chars). `parsed_name` = line text
  trimmed (max 200 chars); `parsed_sku` = first SKU-pattern token or
  NULL; `parsed_price_minor` = integer minor units from the price token;
  currency from the symbol (₹→INR, $→USD, Rs→INR; ambiguous → NULL
  currency, never guessed). **One mention row per message**
  (`UNIQUE(org_id, channel_id, message_id)`): a multi-line post
  contributes its FIRST candidate line; the full post text is kept in
  `raw_text`.
- Matching is conservative: SKU = exact match on
  `supplier_products.supplier_sku` or a product variant sku; name =
  exact case-insensitive name equality ONLY. Anything else →
  `match_kind='none'`, never invented. Parsed fields are labelled
  `parsed_*` everywhere they render.
- Stock truth: ONLY catalog inventory (available − reserved, via
  `checkProductStock`, reusing the agentic `liveCatalogRows` logic) or
  the gated supplier adapter (`getAvailability` behind
  `requireCapability`; `capability_not_verified` → `unknown` with the
  named reason). A launch post is a LEAD, never a stock fact. No data
  → `stock_status='unknown'`, never guessed.
- Import-draft (`createImportDraft`, approval-gated): a DRAFT catalog
  product (`products.status='draft'`) on an owner-chosen store
  (`storeId` required), linked via `matched_product_id` (with
  `match_kind` staying `'none'`). A variant is created ONLY when the
  mention parsed both a SKU and a price (both real parsed data) — and
  it is created with status `'draft'`, never `'active'`. The import
  opens a pending `ai_approvals` row
  (`telegram_import_draft:<mentionId>`, risk medium, "draft only" in
  the summary). A second import of the same mention is refused with
  `telegram_mention_already_imported` — the guard reads the approval
  row, NOT `matched_product_id`, because ingest matching also sets
  `matched_product_id` (a second mention of the same name matches the
  first import's draft and must still be importable as its own draft
  with a distinct slug).
- Deliberate interpretation (flagged to the parent): the brief said
  "DRAFT supplier product", but `supplier_products` has no draft state
  and a mention names no supplier, so the import is a draft *catalog*
  product — the reviewable unit. Never auto-listed, never auto-ordered.
- No userbot: no MTProto user-account session is built in this wave.

## Scheduler

Exactly one job: `telegram_update_poll` (33rd job). Long-polls
`getUpdates` only when no webhook is configured; skips with reason
`telegram_poll_skipped_webhook_configured` when one is; no token →
fail-closed, the job never fails the run. Offset stored in
`telegram_bots.last_update_id` (pg returns BIGINT as a string — the
poll job coerces to `Number`; regression-covered).

## API routes (apps/api, OpenAPI `telegram` tag)

- `POST /v1/telegram/bots` / `GET /v1/telegram/bots` (register: vault://
  refs only; status `connected` after register — the engine walks the
  machine)
- `POST /v1/telegram/chats/bind` (idempotent; second chat → 409
  `telegram_chat_already_bound`)
- `POST /v1/telegram/channels` / `GET /v1/telegram/channels`
  (`not_added` vs `active` by `isAdmin`)
- `GET /v1/telegram/mentions` (paginated; filters `channel_id`,
  `stock_status`)
- `POST /v1/telegram/mentions/:mentionId/import-draft` (requires
  `storeId`; returns the draft product + pending `approvalId` /
  `approvalStatus`)
- `POST /webhooks/telegram` (public; see Bot connection above)
- Router↔OpenAPI contract exact (87 = 87 at build time).

## Admin page (`/admin/telegram`, `telegram.manage`)

Bot status + BotFather steps (vault://-only rule stated on the page;
the token value is never rendered) + bound owner chat (bind/revoke) +
monitored channels (status + why a channel is not monitored: the bot
must be admin) + mentions (parsed fields per-currency, match kind,
stock + source + checked-at) + import-draft (store required) +
command audit log + listings. All 7 POSTs are `telegram.manage`-guarded
(CSRF + `writeAdminAudit`); the page renders a pending notice and every
write fails closed with `telegram_tables_not_installed` if the 0075
tables are absent. No publish route exists — publishing is
approval-flow only.

## Tests

- `telegram.test.mjs` 13/13, `telegram-monitor.test.mjs` 5/5 (both on
  `commerce_test_tg_a`)
- `telegram-api.test.mjs` 15/15 + 1 skipped (the 503-unavailable test —
  correctly skipped once the engine landed; `commerce_test_tg_b`)
- `telegram-pages.test.mjs` 10/10 (`commerce_test_tg_c`; fixture DDL
  removed at integration — the file now runs against the real
  migration 0075)
- Full suite: [coordinator fills in after the merged run].

## Honest limits

- No live Telegram verification in this wave: no real bot token, no
  real channel, no live `api.telegram.org` call — everything is proven
  on stubs + the test provider pattern. Live behaviour needs the
  Harshal-side gates (BotFather token to vault, bot as channel admin,
  webhook URL).
- Multi-org webhook routing is not possible with the env-based design
  (single-org deployment gate).
- One mention per message (first candidate line only).
- `update.channel_post` routing lives in the router, not in the
  engine's `handleTelegramUpdate` (message-text only) — a structural
  note, not a behaviour gap; both paths are tested.
- Name matching is exact-equality only: a name+price on one line will
  not name-match (the whole line is `parsed_name`), so SKU lines and
  short standalone lines match best.
- The engine cannot resolve vault refs itself (llm.mjs precedent) —
  callers pass `resolveSecret`; without one, sends/verification fail
  closed with `telegram_vault_unresolvable`.
