// @botsteam-commerce/commerce-core — Wave 0069: Self-hosted LLM Brain (engine only).
//
// The brain is a DRAFTING loop, never an executing one. It runs the
// existing health scoreboard, lists the top open opportunities, and
// drafts one suggestion per opportunity through the configured LLM.
// Drafts are labelled, the deterministic numbers stay authoritative,
// and a cycle NEVER fails because the LLM is down: a failed LLM
// call falls back to rules text with a named reason. No money step,
// no approval request, no plan execution ever happens here.
//
// Fail-closed throughout:
//   - Only 'test' and 'self-hosted' providers exist. Azure is never
//     called. base_url_ref is a REFERENCE ('env:NAME' or
//     'vault://...'), never a raw credential or URL; the URL is read
//     from process.env at call time, and a missing/unresolvable
//     reference fails closed with llm_endpoint_not_configured.
//   - The model names are the CONFIGURED intent ('sarvam-30b' is
//     the flagship default per the Sutra decision); the provider is
//     unreachable until provisioned, and the probe / call result —
//     not the name — carries that truth.
//   - The prompt itself is NEVER stored or logged — only its sha256
//     (prompt_sha256). tokens is NULL unless the provider reported
//     usage; it is never invented.
//   - PII GUARD: a message containing an email address or a
//     phone-like digit run (10+ digits) is refused BEFORE sending
//     (llm_prompt_contains_pii) and writes NO llm_calls row.
//   - The self-hosted call has a 30s timeout and ONE retry on a
//     network error only — never on 4xx, never on a timeout.
//   - Functions take (client, orgId, {...}) and NEVER BEGIN/COMMIT
//     (the caller owns the transaction), matching ai-manager.mjs.

import { createHash } from "node:crypto";
import { runHealthScoreboard } from "./bi-health.mjs";
import {
  walkMachine,
  listOpportunities,
  listOpenAlerts,
  listPendingApprovals,
} from "./ai-manager.mjs";

export const LLM_PROVIDERS = ["test", "self-hosted"];
export const LLM_TASKS = ["draft_suggestion", "draft_brief_narrative"];
export const LLM_TIERS = ["draft", "suggest", "summarize"];
export const LLM_DEFAULT_MODEL = "sarvam-30b";

const BASE_URL_REF_RE = /^env:[A-Z0-9_]+$/;
const VAULT_REF_RE = /^vault:\/\/.+/;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
// A phone-like run: an optional leading +, then digits mixed with
// spaces / dashes / dots / parens, totalling 10+ digits.
const PHONE_RUN_RE = /\+?[\d][\d\s\-().]{7,}\d/g;
const SHA256_RE = /^[0-9a-f]{64}$/;

function llmError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** True when the text contains an email address or a 10+ digit phone-like run. */
export function llmTextContainsPii(text) {
  if (typeof text !== "string" || text.length === 0) return false;
  if (EMAIL_RE.test(text)) return true;
  for (const run of text.matchAll(PHONE_RUN_RE)) {
    const digits = run[0].replace(/\D/g, "");
    if (digits.length >= 10) return true;
  }
  return false;
}

function promptSha256(messages) {
  return createHash("sha256").update(JSON.stringify(messages)).digest("hex");
}

function validateMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw llmError("llm_messages_invalid", "completeChat needs a non-empty messages array");
  }
  for (const [i, m] of messages.entries()) {
    if (!m || typeof m.role !== "string" || typeof m.content !== "string" || m.content.length === 0) {
      throw llmError("llm_messages_invalid", `message ${i} needs a string role and non-empty string content`);
    }
  }
}

function resolveBaseUrl(providerRow) {
  // Rows arrive mapped (baseUrlRef); accept the raw column name too.
  const ref = providerRow?.baseUrlRef ?? providerRow?.base_url_ref ?? null;
  if (!ref) return { baseUrl: null, reason: "llm_endpoint_not_configured" };
  if (ref.startsWith("env:")) {
    const name = ref.slice("env:".length);
    const value = process.env[name];
    if (typeof value !== "string" || value.trim().length === 0) {
      return { baseUrl: null, reason: "llm_endpoint_not_configured" };
    }
    return { baseUrl: value.trim().replace(/\/+$/, ""), reason: null };
  }
  // vault:// refs cannot be resolved by this engine (no vault read
  // here by design) — fail closed with the same named reason.
  return { baseUrl: null, reason: "llm_endpoint_not_configured" };
}

async function insertLlmCall(client, orgId, { task, tier, model, messages, tokens, latencyMs, llmUsed, fallbackReason }) {
  const { rows: [row] } = await client.query(
    `INSERT INTO llm_calls (org_id, task, tier, model, prompt_sha256, tokens, latency_ms, llm_used, fallback_reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id, org_id, task, tier, model, prompt_sha256, tokens, latency_ms AS "latencyMs",
       llm_used AS "llmUsed", fallback_reason AS "fallbackReason", created_at AS "createdAt"`,
    [orgId, task, tier, model ?? null, promptSha256(messages), tokens ?? null, latencyMs ?? null, llmUsed, fallbackReason ?? null],
  );
  return row;
}

function mapProviderRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    provider: row.provider,
    baseUrlRef: row.base_url_ref,
    modelDraft: row.model_draft,
    modelSuggest: row.model_suggest,
    modelSummarize: row.model_summarize,
    enabled: row.enabled,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---- Provider configs ----

export async function listProviders(client, orgId) {
  const { rows } = await client.query(
    `SELECT id, org_id, provider, base_url_ref, model_draft, model_suggest, model_summarize,
       enabled, created_at, updated_at FROM llm_providers WHERE org_id = $1 ORDER BY provider`,
    [orgId],
  );
  return rows.map(mapProviderRow);
}

export async function getProvider(client, orgId, provider) {
  const { rows: [row] } = await client.query(
    `SELECT id, org_id, provider, base_url_ref, model_draft, model_suggest, model_summarize,
       enabled, created_at, updated_at FROM llm_providers WHERE org_id = $1 AND provider = $2`,
    [orgId, provider],
  );
  return mapProviderRow(row);
}

export async function setProvider(client, orgId, { provider, baseUrlRef = null, modelDraft = null, modelSuggest = null, modelSummarize = null, enabled = true } = {}) {
  if (!LLM_PROVIDERS.includes(provider)) {
    throw llmError("llm_provider_unknown", `unknown LLM provider: ${provider}`);
  }
  if (provider === "self-hosted") {
    if (typeof baseUrlRef !== "string" || (!BASE_URL_REF_RE.test(baseUrlRef) && !VAULT_REF_RE.test(baseUrlRef))) {
      throw llmError("llm_base_url_ref_invalid", "self-hosted baseUrlRef must look like 'env:NAME' or 'vault://...' — never a raw URL or credential");
    }
  } else if (baseUrlRef !== null && baseUrlRef !== undefined) {
    if (typeof baseUrlRef !== "string" || (!BASE_URL_REF_RE.test(baseUrlRef) && !VAULT_REF_RE.test(baseUrlRef))) {
      throw llmError("llm_base_url_ref_invalid", "baseUrlRef must look like 'env:NAME' or 'vault://...' — never a raw URL or credential");
    }
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO llm_providers (org_id, provider, base_url_ref, model_draft, model_suggest, model_summarize, enabled)
     VALUES ($1, $2, $3, COALESCE($4, 'sarvam-30b'), COALESCE($5, 'sarvam-30b'), COALESCE($6, 'sarvam-30b'), $7)
     ON CONFLICT (org_id, provider) DO UPDATE SET
       base_url_ref = EXCLUDED.base_url_ref,
       model_draft = COALESCE(EXCLUDED.model_draft, llm_providers.model_draft),
       model_suggest = COALESCE(EXCLUDED.model_suggest, llm_providers.model_suggest),
       model_summarize = COALESCE(EXCLUDED.model_summarize, llm_providers.model_summarize),
       enabled = EXCLUDED.enabled,
       updated_at = now()
     RETURNING id, org_id, provider, base_url_ref, model_draft, model_suggest, model_summarize,
       enabled, created_at, updated_at`,
    [orgId, provider, baseUrlRef ?? null, modelDraft ?? null, modelSuggest ?? null, modelSummarize ?? null, enabled],
  );
  return mapProviderRow(row);
}

// ---- Completion ----

/**
 * One LLM completion. Provider selection: an enabled self-hosted
 * provider wins over an enabled test provider; with no enabled
 * provider the call fails closed (llmUsed false,
 * llm_endpoint_not_configured) and still writes its audit row.
 * A PII-guarded refusal throws llm_prompt_contains_pii and writes
 * NO row. The 'test' provider returns clearly-labelled test text
 * and never calls a model. The self-hosted path POSTs
 * {base}/v1/chat/completions with a 30s timeout and ONE retry on a
 * network error only.
 */
export async function completeChat(client, orgId, { task, tier, messages, maxTokens = null, timeoutMs = 30000 } = {}) {
  if (!LLM_TASKS.includes(task)) throw llmError("llm_task_unknown", `unknown LLM task: ${task}`);
  if (!LLM_TIERS.includes(tier)) throw llmError("llm_tier_unknown", `unknown LLM tier: ${tier}`);
  validateMessages(messages);
  // PII guard: refuse before sending anything, and write no row.
  for (const m of messages) {
    if (llmTextContainsPii(m.content)) {
      throw llmError("llm_prompt_contains_pii", "prompt contains an email address or phone-like number — refused before sending");
    }
  }
  const startedAt = Date.now();
  const latencyMs = () => Date.now() - startedAt;

  const selfHosted = await getProvider(client, orgId, "self-hosted");
  const test = await getProvider(client, orgId, "test");
  const chosen = selfHosted?.enabled ? selfHosted : test?.enabled ? test : null;
  if (!chosen) {
    await insertLlmCall(client, orgId, { task, tier, model: null, messages, tokens: null, latencyMs: latencyMs(), llmUsed: false, fallbackReason: "llm_endpoint_not_configured" });
    return { text: null, model: null, tokens: null, latencyMs: latencyMs(), llmUsed: false, fallbackReason: "llm_endpoint_not_configured" };
  }

  if (chosen.provider === "test") {
    const text = "[TEST LLM — no live model] Draft suggestion: review the numbers above, research the strongest signal, then draft a plan. No action has been taken.";
    await insertLlmCall(client, orgId, { task, tier, model: "test", messages, tokens: null, latencyMs: latencyMs(), llmUsed: false, fallbackReason: "test_provider" });
    return { text, model: "test", tokens: null, latencyMs: latencyMs(), llmUsed: false, fallbackReason: "test_provider" };
  }

  const modelField = { draft: "modelDraft", suggest: "modelSuggest", summarize: "modelSummarize" }[tier];
  const model = chosen[modelField];
  const { baseUrl, reason } = resolveBaseUrl(chosen);
  if (!baseUrl) {
    await insertLlmCall(client, orgId, { task, tier, model, messages, tokens: null, latencyMs: latencyMs(), llmUsed: false, fallbackReason: reason });
    return { text: null, model, tokens: null, latencyMs: latencyMs(), llmUsed: false, fallbackReason: reason };
  }

  const body = { model, messages, ...(maxTokens === null || maxTokens === undefined ? {} : { max_tokens: maxTokens }) };
  let response;
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      response = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      break;
    } catch (error) {
      lastError = error;
      // Timeout: never retry. Network error: exactly one retry.
      if (error?.name === "AbortError" || error?.name === "TimeoutError") break;
      if (attempt === 1) break;
      // Only a network error reaches the retry; a 4xx/5xx is a
      // response, not a thrown error, so it never retries here.
      continue;
    }
  }
  if (!response) {
    const fallbackReason = lastError?.name === "AbortError" || lastError?.name === "TimeoutError" ? "llm_timeout" : "llm_request_failed";
    await insertLlmCall(client, orgId, { task, tier, model, messages, tokens: null, latencyMs: latencyMs(), llmUsed: false, fallbackReason });
    return { text: null, model, tokens: null, latencyMs: latencyMs(), llmUsed: false, fallbackReason };
  }
  if (!response.ok) {
    await insertLlmCall(client, orgId, { task, tier, model, messages, tokens: null, latencyMs: latencyMs(), llmUsed: false, fallbackReason: "llm_request_failed" });
    return { text: null, model, tokens: null, latencyMs: latencyMs(), llmUsed: false, fallbackReason: "llm_request_failed" };
  }
  let data;
  try {
    data = await response.json();
  } catch {
    await insertLlmCall(client, orgId, { task, tier, model, messages, tokens: null, latencyMs: latencyMs(), llmUsed: false, fallbackReason: "llm_request_failed" });
    return { text: null, model, tokens: null, latencyMs: latencyMs(), llmUsed: false, fallbackReason: "llm_request_failed" };
  }
  const text = data?.choices?.[0]?.message?.content;
  const usageTokens = data?.usage?.total_tokens;
  const tokens = typeof usageTokens === "number" && Number.isInteger(usageTokens) && usageTokens >= 0 ? usageTokens : null;
  if (typeof text !== "string" || text.length === 0) {
    await insertLlmCall(client, orgId, { task, tier, model, messages, tokens, latencyMs: latencyMs(), llmUsed: false, fallbackReason: "llm_request_failed" });
    return { text: null, model, tokens, latencyMs: latencyMs(), llmUsed: false, fallbackReason: "llm_request_failed" };
  }
  await insertLlmCall(client, orgId, { task, tier, model, messages, tokens, latencyMs: latencyMs(), llmUsed: true, fallbackReason: null });
  return { text, model, tokens, latencyMs: latencyMs(), llmUsed: true, fallbackReason: null };
}

// ---- Endpoint probe (never sends a prompt) ----

export async function probeEndpoint(client, orgId) {
  const startedAt = Date.now();
  const latencyMs = () => Date.now() - startedAt;
  const selfHosted = await getProvider(client, orgId, "self-hosted");
  const test = await getProvider(client, orgId, "test");
  if (selfHosted?.enabled) {
    const { baseUrl } = resolveBaseUrl(selfHosted);
    if (!baseUrl) {
      return { reachable: false, status: "llm_endpoint_not_configured", latencyMs: latencyMs(), detail: "self-hosted base URL is not configured (env var unset or vault ref unresolvable here)", probed: null };
    }
    for (const path of ["/v1/models", "/api/tags"]) {
      try {
        const response = await fetch(`${baseUrl}${path}`, { method: "GET", signal: AbortSignal.timeout(5000) });
        if (response.ok) {
          return { reachable: true, status: "ok", latencyMs: latencyMs(), detail: `${path} reachable`, probed: path };
        }
        // A non-OK answer still proves the endpoint is up; try the
        // Ollama path next, and report the last status if both fail.
        if (path === "/api/tags") {
          return { reachable: false, status: String(response.status), latencyMs: latencyMs(), detail: `endpoint answered HTTP ${response.status} on both /v1/models and /api/tags`, probed: path };
        }
      } catch (error) {
        if (path === "/api/tags") {
          const timedOut = error?.name === "AbortError" || error?.name === "TimeoutError";
          return { reachable: false, status: timedOut ? "llm_timeout" : "unreachable", latencyMs: latencyMs(), detail: timedOut ? "endpoint probe timed out after 5s" : "endpoint unreachable", probed: null };
        }
        // /v1/models failed at the network level — fall through to /api/tags.
      }
    }
    return { reachable: false, status: "unreachable", latencyMs: latencyMs(), detail: "endpoint unreachable", probed: null };
  }
  if (test?.enabled) {
    return { reachable: false, status: "test_provider", latencyMs: latencyMs(), detail: "test provider has no endpoint", probed: null };
  }
  return { reachable: false, status: "llm_endpoint_not_configured", latencyMs: latencyMs(), detail: "no LLM provider configured", probed: null };
}

// ---- Brain cycle ----

function rulesDraft(opportunity) {
  return `[RULES — no LLM] Opportunity (source: ${opportunity.source}, status: ${opportunity.status}) — scores ${JSON.stringify(opportunity.scores ?? {})}: research the strongest signal, then draft a plan. No action has been taken.`;
}

async function finishCycle(client, cycleId, to, outcome) {
  await walkMachine(client, "brain_cycles", "brain_cycles", cycleId, to);
  const { rows: [row] } = await client.query(
    `UPDATE brain_cycles SET finished_at = now(), outcome = $1::jsonb WHERE id = $2
     RETURNING id, org_id, status, started_at AS "startedAt", finished_at AS "finishedAt",
       outcome, created_at AS "createdAt", updated_at AS "updatedAt"`,
    [JSON.stringify(outcome), cycleId],
  );
  return row;
}

/**
 * One brain cycle: health scoreboard (existing engine) + top open
 * opportunities (existing ai-manager list) + one drafted suggestion
 * each via completeChat task 'draft_suggestion'. A draft falls back
 * to rules text whenever the LLM is not used — the cycle NEVER
 * fails because the LLM is down. Drafts live in the cycle outcome
 * (labelled) and in the llm_calls audit; nothing is written onto
 * the opportunity row, and no money step, approval, or plan
 * execution is ever triggered here. On an unexpected error the
 * cycle is marked 'failed' with the error code and returned.
 * `{llm}` is an optional injection point: `{llm: {completeChat}}`
 * replaces the completion call (tests / Builder B surfaces).
 */
export async function runBrainCycle(client, orgId, { llm = {} } = {}) {
  const { rows: [cycle] } = await client.query(
    `INSERT INTO brain_cycles (org_id, status) VALUES ($1, 'running')
     RETURNING id, org_id, status, started_at AS "startedAt", finished_at AS "finishedAt",
       outcome, created_at AS "createdAt", updated_at AS "updatedAt"`,
    [orgId],
  );
  const chat = typeof llm?.completeChat === "function" ? llm.completeChat : completeChat;
  try {
    const health = await runHealthScoreboard(client, orgId, {});
    const opportunities = (await listOpportunities(client, orgId))
      .filter((o) => ["new", "researching"].includes(o.status))
      .slice(0, 5);
    const alerts = await listOpenAlerts(client, orgId);
    const approvals = await listPendingApprovals(client, orgId);
    const suggestions = [];
    let llmUsedAny = false;
    let fallbackCount = 0;
    for (const opportunity of opportunities) {
      let draft = null;
      let used = false;
      let fallbackReason = null;
      try {
        const result = await chat(client, orgId, {
          task: "draft_suggestion",
          tier: "suggest",
          messages: [
            { role: "system", content: "Draft one short next-step suggestion for an open business opportunity, from the aggregated numbers only. Never invent figures. Label test output as test." },
            { role: "user", content: `Opportunity (source: ${opportunity.source}, status: ${opportunity.status}) — scores ${JSON.stringify(opportunity.scores ?? {})}. Draft one short next-step suggestion.` },
          ],
        });
        if (result?.llmUsed && typeof result.text === "string" && result.text.length > 0) {
          draft = result.text;
          used = true;
        } else {
          draft = rulesDraft(opportunity);
          fallbackReason = result?.fallbackReason ?? "llm_not_used";
        }
      } catch (error) {
        // PII refusal (or any chat failure) falls back to rules
        // text — the cycle never fails because the LLM is down.
        draft = rulesDraft(opportunity);
        fallbackReason = error?.code ?? "llm_request_failed";
      }
      if (draft !== null && llmTextContainsPii(draft)) {
        draft = null;
        fallbackReason = "llm_draft_contains_pii";
      }
      if (used) llmUsedAny = true;
      else fallbackCount += 1;
      suggestions.push({ opportunityId: opportunity.id, draft, llmUsed: used, fallbackReason });
    }
    const outcome = {
      opportunitiesReviewed: opportunities.length,
      suggestionsDrafted: suggestions.length,
      llmUsed: llmUsedAny,
      fallbackCount,
      alertsOpen: alerts.length,
      approvalsPending: approvals.length,
      healthStores: health.stores.length,
      healthBreachesOpen: health.breaches.length,
      suggestions,
    };
    return await finishCycle(client, cycle.id, "done", outcome);
  } catch (error) {
    const outcome = { error: error?.code ?? "brain_cycle_failed", opportunitiesReviewed: 0, suggestionsDrafted: 0, llmUsed: false, fallbackCount: 0, alertsOpen: 0, approvalsPending: 0 };
    try {
      return await finishCycle(client, cycle.id, "failed", outcome);
    } catch {
      throw error;
    }
  }
}
