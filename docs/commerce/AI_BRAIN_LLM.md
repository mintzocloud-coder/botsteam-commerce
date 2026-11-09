# AI Brain — Self-Hosted LLM (Wave 0069)

Wave 0069 adds a self-hosted LLM brain to the autonomous commerce platform:
a provider abstraction over a local/self-hosted OpenAI-compatible endpoint,
a 24x7 brain cycle that drafts (never executes) improvement suggestions,
and the API + admin surfaces to configure, probe, and observe it.

Status: wave in progress (Builder A: engine; Builder B: surfaces).
Through-0069 tree state: state total 755 (752 → 755), 69 migrations, 30 scheduler jobs (28 through-0067 + voice_suggestion_digest (0068) + brain_cycle (0069)).
This document is the design + operations record for the wave.

## Design

### Principles

- **Drafts only, never actions.** The brain cycle reviews opportunities and
  writes suggestion drafts. It never changes prices, inventory, orders,
  ads, payouts, or any money-moving state. Approvals stay human (owner)
  through the existing approvals flow.
- **Fail closed.** If the LLM is unreachable, returns PII, errors, or
  times out, the call site records the failure with a named reason and
  falls back to the deterministic (non-LLM) path. A failed brain cycle
  is a failed scheduler run with a named reason — never a silent pass
  and never an invented suggestion.
- **No prompt text or PII leaves the audit trail.** `llm_calls` rows store
  hashes/counts, model, tokens, latency, and outcome — never prompt or
  completion text. API responses and admin pages never return prompt text.
- **Money is integer minor units.** Any monetary figure the brain reasons
  about is integer minor units in the store currency; unknowns are `null`
  with a named reason, never guessed.
- **No Azure calls anywhere.** The brain talks only to the configured
  self-hosted provider (or the `test` provider in tests). No third-party
  hosted LLM API is called.
- **Test-only is labelled test-only.** The `test` provider returns labelled
  test text with `llmUsed: false`. Nothing test-only is ever presented as
  a live model result.

### Provider interface

Engine: `packages/commerce-core/src/llm.mjs` (Builder A).

```js
LLM_PROVIDERS = ["test", "self-hosted"]
LLM_TASKS = ["draft_suggestion", "draft_brief_narrative"]
LLM_TIERS = ["draft", "suggest", "summarize"]

listProviders(client, orgId)
getProvider(client, orgId, provider)
setProvider(client, orgId, { provider, baseUrlRef, modelDraft, modelSuggest, modelSummarize, enabled })
completeChat(client, orgId, { task, tier, messages, maxTokens })
  // -> { text, model, tokens, latencyMs, llmUsed, fallbackReason }
  // throws code 'llm_prompt_contains_pii' on PII in the prompt
  // 'test' provider returns labelled test text with llmUsed false
probeEndpoint(client, orgId)
  // -> { reachable, status, latencyMs, detail, probed } (no prompt sent)
  // status is a STRING: "ok" | "test_provider" | "llm_endpoint_not_configured"
  //   | "unreachable" | "llm_timeout" | an HTTP status string
runBrainCycle(client, orgId, {})
  // -> the brain_cycles ROW: { id, orgId, status, startedAt, finishedAt, outcome, ... }
  // outcome holds { opportunitiesReviewed, suggestionsDrafted, llmUsed,
  //   fallbackCount, alertsOpen, approvalsPending, healthStores,
  //   healthBreachesOpen, suggestions[] }
```

- `baseUrlRef` is a reference, not a URL: it must match the `env:` /
  `vault:` pattern (validated by the engine; the API reuses that
  validation and does not duplicate the regex). The actual base URL is
  never stored in the database and never returned by the API.
- `task` is one of the call-site tasks below; `tier` selects the model
  for that task (`modelDraft` / `modelSuggest` / `modelSummarize`).
- `completeChat` throws `llm_prompt_contains_pii` when the prompt
  contains PII; call sites treat that as a failed call with the named
  reason and fall back — they never retry with a redacted prompt
  silently and never log the offending text.

### The two LLM call sites

1. **Suggestion drafting** (brain cycle, `task: "draft_suggestion"` /
   `tier: "suggest"` / `modelSuggest`). The brain cycle reviews open opportunities
   (profit leaks, catalog quality, supplier risk, health scoreboard,
   returns prevention — the deterministic engines' outputs) and drafts
   one suggestion per opportunity it judges actionable. Each draft is
   stored as a suggestion row with the opportunity reference, the
   deterministic evidence it was based on, and `llmUsed` /
   `fallbackReason`. When the LLM is unavailable, the draft is either
   skipped (recorded in `fallbackCount`) or written from the
   deterministic template with `llmUsed: false` — the row always says
   which. A draft is never presented as model output when it is not.
2. **Brief narrative** (brain cycle / admin, `task: "draft_brief_narrative"` /
   `tier: "summarize"` / `modelSummarize`). A short human-readable narrative over the cycle
   outcome counts (opportunities reviewed, suggestions drafted, alerts
   open, approvals pending). The narrative is generated from counts
   only — no order, customer, or PII data is included in the prompt.
   When the LLM is unavailable, no narrative is stored (`null` with
   the fallback reason), never a fabricated summary.

`modelDraft` (`tier: "draft"`) is the general drafting tier reserved
for future call sites; no v1 call site uses it to write customer- or
supplier-facing text.

### 24x7 loop

The brain runs on a schedule, not in-process:

1. **Cloud Scheduler** (external, every 15 minutes) calls the API
   trigger endpoint `POST /v1/scheduler/trigger` with a service token.
2. The trigger endpoint authenticates the Bearer token (timing-safe
   comparison against `BRAIN_SCHEDULER_TOKEN`), validates the job
   against the allowlist (exactly `["brain_cycle"]` for v1), and runs
   `runScheduler(client, orgId, { job: "brain_cycle" })` for the
   single owner org.
3. `runScheduler` records a `scheduler_runs` row, runs the
   `brain_cycle` job (`runBrainCycle`), and records the outcome.
   A concurrent run of the same job is refused with
   `scheduler_job_already_running`, never double-run.
4. The brain cycle drafts suggestions and opens alerts; the owner
   reviews and approves in the admin UI. Nothing the cycle writes
   executes a money step.

Cloud Scheduler setup (template — fill in the `<placeholders>`):

```bash
gcloud scheduler jobs create http brain-cycle-15min \
  --project=<PROJECT_ID> \
  --location=<REGION> \
  --schedule="*/15 * * * *" \
  --uri=<API_BASE_URL>/v1/scheduler/trigger \
  --http-method=POST \
  --headers="Content-Type=application/json" \
  --message-body='{"job":"brain_cycle"}' \
  --oidc-service-account-email=<SERVICE_ACCOUNT_EMAIL> \
  --oidc-token-audience=<API_BASE_URL>
```

The service token itself (`BRAIN_SCHEDULER_TOKEN`) must be provisioned
as a secret and supplied to the API service as an environment variable;
it is never committed, never logged, and never returned by any API.
The exact auth-header arrangement for the deployed scheduler job
(Bearer token vs OIDC) is an ops decision at deploy time — the API
accepts a Bearer token matching `BRAIN_SCHEDULER_TOKEN`.

Manual runs: the admin AI Brain page has a "Run brain cycle now"
button (CSRF + `ai.brain.manage` permission), which runs the same
single job through `runScheduler`.

### Fail-closed behaviour

- LLM endpoint unreachable / non-2xx / timeout: call records
  `llmUsed: false` with the named `fallbackReason`; the call site
  uses the deterministic path; the cycle continues and reports
  `fallbackCount`.
- PII in a prompt: `llm_prompt_contains_pii`; the call fails with
  that named reason; no retry, no logging of the prompt.
- Brain cycle job disabled in `scheduler_jobs`: the run reports
  `status: "skipped"` with reason `job disabled` and writes no run row.
- Trigger with missing/wrong service token: `401`
  `scheduler_trigger_unauthorized`. Trigger with a job outside the
  allowlist: `400` `scheduler_job_not_allowlisted`.
- Trigger rate limit: per-IP, max 10/min. Over the limit:
  `rate_limited` with a retry-after.
- The trigger endpoint never triggers money steps: `brain_cycle`
  drafts only by design, and the allowlist contains no money job.

### PII guard

- Prompts are built from aggregate counts and opportunity references
  only. Customer names, emails, phones, addresses, and payment data
  are never included in a prompt.
- `completeChat` rejects prompts containing PII with
  `llm_prompt_contains_pii`.
- `llm_calls` audit rows and all API/admin surfaces expose hashes and
  counts only — never prompt or completion text.

### Honest limits

- The brain drafts suggestions; it does not decide, approve, or
  execute. Every suggestion needs an owner decision.
- Model outputs are untrusted text: they are stored labelled with
  model/tokens/latency and never treated as verified facts.
- Token counts and latency are measured per call and reported as
  measured; when a call does not reach the model, tokens are `null`,
  not zero-invented.
- The fallback rate on the admin page is the share of the listed
  `llm_calls` with `llmUsed: false`; with zero calls it displays
  "no calls yet", not a number.
- No live model has been verified in this wave until a real
  self-hosted endpoint is provisioned and probed; until then the
  `test` provider is the only working provider and all results are
  labelled test.
- Provisioning is OUT of this wave until Harshal approves. This
  document presents options + a recommendation only; nothing has
  been provisioned (no Oracle account/instance, no GCP VM).

## Deployment options

Research date: **9 Nov 2026**. All prices are on-demand USD, 24x7 =
730 hrs/mo, excluding disk/egress unless noted. Verification status is
stated per row — do not treat a third-party-verified price as
Google-official.

| Option | Spec | Cost (24x7) | Verification status | Notes / caveats |
|---|---|---|---|---|
| 1a — GCP GPU g2-standard-4 + 1x L4 | 4 vCPU, 16 GB RAM, L4 24 GB, asia-south1 | $537.13/mo ($0.7358/hr x 730) | THIRD-PARTY convergent (SpareCores observed 2026-11-08 asia-south1; us-central1 cross-check $0.7068/hr) — NOT verified against Google's own price list/API (Billing Catalog API hit HTTP 429, treated as hard stop, not retried) | L4 verified present in asia-south1-a/b/c via gcloud; GPU quota in GCP starts at 0, quota request likely needed (unverified for this project); Sarvam-30B fits only as Q4 (~20 GB) with short context on 24 GB |
| 1b — GCP GPU n1-standard-4 + 1x T4 | 4 vCPU, 15 GB RAM, T4 16 GB, asia-south1 | $/mo UNVERIFIED for asia-south1. US reference $394.20/mo ($0.54/hr cheapest US region) | UNVERIFIED for asia-south1 | T4 verified present in asia-south1-a/b via gcloud; 16 GB cannot hold Sarvam-30B Q4 (~20 GB) — only viable for <=14B models |
| 2 — GCP CPU-only e2-standard-4 | 4 vCPU, 16 GB, asia-south1, Ollama CPU-only, 7B Q4 | $117.53/mo ($0.161/hr x 730) | THIRD-PARTY convergent (SpareCores, DevZero, CloudOptimo) — not Google-official | Latency ESTIMATE (not measured): seconds-to-tens-of-seconds per call; tolerable for a few dozen short calls/day. Alternative n2-standard-4: $170.31/mo ($0.2333/hr), ~$119/mo after automatic 30% sustained-use discount |
| 3 — Oracle Cloud Always Free Ampere A1 ARM (VM.Standard.A1.Flex) | Ollama CPU-only | $0/mo | VERIFIED against Oracle official docs (docs.oracle.com/iaas/Content/FreeTier/resourceref.htm, crawled 2026-11-08) | Free allowance is 2 OCPU / 12 GB (NOT the commonly quoted 4/24 — that matches trial/PAYG; after trial, A1 over 2 OCPU/12 GB is disabled then deleted after 30 days unless upgraded). 7B Q4 (~5 GB) fits; gpt-oss-20b (~16 GB) does NOT fit. Idle reclamation (official): instance may be reclaimed if over 7 days CPU 95th-percentile <20% AND network <20% AND memory <20% (all three) — a resident ~5 GB model likely avoids it, not guaranteed. "Out of host capacity" errors expected; retry another availability domain or later. Home region fixed at signup (ap-mumbai-1 is the India option) |
| 4 — Existing pilot VM botsteam-cust-01 | e2-medium, 2 vCPU (shared core) / 4 GB RAM / 30 GB disk | $0 incremental but NOT VIABLE as-is — do not quote a running cost for it (unverified) | VERIFIED via gcloud: VM is TERMINATED, created 2026-09-30, never run since | 4 GB is below Ollama's 8 GB minimum; no GPU. Would need resize/rebuild, not reuse |

Additional verified findings (9 Nov 2026):

- **A100:** 0 items in all asia-south1 zones (verified via gcloud) —
  no single-GPU FP16/FP8 home for Sarvam-30B here; would need H100/H200
  (b/c only) or multi-GPU.
- **Model fit (verified):** Sarvam-30B BF16 ~128.7 GB VRAM, FP8 peak
  ~73 GB, Q4_K_M GGUF ~18.2-20 GB (only Q4 fits single L4, short
  context); gpt-oss-20b ~13-14 GB (fits L4, borderline T4, NOT Oracle
  free 12 GB); Qwen2.5-7B Q4 5.1 GB @4K / 6.8 GB @32K (fits every option).
- **vLLM vs Ollama:** vLLM = production server, PagedAttention /
  continuous batching, widest OpenAI-compatible surface, GPU-only
  practical, right once a GPU is paid for and the only sensible choice
  for Sarvam-30B FP8/AWQ. Ollama = single binary, near-zero setup,
  GGUF, CPU-only mode (only engine on Oracle ARM free tier), own
  OpenAI-compatible `/v1/chat/completions`, sequential requests
  (degrades under parallel load), right for v1 prototyping / CPU
  fallback / single-L4 Q4 serving.

### Recommendation (researcher, 9 Nov 2026)

**v1: Oracle Always Free A1 (2 OCPU/12 GB, $0/mo) + Ollama +
Qwen2.5-7B Q4** — the only option proving the loop end-to-end with
zero spend and zero budget approval. The same Ollama /
OpenAI-compatible client moves unchanged to g2-standard-4 + L4 +
gpt-oss-20b ($537.13/mo, needs Harshal's budget yes) if
latency/quality prove insufficient. Fallback if Oracle capacity can't
be secured: GCP e2-standard-4 + Qwen 7B Q4 at $117.53/mo.

**Model-size recommendation:** ship v1 on a smaller model; promote
Sarvam-30B only if Hindi quality/reasoning demonstrably falls short.

### Open items

(a) Re-verify the chosen GCP $/hr in the Pricing Calculator before any
spend approval. (b) Check/request GPU quota in asia-south1 before
assuming L4/T4 can be provisioned. (c) Oracle A1 capacity in
ap-mumbai-1 not guaranteed. (d) Pilot VM restart deliberately not
attempted.

**Provisioning is OUT of this wave until Harshal approves.** Nothing
has been provisioned (no Oracle account/instance, no GCP VM).

## API surfaces

- `POST /v1/scheduler/trigger` — service-token auth only (Bearer
  `BRAIN_SCHEDULER_TOKEN`, timing-safe compare). Body
  `{ job: "brain_cycle" }`. Returns `{ job, status, outcome }`.
  Never goes through owner/customer `resolveAuth`.
- `GET /v1/llm/providers` — owner; lists provider configs (no secrets).
- `POST /v1/llm/providers` — owner; zod-validated; `baseUrlRef` must
  match the `env:` / `vault:` pattern.
- `GET /v1/llm/calls` — owner; paginated `llm_calls` audit rows; no
  prompt text ever returned.
- `POST /v1/llm/probe` — owner; `probeEndpoint`, sends no prompt.
- All LLM routes require the `ai.brain.manage` RBAC permission
  (owners always pass; see `packages/commerce-core/src/rbac.mjs`).

## Admin surface

`GET /admin/ai-brain` — provider status (each provider: enabled,
models per tier, last probe result with reachable + latency — the
engine stores no probe history, so the page shows "not probed yet"
until a manual probe is run, and the probe result is shown on the
page it returns, not persisted), recent
`llm_calls` (latest 20, no prompt text), recent `brain_cycles`
(latest 10 with outcome counts), fallback rate (share of listed calls
with `llmUsed: false`; "no calls yet" when zero calls). POST routes
(CSRF + `ai.brain.manage`): save provider config, probe endpoint,
run brain cycle now. Linked from ADMIN_NAV under the AI section.
