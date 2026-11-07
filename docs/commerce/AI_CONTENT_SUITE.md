# AI Content & Growth Suite — design (2026-11-07, Harshal: "ye sab bhi add karna")

Eight features, all AI-generated, added to the Master Spec program as a new
spec phase (Phase 6). Every feature follows the same rules as the rest of
the build: real data only, tested on real Postgres + real HTTP, CI green
before it counts as done.

## The rules (non-negotiable)

1. **Draft first, owner approves.** Every AI-generated thing is born a
   draft and goes live only after an owner approves it in /admin — the
   same rule as blog posts (draft first) and reviews (pending until
   approved). Nothing AI writes ever publishes itself.
2. **No fake anything.** Reviews stay human, verified-purchase only —
   AI never writes a review. AI never invents a price, a discount, a
   delivery date, a stock number, or a legal claim. An invoice is
   computed from the order + ledger, never drafted by a language model.
3. **Providers behind an interface, secrets in the vault.** The AI
   service is a provider interface with a test adapter (the P3-01 PSP
   pattern): the test adapter produces deterministic placeholder
   content so the whole pipeline is built and tested with no keys.
   Real providers connect through vault:// refs only (P1-10) — no key
   ever lives in the DB or the repo.
4. **No money movement.** Ad optimisation recommends and drafts; it
   never spends, never raises a budget, never launches a campaign
   without the owner's explicit yes and an approved limit.

## Provider map (what exists today)

| Need | Provider | State |
|---|---|---|
| Text (A+ drafts, size-chart drafts, translations, competitor summaries, ad copy) | Azure OpenAI `gpt-5-mini` (credential `custom.azure-openai`) | CHOSEN by Harshal 7 Nov — but the stored key is REJECTED (401 on every call incl. gpt-5-mini chat, verified 7 Nov ~21:20 IST; `api-key` header confirmed attached, so it is the key, not the request). Reconnect requested; text generation is UNAVAILABLE until the key is replaced. |
| Text, open-model path | Sarvam-30B (Indic-first) via vLLM/Ollama — the standing Sutra decision (17 Oct 2026) | Design only; needs a serving host |
| Translation (all 22 scheduled languages) | IndicTrans2 — the standing Sutra decision | Design only |
| Voice (TTS + ASR) | Indic-Parler-TTS + faster-whisper — the standing Sutra decision | Design only |
| Image / logo / video | Azure OpenAI (DALL-E / gpt-image-1) | CHOSEN by Harshal 7 Nov ("Azure se hi image/video bhi try karo") — deployments UNVERIFIED: the key is rejected, so no deployment list or probe could run; check again after the reconnect. Video has no Azure model named yet — re-check at build time. |

## Workstreams (build order)

### A. Foundation — AI generation service (key-free, first)
New package `packages/ai/`: a provider interface (`generateText`,
`generateImage`, `generateVideo`, `speak`, `transcribe`, `translate`)
plus a test adapter and a job/state machine (`ai_jobs`,
`ai_contents`: draft → approved → published / rejected, RLS FORCED,
audited). Every later workstream is a caller of this service, so a
provider swap never touches a feature.

### B. Invoice generation (key-free, deterministic) — DONE (2026-11-07)
Invoices from order + ledger data only: HTML + printable/PDF, order
number, line items, freight/tax/discount, per-currency totals,
and the tax of the order's country — VAT, GST, sales tax, whatever
the store's tax rule for that country names — plus the destination
country. On /account order pages and /admin orders. No AI in the
numbers — AI may draft nothing here; the document is exact or it
does not exist.

Built: migration 0027 (`invoices`, snapshot at issue, INV-
sequence, issued -> voided, RLS FORCED; state total 126) +
`apps/storefront/src/invoices.mjs` (first view issues, idempotent;
printable HTML; void audited) + customer route
GET /account/orders/:id/invoice + admin route
GET /admin/orders/:id/invoice + POST void. 4 tests green on real PG
+ real HTTP; suite 304 pass / 0 fail; scaffold 143; commit
`f951c7b9`, CI green. No GSTIN shown — none exists yet, and an
invoice never invents one.

Follow-up 7 Nov 17:24 IST (Harshal: worldwide launch — the invoice
must show the tax of the order's country, not GST-only): migration
0029 adds `tax_country` (the priced quote's destination country) +
the destination on the printed invoice. A GB order shows UK VAT 20%,
an IN order shows GST 18% — 5 tests green, suite 308 pass / 0 fail.
No tax registration number (GSTIN / VAT number) is shown — none
exists yet, and an invoice never invents one; that number is a
separate owner-supplied field for when Harshal wants it printed.

### C. Size chart (key-free data model + AI draft) — DONE (2026-11-07)
`size_charts` per category with default measurements, per-product
overrides; AI drafts the chart from product attributes + supplier
data, owner approves; renders on the PDP. Wrong sizes are the #1
return reason — the chart must come from real measurements, and the
AI draft is a starting point, never the source of truth.

Built: migration 0028 (`size_charts` + `size_chart_rows` +
`product_size_charts`, draft -> approved -> published, RLS FORCED;
state total 131) + `apps/storefront/src/size-charts.mjs`
(category default + product override resolution, AI draft via the
ai service with a job trail, PDP table render) + admin list/new/
detail/approve/publish/reject/assign. 3 tests green on real PG +
real HTTP; suite 307 pass / 0 fail; scaffold 145; commit
`9531f742`, CI green. The AI suggests sizes and measurement names
only — it never invents a number.

### D. A+ content — Amazon-style rich product pages
Rich PDP modules (feature banners, comparison tables, image+text
blocks, brand story) stored as content blocks, AI-drafted from the
product's real data, owner-approved, rendered on the PDP. Every claim
in a module must trace to a product field — the generator may reword,
never invent.

Built: NO new migration — an A+ set is an `ai_contents` row (kind
`a_plus`, subject a product), so the draft -> approved -> published
machine from workstream A applies with no new state rows (state
total stays 131). `apps/storefront/src/a-plus.mjs` (draft: the AI
writes only the brand-story prose from the product's real facts, the
banner headline is the product name and the comparison rows are the
real price / brand / category / SKU; job walks queued -> running ->
succeeded with a [TEST]-tagged output) + PDP render (published sets
only; a malformed body never renders) + /admin/a-plus (draft,
approve, publish, reject, all audited). 4 tests green on real PG +
real HTTP; suite 312 pass / 0 fail; scaffold 147.

### E. Entire store in your own language
Locale framework (§17 multi-locale, currently MISSING): store
locales, AI translation jobs (IndicTrans2) for product names,
descriptions, pages and blog posts, owner reviews each translation,
language switcher on the storefront. Machine translation is a draft
until a human approves it — a wrong translation on a PDP is a wrong
product.

Built: migration 0030 (`store_locales` — English + the 22 scheduled
languages IndicTrans2 covers — + `translations`, RLS FORCED, machine
draft -> approved -> published / rejected, 5 rows, state total 131
-> 136). `apps/storefront/src/translations.mjs` (enable a language
— idempotent; set the store default; resolveLocale — requested when
enabled, else the store default, else 'en'; draftTranslation —
language must be enabled first, one live translation per field +
language, job walks queued -> running -> succeeded with a
[TEST:hi]-tagged output; published texts only ever render).
Storefront renders published translations on the PDP (name +
description, with a language switcher) and on collection pages
(title + product names). Carried: /shop, search and other listings
still render English — the next slice wires the same one-query
helper (`applyProductTranslations`) into them. 5 tests green on real
PG + real HTTP; suite 317 pass / 0 fail; scaffold 149.

### F. Competitor research
Research jobs + findings store (`competitor_reports`): price and
assortment tracking for named competitors, change alerts, gap
analysis (what they sell that we don't, at what price). Live data
comes from sources Harshal approves — no scraping against a site's
terms; the framework ships first with manual entry + the test
adapter, live connectors follow per source.

Built: migration 0031 (`competitors` + `competitor_products` +
`competitor_prices` + `competitor_reports`, RLS FORCED; report
machine draft -> approved -> published / rejected, 5 rows, state
total 136 -> 141). `apps/storefront/src/competitor-research.mjs`
(add a named competitor, pause/resume; enter their assortment and
link an item to our product when it is the same item; record price
observations; draft a report — price_check compares our variant
price with the latest recorded observation and computes the change
against the previous one, assortment lists the entered products,
gap lists the unlinked ones and says so plainly when there are
none). Every number in a report comes from stored rows; the AI
writes only the summary prose from those findings, test-tagged.
Reports are admin-only — a buyer never sees competitor data. Live
connectors follow only when Harshal approves a source. 5 tests
green on real PG + real HTTP; suite 322 pass / 0 fail; scaffold
151.

### G. Image, logo and video generation
Provider interface + asset storage + approval flow; the test adapter
produces placeholder SVGs/storyboards so the pipeline is testable
with no keys. Real generation needs a provider + keys and a spend
cap — video especially is expensive per second, so every generation
is budgeted (P1-09 budgets) and logged.

### H. Voice AI
Voice product descriptions (TTS), voice search (ASR) and a voice
assistant on the storefront, on the standing Sutra stack
(Indic-Parler-TTS + faster-whisper). Hindi/Hinglish first — the
store's customers speak the owner's language, not just English.

Built: migration 0032 (`voice_assets`, RLS FORCED; machine draft
-> approved -> published / rejected, 5 rows, state total 141 ->
146). `apps/storefront/src/voice.mjs` (draft a voice description —
the spoken text is the product's own text by default, or given
text; draft a voice note — the owner's spoken note transcribed
from an audio reference; voice search — the query is transcribed
and the visitor is redirected to /search?q=<transcript>, no asset
row, the transcription job is the trail). The test adapter returns
the text that WOULD be spoken and no audio, so the flow is what is
tested; the PDP renders the transcript and an audio player only
when an audio_url exists — never a dead player. Real audio arrives
when a TTS provider (Indic-Parler-TTS) is connected. 5 tests green
on real PG + real HTTP; suite 327 pass / 0 fail; scaffold 153.

### I. All advertisement platform optimising
Recommendations engine over P5 analytics (needs Phase 3 analytics):
budget shifts, bid/creative suggestions, underperforming-campaign
flags, drafted ad copy from A+ content. Live optimisation needs ad
platform accounts (Meta/Google) + keys — BLOCKED_EXTERNAL until
Harshal connects them — and never spends without an approved limit.

Built: migration 0033 (`ad_campaigns` + `ad_metrics` +
`ad_recommendations`, RLS FORCED; recommendation machine draft ->
approved -> applied / rejected, 5 rows, state total 146 -> 151).
`apps/storefront/src/ad-optimisation.mjs` (add a campaign; record
a day's metrics by hand from the platform dashboard — one row per
campaign per day, upsert; generate recommendations — COMPUTED from
stored metrics: spending with zero conversions -> underperforming,
CTR below 1% on 1000+ impressions -> creative, ROAS above 3 ->
budget_shift, each "consider" only, never a change; draft ad copy
from the product's real facts, published A+ content when it
exists). Phase 3 P5 analytics does not exist yet, so the engine
works on entered metrics; live sync follows only when Harshal
connects an ad account. 5 tests green on real PG + real HTTP;
suite 332 pass / 0 fail; scaffold 155. Phase 6 is now complete:
A, B, C, D, E, F, H, I done (G dropped per Harshal).

## Sequencing
Foundation (A) → invoice (B) → size chart (C) → A+ content (D) →
language (E) → competitor research (F) → image/logo/video (G) →
voice (H) → ad optimisation (I, after Phase 3 analytics). Workstreams
B–E are key-free and buildable now; G needs the provider choice; I
needs ad accounts.
