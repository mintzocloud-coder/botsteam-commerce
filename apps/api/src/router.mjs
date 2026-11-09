// @botsteam-commerce/api — HTTP routing (no framework).
//
// Node's built-in http server + a small route table. Every handler
// runs its database work inside one transaction with app.org_id set
// to the caller's org, so RLS confines every read and write.
// Prices always come from the database (variant.price_minor) —
// the client can never supply a price.
//
// Route table entries: {method, path (OpenAPI-style template),
// pattern (RegExp with one capture per :param), handler}.
import { randomBytes, randomUUID, createHash, createHmac, timingSafeEqual } from "node:crypto";
import { withTransaction, checkDb } from "@botsteam-commerce/db";
import { newTraceId, newSpanId, coerceTraceId, setTraceId, recordSpan, assertTenantActive, runScheduler } from "@botsteam-commerce/commerce-core";
import { createRevision, publishRevision, rollbackRevision } from "./revisions.mjs";
import {
  addCollectionProduct,
  createCollection,
  getCollection,
  listCollectionProducts,
  listCollections,
  publishCollection,
  removeCollectionProduct,
  unpublishCollection,
} from "./collections.mjs";
import { handlePspWebhook } from "./webhooks.mjs";
import {
  createAnnouncement,
  getAnnouncement,
  listAnnouncements,
  publishAnnouncement,
  unpublishAnnouncement,
} from "./announcements.mjs";
import {
  activatePromotion,
  archivePromotion,
  createPromotion,
  getPromotion,
  listPromotions,
  pausePromotion,
} from "./promotions.mjs";
import {
  listShippingRules,
  createShippingRule,
  deleteShippingRule,
  listTaxRules,
  createTaxRule,
  deleteTaxRule,
} from "./pricing.mjs";
import {
  ApiError,
  sha256Hex,
  resolveAuth,
  requireAuth,
  requireKind,
  setOrg,
  unauthenticated,
  forbidden,
  notFound,
  conflict,
  badRequest,
  rateLimited,
} from "./auth.mjs";
// Core api-keys module by relative path (same precedent the
// storefront uses); the core package index is wired by the wave
// coordinator and this import moves to the package import then.
import {
  listProviders,
  setProvider,
  probeEndpoint,
} from "../../../packages/commerce-core/src/llm.mjs";
import {
  checkApiKeyRateLimit,
  recordApiKeyCall,
  requireApiScope,
  resetApiKeyRateLimitState,
  utcToday,
} from "../../../packages/commerce-core/src/api-keys.mjs";
// Core api-keys module by relative path (same precedent the
// storefront uses); the core package index is wired by the wave
// coordinator and this import moves to the package import then.
// (Wave 0069: llm.mjs is ALSO imported by relative path — its
// listProviders/getProvider collide with ads-hub.mjs in the package
// index, where `export *` makes both names ambiguous.)
import {
  consumeRateLimit,
  isBlocked,
  isAllowlistedBot,
} from "../../../packages/commerce-core/src/reliability-rate-limit.mjs";
// Core voice module by relative path (same precedent the storefront
// uses); the core package index is wired by the wave coordinator
// and this import moves to the package import then.
// (Wave 0068: voice.mjs imports ai-manager.mjs, so walkMachine is
// imported from there too — the audio route moves a fresh session
// created -> listening before the engine transcribes it.)
import {
  VOICE_AUDIO_MIME_TYPES,
  approveVoiceSuggestion,
  createVoiceSession,
  getVoiceSuggestions,
  rejectVoiceSuggestion,
  submitVoiceTranscript,
  transcribeVoiceAudio,
} from "../../../packages/commerce-core/src/voice.mjs";
import { walkMachine } from "../../../packages/commerce-core/src/ai-manager.mjs";
import { parseMultipart } from "./multipart.mjs";
import { renderDocsHtml } from "./docs.mjs";
import {
  paginationQuerySchema,
  createCartBodySchema,
  addItemBodySchema,
  evaluateBodySchema,
  reserveBodySchema,
  engageBodySchema,
  createStoreBodySchema,
  addDomainBodySchema,
  createRedirectBodySchema,
  createShippingRuleBodySchema,
  createTaxRuleBodySchema,
  createRevisionBodySchema,
  setFlagBodySchema,
  createCollectionBodySchema,
  addCollectionProductBodySchema,
  createAnnouncementBodySchema,
  createPromotionBodySchema,
  schedulerTriggerBodySchema,
  setLlmProviderBodySchema,
  postChatMessageBodySchema,
  sendWhatsappBodySchema,
  whatsappMessagesQuerySchema,
  createWhatsappFunnelBodySchema,
  whatsappFunnelsQuerySchema,
  recordWhatsappOptInBodySchema,
  testWhatsappFunnelEventBodySchema,
  createVoiceSessionBodySchema,
  submitVoiceTranscriptBodySchema,
  voiceSessionsQuerySchema,
  createSupplierFallbackBodySchema,
  fallbackBrowserTaskActionBodySchema,
  fallbackApiRequestActionBodySchema,
  createTelegramBotBodySchema,
  createTelegramChannelBodySchema,
  telegramMentionsQuerySchema,
  importTelegramMentionDraftBodySchema,
  bindTelegramChatBodySchema,
  recordTrackingBodySchema,
  recordTrackingEventBodySchema,
  shipmentsQuerySchema,
  shipmentNdrActionBodySchema,
  publicTrackQuerySchema,
  pageSchema,
} from "./schemas.mjs";

const MAX_BODY_BYTES = 1024 * 1024;

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw badRequest("body_too_large", "request body exceeds 1MB");
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw badRequest("invalid_json", "request body is not valid JSON");
  }
}

// The webhook route needs the UNALTERED raw body: the provider's HMAC
// is computed over exactly the bytes it sent, and JSON.parse would
// lose them. Returns the raw string ("" when there is no body).
async function readRawBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw badRequest("body_too_large", "request body exceeds 1MB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// The shipments events route needs BOTH: the parsed JSON for the
// owner path and the UNALTERED raw body for the carrier-webhook
// HMAC (the provider's signature is computed over exactly the
// bytes it sent, and JSON.parse would lose them).
async function readJsonBodyWithRaw(req) {
  const raw = await readRawBody(req);
  if (raw === "") return { json: {}, raw };
  try {
    return { json: JSON.parse(raw), raw };
  } catch {
    throw badRequest("invalid_json", "request body is not valid JSON");
  }
}

function parseQuery(req) {
  const url = new URL(req.url, "http://localhost");
  return Object.fromEntries(url.searchParams.entries());
}

// Wave 0068: the voice audio upload is multipart/form-data, not
// JSON — readJsonBody would refuse it as invalid JSON. The raw
// bytes are returned (never stored here) with their content type
// for the audio handler to parse. The 10 MB cap is enforced while
// reading: anything over it is a 413 with the named error, not a
// generic 400, and the bytes are never buffered past the cap.
const VOICE_AUDIO_MAX_BYTES = 10 * 1024 * 1024;

async function readRawVoiceUpload(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > VOICE_AUDIO_MAX_BYTES) throw new ApiError(413, "voice_audio_too_large", "audio upload exceeds 10 MB");
    chunks.push(chunk);
  }
  return { rawBuffer: Buffer.concat(chunks), contentType: req.headers["content-type"] ?? "" };
}

function validate(schema, data) {
  const result = schema.safeParse(data);
  if (!result.success) {
    const first = result.error.issues[0];
    throw badRequest("validation_error", `${first.path.join(".")}: ${first.message}`);
  }
  return result.data;
}

function isUuid(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/** Run fn(client) in a transaction with the caller's org AND trace set. */
async function withOrgTx(pool, orgId, fn, traceId) {
  return withTransaction(pool, async (client) => {
    await setOrg(client, orgId);
    if (traceId) await setTraceId(client, traceId);
    return fn(client);
  });
}

/** Map a Postgres error to an ApiError. Raise messages are operator-safe by construction. */
export function mapPgError(err) {
  if (err instanceof ApiError) return err;
  const code = err?.code;
  // API-key engine errors carry .code + (for limits) .retryAfterSeconds.
  if (code === "api_key_scope_missing") return forbidden(err.message ?? "this API key lacks the required scope");
  if (code === "api_key_rate_limited" || code === "api_key_daily_cap_exceeded") {
    return rateLimited(code, err.message ?? "rate limit exceeded", err.retryAfterSeconds ?? 60);
  }
  // Suspension enforcement (wave 0064): a suspended/cancelled
  // tenant's API refuses with the named error, 403, code preserved.
  if (code === "tenant_suspended" || code === "tenant_cancelled") {
    return new ApiError(403, code, err.message ?? "this merchant account is not active");
  }
  // Wave 0069: LLM engine errors carry .code; the validation ones
  // are client errors (400) with the code preserved, not 500s.
  if (code === "llm_provider_unknown" || code === "llm_base_url_ref_invalid" || code === "llm_prompt_contains_pii") {
    return badRequest(code, err.message ?? "invalid LLM request");
  }
  // Wave 0072: WhatsApp engine errors carry .code; the fail-closed
  // gate refusals are 403s with the code preserved, the bad-input
  // ones are 400s — never 500s. (whatsapp_funnel_not_found and
  // whatsapp_store_not_found are 404s via the generic *_not_found
  // rule below.)
  if (code === "whatsapp_optin_missing" || code === "whatsapp_approval_required" || code === "whatsapp_approval_not_approved") {
    return new ApiError(403, code, err.message ?? "WhatsApp send refused");
  }
  if (code === "whatsapp_bad_phone" || code === "whatsapp_unknown_template" || code === "whatsapp_template_param_missing" || code === "whatsapp_funnel_test_no_match") {
    return badRequest(code, err.message ?? "invalid WhatsApp request");
  }
  // Wave 0075: Telegram engine errors carry .code. A bad webhook
  // secret is a 401 with the code preserved (telegram_unauthorized
  // is never a 500); a plaintext credential ref is a 400; an
  // approval gate refusal is a 403; a bot that is not configured
  // is a 409. (telegram_*_not_found codes are 404s via the generic
  // *_not_found rule below.)
  if (code === "telegram_webhook_unauthorized") {
    return new ApiError(401, code, err.message ?? "Telegram webhook verification failed");
  }
  if (code === "telegram_token_ref_invalid" || code === "telegram_webhook_secret_ref_invalid") {
    return badRequest(code, err.message ?? "a Telegram credential must be a vault:// reference");
  }
  if (code === "telegram_approval_required" || code === "telegram_approval_not_approved") {
    return new ApiError(403, code, err.message ?? "Telegram action refused — approval required");
  }
  if (code === "telegram_not_configured") {
    return new ApiError(409, code, err.message ?? "no Telegram bot is configured");
  }
  if (code === "telegram_chat_already_bound") {
    return new ApiError(409, code, err.message ?? "this bot is already bound to another chat for this org");
  }
  if (code === "telegram_mention_no_name" || code === "telegram_update_invalid") {
    return badRequest(code, err.message ?? "invalid Telegram request");
  }
  if (code === "telegram_vault_unresolvable" || code === "telegram_send_failed") {
    return new ApiError(503, code, err.message ?? "the Telegram service is not available");
  }
  // Wave 0073: supplier fallback engine errors carry .code. The
  // approval gate (a browser task confirmed before approval) and
  // the internal-API execution refusal are 403s with the code
  // preserved; bad fallback input is a 400, never a 500.
  // (fallback_*_not_found codes are 404s via the generic
  // *_not_found rule below.)
  if (code === "browser_task_needs_approval" || code === "internal_api_execution_refused" || code === "browser_task_confirm_needs_human") {
    return new ApiError(403, code, err.message ?? "supplier fallback action refused");
  }
  if (code === "invalid_feed_url" || code === "internal_api_never_ready") {
    return badRequest(code, err.message ?? "invalid supplier fallback request");
  }
  if (typeof code === "string" && /^(fallback|browser_task|api_request|webhook)_/.test(code) && /(invalid|required|mismatch|refused|vault_ref)$/.test(code)) {
    return badRequest(code, err.message ?? "invalid supplier fallback request");
  }
  // Wave 0074: Shipment tracking + NDR engine errors carry .code.
  // Bad input (unknown carrier/event/reason, bad date, plaintext
  // secret) is a 400 with the code preserved; a webhook carrier
  // that is not configured is a 400; a bad/missing webhook
  // signature is a 401; max contact attempts is a 409 (the case
  // stays open for the owner). (*_not_found codes are 404s via
  // the generic rule below.)
  if (
    code === "shipment_unknown_carrier" ||
    code === "shipment_event_unknown" ||
    code === "shipment_source_unknown" ||
    code === "shipment_occurred_at_invalid" ||
    code === "shipment_template_unknown" ||
    code === "shipment_plaintext_secret_refused" ||
    code === "shipment_not_test_carrier" ||
    code === "ndr_reason_unknown"
  ) {
    return badRequest(code, err.message ?? "invalid shipment request");
  }
  if (code === "shipment_carrier_not_configured") {
    return badRequest(code, err.message ?? "no configured carrier for this shipment");
  }
  if (code === "shipment_webhook_signature_invalid") {
    return new ApiError(401, code, err.message ?? "carrier webhook signature verification failed");
  }
  if (code === "ndr_max_attempts_reached") {
    return new ApiError(409, code, err.message ?? "this NDR case has reached its contact attempts");
  }
  // State-machine refusals (approve before prepared, confirm
  // before executed, resolve before sent, commit before draft)
  // are conflicts, like the other illegal transitions in this file.
  if (typeof code === "string" && /_(not_prepared|not_approved|not_executed|not_failable|not_draft|not_resolvable)$/.test(code)) {
    return conflict(code, err.message ?? "illegal status transition");
  }
  // Wave 0068: Voice engine errors carry .code. A refused voice
  // decision is a 409 with the code preserved — a money step the
  // voice yes alone cannot grant (approval_required), an
  // observe_only policy (ai_observe_only), no spoken suggestion
  // waiting (voice_no_pending_suggestion), a session in the wrong
  // state (invalid_transition), or no STT/TTS provider configured
  // (voice_*_not_configured). The bad-input ones are 400s, never
  // 500s. (voice_session_not_found / voice_suggestion_not_found
  // are 404s via the generic *_not_found rule below.)
  if (
    code === "voice_no_pending_suggestion" ||
    code === "approval_required" ||
    code === "ai_observe_only" ||
    code === "invalid_transition" ||
    code === "voice_stt_not_configured" ||
    code === "voice_tts_not_configured"
  ) {
    return new ApiError(409, code, err.message ?? "voice request refused");
  }
  if (
    code === "voice_language_unknown" ||
    code === "voice_transcript_invalid" ||
    code === "voice_audio_ref_invalid" ||
    code === "voice_audio_type_unsupported" ||
    code === "voice_provider_unknown" ||
    code === "voice_kind_unknown" ||
    code === "voice_reply_text_invalid"
  ) {
    return badRequest(code, err.message ?? "invalid voice request");
  }
  // Engine "not found" errors (voice_*, owner-chat, ...) carry a
  // *_not_found code: they are 404s with the code preserved, never
  // 500s. A wrong-org id reads the same way (the row is invisible
  // to the caller), so existence is never leaked across orgs.
  if (typeof code === "string" && code.endsWith("_not_found")) {
    return new ApiError(404, code, err.message ?? "not found");
  }
  if (code === "23505") return conflict("conflict", "a record with this identity already exists");
  if (code === "23503") return badRequest("invalid_reference", "a referenced record does not exist");
  if (code === "23514") return badRequest("constraint_violation", "the value violates a constraint");
  if (code === "42501") return forbidden("the database refused this operation");
  if (code === "P0001") {
    const msg = err.message ?? "";
    if (/insufficient budget/.test(msg)) return conflict("insufficient_budget", msg);
    if (/kill switch active/.test(msg)) return conflict("kill_switch_active", msg);
    // Check the "already" cases BEFORE "does not exist": the P1-09
    // release/revoke raises conflate them in one message
    // ('already released or does not exist'), and the router has
    // already checked existence by then.
    if (/already released|already revoked|not active|illegal status transition/.test(msg)) return conflict("conflict", msg);
    if (/does not exist/.test(msg)) return notFound(msg);
    return badRequest("bad_request", msg);
  }
  console.error(err);
  return new ApiError(500, "internal_error", "internal error");
}

function send(res, status, body, traceId, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  const headers = { "content-type": "application/json", "content-length": Buffer.byteLength(payload), ...extraHeaders };
  if (traceId) headers["x-trace-id"] = traceId;
  res.writeHead(status, headers);
  res.end(payload);
}

function sendHtml(res, status, html, traceId) {
  const headers = { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html) };
  if (traceId) headers["x-trace-id"] = traceId;
  res.writeHead(status, headers);
  res.end(html);
}

function sendError(res, err, traceId) {
  const apiErr = mapPgError(err);
  const extra = apiErr.retryAfterSeconds != null ? { "retry-after": String(apiErr.retryAfterSeconds) } : {};
  send(res, apiErr.status, { error: { code: apiErr.code, message: apiErr.message } }, traceId, extra);
}

/** Write one audit row for a control action, stamped with the request's trace ID. */
async function writeAudit(client, { orgId, actorRef, entityType, entityId, action, details, traceId }) {
  await client.query(
    `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details, trace_id)
     VALUES ($1, 'owner', $2, $3, $4, $5, $6::jsonb, $7)`,
    [orgId, actorRef, entityType, entityId, action, JSON.stringify(details), traceId],
  );
}

// ---- shared loaders (inside an org transaction) ----

async function loadStoreOrg(client, storeId) {
  const { rows } = await client.query("SELECT org_id FROM stores WHERE id = $1", [storeId]);
  if (rows.length === 0) throw notFound("store not found");
  return rows[0].org_id;
}

async function loadCart(client, cartId, auth) {
  const { rows } = await client.query("SELECT * FROM carts WHERE id = $1", [cartId]);
  if (rows.length === 0) throw notFound("cart not found");
  const cart = rows[0];
  if (auth.kind === "customer" && cart.customer_id !== auth.customerId) {
    throw forbidden("this cart belongs to another customer");
  }
  return cart;
}

// ---- API-key + unauthenticated rate limits (Wave 0064) ----

// Per-minute limiting for API keys is worker-local (see
// api-keys.mjs): the durable, cross-process limit is the daily plan
// cap. The unauthenticated limit is likewise worker-local, keyed by
// client IP. Cloud Run terminates TLS and sets x-forwarded-for; the
// first entry is the client IP when the service sits behind that
// proxy. x-forwarded-for is spoofable if the service is ever exposed
// without the proxy in front — the limit is a guard, not identity.
//
// Wave 0066 adds a DURABLE fixed-window check alongside both
// worker-local guards (reliability-rate-limit.mjs): per API key and
// per IP, in reliability_rate_limit_buckets, so the limit survives
// restarts and coordinates across processes. The durable budgets
// are deliberately generous backstops (env-overridable for tests) —
// the tighter worker-local guards trip first in-process. A live
// block for the key/IP answers 429 too, unless the caller is a
// known-good monitoring bot (allowlisted UA — never blocked).
export const UNAUTHENTICATED_PER_MINUTE = 120;
export const DURABLE_API_KEY_PER_MINUTE = 1000;
export const DURABLE_IP_PER_MINUTE = 300;

/** Durable per-minute budget for one API key (env-overridable for tests). */
export function durableApiKeyPerMinute() {
  const n = Number.parseInt(process.env.RELIABILITY_API_KEY_PER_MINUTE ?? String(DURABLE_API_KEY_PER_MINUTE), 10);
  return Number.isInteger(n) && n > 0 ? n : DURABLE_API_KEY_PER_MINUTE;
}

/** Durable per-minute budget for one unauthenticated IP (env-overridable for tests). */
export function durableIpPerMinute() {
  const n = Number.parseInt(process.env.RELIABILITY_IP_PER_MINUTE ?? String(DURABLE_IP_PER_MINUTE), 10);
  return Number.isInteger(n) && n > 0 ? n : DURABLE_IP_PER_MINUTE;
}

const unauthBuckets = new Map();

/** Test/support only: clear the worker-local unauthenticated buckets (and the API-key minute buckets). */
export function resetRateLimitState() {
  unauthBuckets.clear();
  resetApiKeyRateLimitState();
}

export function clientIp(req) {
  const forwarded = req.headers?.["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim().length > 0) {
    return forwarded.split(",")[0].trim();
  }
  return req.socket?.remoteAddress ?? "unknown";
}

function checkUnauthenticatedLimit(req) {
  const ip = clientIp(req);
  const nowMs = Date.now();
  const hits = (unauthBuckets.get(ip) ?? []).filter((t) => t > nowMs - 60000);
  if (hits.length >= UNAUTHENTICATED_PER_MINUTE) {
    const retryAfter = Math.max(1, Math.ceil((hits[0] + 60000 - nowMs) / 1000));
    throw rateLimited("rate_limited", "too many unauthenticated requests from this address", retryAfter);
  }
  hits.push(nowMs);
  unauthBuckets.set(ip, hits);
}

// ---- Wave 0069: scheduler trigger (service-to-service) ----
//
// The trigger is Cloud Scheduler -> API, NOT an owner/customer
// session: the Bearer token is BRAIN_SCHEDULER_TOKEN, compared
// timing-safe, and the route never goes through resolveAuth (see
// handleRequest). A second, tighter per-IP bucket (10/min) sits on
// top of the generic /v1 unauthenticated + durable guards that
// handleRequest already applies to this route. The bucket counts
// authenticated calls only (it is checked after the token): it
// guards the scheduler job against a hammering token holder, e.g.
// a misconfigured loop — token brute force is already capped by
// the generic guards. The trigger NEVER runs a money step:
// brain_cycle drafts only by design, and the allowlist below is
// exactly ["brain_cycle"] for v1.
export const SCHEDULER_TRIGGER_PER_MINUTE = 10;
const triggerBuckets = new Map();

/** Test/support only: clear the worker-local scheduler-trigger buckets. */
export function resetSchedulerTriggerRateLimitState() {
  triggerBuckets.clear();
}

function checkSchedulerTriggerLimit(headers) {
  const forwarded = headers?.["x-forwarded-for"];
  const ip = typeof forwarded === "string" && forwarded.trim().length > 0 ? forwarded.split(",")[0].trim() : "unknown";
  const nowMs = Date.now();
  const hits = (triggerBuckets.get(ip) ?? []).filter((t) => t > nowMs - 60000);
  if (hits.length >= SCHEDULER_TRIGGER_PER_MINUTE) {
    const retryAfter = Math.max(1, Math.ceil((hits[0] + 60000 - nowMs) / 1000));
    throw rateLimited("scheduler_trigger_rate_limited", "too many scheduler trigger calls from this address", retryAfter);
  }
  hits.push(nowMs);
  triggerBuckets.set(ip, hits);
}

function schedulerServiceTokenMatches(headers) {
  const configured = process.env.BRAIN_SCHEDULER_TOKEN;
  if (typeof configured !== "string" || configured.length === 0) return false;
  const header = headers?.authorization ?? "";
  const match = /^Bearer\s+(\S+)$/.exec(header);
  if (!match) return false;
  // Compare SHA-256 hashes so the comparison is fixed-length and
  // timing-safe regardless of the token lengths. A missing env var
  // fails closed (no token can match).
  const presented = createHash("sha256").update(match[1]).digest();
  const expected = createHash("sha256").update(configured).digest();
  return timingSafeEqual(presented, expected);
}

/**
 * Resolve the single owner org for the service trigger. The admin
 * scheduler-run route resolves its org from the owner session
 * (resolveAdminOrg); the trigger has no session, so the org is the
 * deployment's owner org, configured as BRAIN_SCHEDULER_ORG_ID.
 * There is deliberately NO "first org" fallback: organizations has
 * FORCED RLS (org_isolation: id = app.org_id), so an org-count
 * query through the app role returns zero rows — the org can only
 * be named, never discovered. Unset or unknown fails closed with
 * scheduler_trigger_org_unresolved.
 */
async function resolveTriggerOrg(pool) {
  const configured = (process.env.BRAIN_SCHEDULER_ORG_ID ?? "").trim();
  if (!configured || !isUuid(configured)) {
    throw new ApiError(500, "scheduler_trigger_org_unresolved", "BRAIN_SCHEDULER_ORG_ID is not set to a valid org id — the scheduler trigger needs the deployment's owner org configured");
  }
  const found = await withTransaction(pool, async (client) => {
    await setOrg(client, configured);
    const { rows } = await client.query("SELECT id FROM organizations WHERE id = $1", [configured]);
    return rows.length > 0;
  });
  if (!found) {
    throw new ApiError(500, "scheduler_trigger_org_unresolved", "BRAIN_SCHEDULER_ORG_ID names no organization");
  }
  return configured;
}

// Durable daily-cap + worker-local per-minute check for an api_key
// caller. Throws a 429 ApiError on breach.
export async function enforceApiKeyLimits(pool, auth, traceId) {
  try {
    await withOrgTx(pool, auth.orgId, async (client) => {
      await checkApiKeyRateLimit(client, auth.orgId, { keyId: auth.keyId, maxRequestsPerMinute: auth.maxRequestsPerMinute, date: utcToday() });
    }, traceId);
  } catch (err) {
    throw mapPgError(err);
  }
}

// Durable fixed-window check for a /v1 caller (Wave 0066), on top
// of the worker-local guards: a live block for the key/IP, then the
// per-key (api_key) or per-IP (unauthenticated) durable bucket.
// Throws a 429 ApiError on breach. Known-good monitoring bots
// bypass both the block and the bucket. Owner/customer callers are
// not keyed here (their per-IP bucket is checked only when they
// arrive without a usable Bearer token — see handleRequest).
export async function enforceDurableApiLimits(pool, auth, req, traceId) {
  const userAgent = req.headers?.["user-agent"] ?? "";
  if (isAllowlistedBot(userAgent)) return;
  const isKey = auth?.kind === "api_key";
  const key = isKey ? `key:${auth.keyId}:/v1` : `ip:${clientIp(req)}:/v1`;
  const orgId = isKey ? auth.orgId : null;
  const limit = isKey ? durableApiKeyPerMinute() : durableIpPerMinute();
  try {
    if (isKey) {
      await withOrgTx(pool, orgId, async (client) => {
        const blocked = await isBlocked(client, { key, orgId, userAgent });
        if (blocked) throw rateLimited("rate_limit_blocked", `this API key is temporarily blocked: ${blocked.reason}`, Math.max(1, Math.ceil((new Date(blocked.expiresAt) - Date.now()) / 1000)));
        const result = await consumeRateLimit(client, { key, orgId, limit, windowSeconds: 60 });
        if (!result.allowed) throw rateLimited("rate_limit_exceeded", "durable per-minute rate limit exceeded for this API key", result.retryAfterSeconds);
      }, traceId);
    } else {
      await withTransaction(pool, async (client) => {
        const blocked = await isBlocked(client, { key, orgId, userAgent });
        if (blocked) throw rateLimited("rate_limit_blocked", `this address is temporarily blocked: ${blocked.reason}`, Math.max(1, Math.ceil((new Date(blocked.expiresAt) - Date.now()) / 1000)));
        const result = await consumeRateLimit(client, { key, orgId, limit, windowSeconds: 60 });
        if (!result.allowed) throw rateLimited("rate_limit_exceeded", "durable per-minute rate limit exceeded for this address", result.retryAfterSeconds);
      });
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw mapPgError(err);
  }
}

// Record one completed api_key call (durable daily row + the
// per-minute bucket hit). Metering must never break the API: a
// recording failure is logged and swallowed by the caller.
async function recordCompletedApiKeyCall(pool, auth, traceId) {
  await withOrgTx(pool, auth.orgId, async (client) => {
    await recordApiKeyCall(client, auth.orgId, { keyId: auth.keyId, date: utcToday() });
  }, traceId);
}

async function docsRoute() {
  return { status: 200, body: renderDocsHtml(), contentType: "text/html" };
}

// ---- handlers ----

async function health(pool) {
  try {
    await checkDb(pool);
    return { status: 200, body: { status: "ok", db: "ok" } };
  } catch {
    return { status: 503, body: { status: "degraded", db: "down" } };
  }
}

async function listProducts(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner", "customer", "api_key"]);
  if (auth.kind === "api_key") requireApiScope(auth, "products.read");
  const { limit, offset } = validate(paginationQuerySchema, query);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const products = await withOrgTx(pool, auth.orgId, async (client) => {
    await loadStoreOrg(client, params.storeId);
    const whereStatus = auth.kind === "customer" ? "AND p.status = 'active'" : "";
    const { rows } = await client.query(
      `SELECT p.id, p.slug, p.name, p.status, v.id AS variant_id, v.sku, v.price_minor, v.currency
       FROM products p LEFT JOIN product_variants v ON v.product_id = p.id
       WHERE p.store_id = $1 ${whereStatus}
       ORDER BY p.created_at ASC, v.created_at ASC LIMIT $2 OFFSET $3`,
      [params.storeId, limit, offset],
    );
    const byId = new Map();
    for (const row of rows) {
      if (!byId.has(row.id)) {
        byId.set(row.id, { id: row.id, slug: row.slug, name: row.name, status: row.status, variants: [] });
      }
      if (row.variant_id) {
        byId.get(row.id).variants.push({ id: row.variant_id, sku: row.sku, price_minor: row.price_minor, currency: row.currency });
      }
    }
    return [...byId.values()];
  }, traceId);
  return { status: 200, body: { products, limit, offset } };
}

async function createCart(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner", "customer"]);
  const input = validate(createCartBodySchema, body);
  let customerId = null;
  if (auth.kind === "customer") {
    if (input.customer_id && input.customer_id !== auth.customerId) {
      throw forbidden("customers can only create carts for themselves");
    }
    customerId = auth.customerId;
  } else if (input.customer_id) {
    customerId = input.customer_id;
  }
  const cart = await withOrgTx(pool, auth.orgId, async (client) => {
    await loadStoreOrg(client, input.store_id);
    if (customerId) {
      const { rows } = await client.query("SELECT id FROM customers WHERE id = $1", [customerId]);
      if (rows.length === 0) throw notFound("customer not found");
    }
    const tokenHash = sha256Hex(randomBytes(32).toString("hex"));
    const { rows } = await client.query(
      `INSERT INTO carts (store_id, session_token_hash, customer_id, currency, status, expires_at)
       VALUES ($1, $2, $3, $4, 'active', now() + interval '24 hours')
       RETURNING id, store_id, customer_id, currency, status, expires_at`,
      [input.store_id, tokenHash, customerId, input.currency],
    );
    const row = rows[0];
    return {
      cart: {
        cart_id: row.id,
        store_id: row.store_id,
        customer_id: row.customer_id,
        currency: row.currency,
        status: row.status,
        expires_at: row.expires_at.toISOString(),
      },
      items: [],
    };
  }, traceId);
  return { status: 201, body: cart };
}

async function getCart(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner", "customer"]);
  if (!isUuid(params.cartId)) throw badRequest("validation_error", "cartId: must be a UUID");
  const result = await withOrgTx(pool, auth.orgId, async (client) => {
    const cart = await loadCart(client, params.cartId, auth);
    const { rows } = await client.query(
      `SELECT ci.id, ci.variant_id, v.sku, ci.quantity, ci.unit_price_minor, ci.currency
       FROM cart_items ci JOIN product_variants v ON v.id = ci.variant_id
       WHERE ci.cart_id = $1 ORDER BY ci.created_at ASC`,
      [params.cartId],
    );
    return {
      cart: {
        cart_id: cart.id,
        store_id: cart.store_id,
        customer_id: cart.customer_id,
        currency: cart.currency,
        status: cart.status,
        expires_at: cart.expires_at.toISOString(),
      },
      items: rows.map((r) => ({
        id: r.id,
        variant_id: r.variant_id,
        sku: r.sku,
        quantity: r.quantity,
        unit_price_minor: r.unit_price_minor,
        currency: r.currency,
      })),
    };
  }, traceId);
  return { status: 200, body: result };
}

async function addCartItem(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner", "customer"]);
  if (!isUuid(params.cartId)) throw badRequest("validation_error", "cartId: must be a UUID");
  const input = validate(addItemBodySchema, body);
  const item = await withOrgTx(pool, auth.orgId, async (client) => {
    const cart = await loadCart(client, params.cartId, auth);
    if (cart.status !== "active") throw conflict("cart_not_active", "items can only be added to an active cart");
    const { rows } = await client.query(
      `SELECT v.id, v.sku, v.price_minor, v.currency, p.store_id
       FROM product_variants v JOIN products p ON p.id = v.product_id
       WHERE v.id = $1`,
      [input.variant_id],
    );
    if (rows.length === 0) throw notFound("variant not found");
    if (rows[0].store_id !== cart.store_id) throw badRequest("variant_store_mismatch", "the variant does not belong to this cart's store");
    const variant = rows[0];
    const { rows: inserted } = await client.query(
      `INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, variant_id, quantity, unit_price_minor, currency`,
      [params.cartId, input.variant_id, input.quantity, variant.price_minor, variant.currency],
    );
    const row = inserted[0];
    return { id: row.id, variant_id: row.variant_id, sku: variant.sku, quantity: row.quantity, unit_price_minor: row.unit_price_minor, currency: row.currency };
  }, traceId);
  return { status: 201, body: item };
}

async function checkoutCart(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner", "customer"]);
  if (!isUuid(params.cartId)) throw badRequest("validation_error", "cartId: must be a UUID");
  const result = await withOrgTx(pool, auth.orgId, async (client) => {
    const cart = await loadCart(client, params.cartId, auth);
    if (cart.status !== "active") throw conflict("cart_not_active", "only an active cart can be checked out");
    const { rows: existing } = await client.query("SELECT id FROM checkout_sessions WHERE cart_id = $1", [params.cartId]);
    if (existing.length > 0) throw conflict("checkout_exists", "this cart already has a checkout session");
    const { rows: items } = await client.query(
      "SELECT variant_id, quantity, unit_price_minor, currency FROM cart_items WHERE cart_id = $1 ORDER BY created_at ASC",
      [params.cartId],
    );
    if (items.length === 0) throw conflict("cart_empty", "cannot check out an empty cart");
    // The cart stays 'active' until an order is placed from the
    // checkout (P2) — checkout creation only freezes prices.
    const { rows: [checkout] } = await client.query(
      `INSERT INTO checkout_sessions (cart_id, currency, status, expires_at)
       VALUES ($1, $2, 'created', now() + interval '1 hour') RETURNING id, expires_at`,
      [params.cartId, cart.currency],
    );
    for (const item of items) {
      const { rows: [quote] } = await client.query(
        `INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until)
         VALUES ($1, $2, $3, now() + interval '15 minutes') RETURNING id`,
        [item.variant_id, item.unit_price_minor, item.currency],
      );
      await client.query(
        `INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [checkout.id, item.variant_id, quote.id, item.quantity, item.unit_price_minor, item.currency],
      );
    }
    // The total is trigger-maintained from the lines — read it back.
    const { rows: [total] } = await client.query("SELECT total_minor, status FROM checkout_sessions WHERE id = $1", [checkout.id]);
    return {
      checkout_id: checkout.id,
      cart_id: params.cartId,
      total_minor: total.total_minor,
      currency: cart.currency,
      status: total.status,
      expires_at: checkout.expires_at.toISOString(),
    };
  }, traceId);
  return { status: 201, body: result };
}

async function getOrder(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner", "customer"]);
  if (!isUuid(params.orderId)) throw badRequest("validation_error", "orderId: must be a UUID");
  const result = await withOrgTx(pool, auth.orgId, async (client) => {
    const { rows } = await client.query("SELECT * FROM merchant_orders WHERE id = $1", [params.orderId]);
    if (rows.length === 0) throw notFound("order not found");
    const order = rows[0];
    if (auth.kind === "customer" && order.customer_id !== auth.customerId) {
      throw forbidden("this order belongs to another customer");
    }
    const { rows: lines } = await client.query(
      "SELECT id, variant_id, quantity, unit_price_minor, line_total_minor, currency FROM merchant_order_lines WHERE order_id = $1 ORDER BY created_at ASC",
      [params.orderId],
    );
    return {
      order: {
        order_id: order.id,
        store_id: order.store_id,
        checkout_id: order.checkout_id,
        order_number: order.order_number,
        status: order.status,
        total_minor: order.total_minor,
        currency: order.currency,
        customer_id: order.customer_id,
      },
      lines: lines.map((l) => ({
        id: l.id,
        variant_id: l.variant_id,
        quantity: l.quantity,
        unit_price_minor: l.unit_price_minor,
        line_total_minor: l.line_total_minor,
        currency: l.currency,
      })),
    };
  }, traceId);
  return { status: 200, body: result };
}

async function getCustomerMe(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["customer"]);
  const customer = await withOrgTx(pool, auth.orgId, async (client) => {
    const { rows } = await client.query("SELECT id, org_id, email, name, phone, status FROM customers WHERE id = $1", [auth.customerId]);
    if (rows.length === 0) throw notFound("customer not found");
    return rows[0];
  }, traceId);
  return { status: 200, body: { id: customer.id, org_id: customer.org_id, email: customer.email, name: customer.name, phone: customer.phone, status: customer.status } };
}

async function evaluatePolicy(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(evaluateBodySchema, body);
  const result = await withOrgTx(pool, auth.orgId, async (client) => {
    const { rows } = await client.query("SELECT * FROM evaluate_policy($1, $2, $3::jsonb)", [auth.orgId, input.action, JSON.stringify(input.context)]);
    return rows[0];
  }, traceId);
  return { status: 200, body: { decision: result.decision, policy_id: result.policy_id, reason: result.reason } };
}

async function reserveBudget(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.budgetId)) throw badRequest("validation_error", "budgetId: must be a UUID");
  const input = validate(reserveBodySchema, body);
  const result = await withOrgTx(pool, auth.orgId, async (client) => {
    const { rows } = await client.query("SELECT id FROM budgets WHERE id = $1", [params.budgetId]);
    if (rows.length === 0) throw notFound("budget not found");
    const { rows: [reserved] } = await client.query("SELECT reserve_budget($1, $2, $3, $4, $5) AS id", [
      params.budgetId,
      input.reference_type,
      input.reference_id,
      input.amount_minor,
      input.expires_at,
    ]);
    const { rows: [avail] } = await client.query("SELECT budget_available($1) AS n", [params.budgetId]);
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "budget",
      entityId: params.budgetId,
      action: "reserve",
      details: { reference_type: input.reference_type, reference_id: input.reference_id, amount_minor: input.amount_minor },
      traceId,
    });
    return { reservation_id: reserved.id, budget_id: params.budgetId, available_minor: Number(avail.n) };
  }, traceId);
  return { status: 201, body: result };
}

async function engageKillSwitch(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(engageBodySchema, body);
  const result = await withOrgTx(pool, auth.orgId, async (client) => {
    const { rows } = await client.query("SELECT engage_kill_switch($1, $2, $3, $4) AS id", [auth.orgId, input.scope, input.reason, auth.memberId]);
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "kill_switch",
      entityId: rows[0].id,
      action: "engage",
      details: { scope: input.scope, reason: input.reason },
      traceId,
    });
    return { switch_id: rows[0].id, scope: input.scope, reason: input.reason };
  }, traceId);
  return { status: 201, body: result };
}

async function releaseKillSwitch(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.switchId)) throw badRequest("validation_error", "switchId: must be a UUID");
  await withOrgTx(pool, auth.orgId, async (client) => {
    const { rows } = await client.query("SELECT id FROM kill_switches WHERE id = $1", [params.switchId]);
    if (rows.length === 0) throw notFound("kill switch not found");
    await client.query("SELECT release_kill_switch($1, $2)", [params.switchId, auth.memberId]);
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "kill_switch",
      entityId: params.switchId,
      action: "release",
      details: {},
      traceId,
    });
  }, traceId);
  return { status: 200, body: { released: true } };
}


// ---- stores: registry / wizard (P2-09) ----

// The wizard seeds the four legal pages as DRAFTS with
// clearly-labelled template text. Drafts are never visible to
// guests — the owner edits and publishes each one. No legal text
// is ever invented as the store's policy.
const TEMPLATE_LEGAL = {
  terms: { title: "Terms of Service", body: "Template text — replace this with your store's terms of service before publishing." },
  privacy: { title: "Privacy Policy", body: "Template text — replace this with your store's privacy policy before publishing." },
  returns: { title: "Returns", body: "Template text — replace this with your store's returns policy before publishing." },
  faq: { title: "FAQ", body: "Template text — replace this with your store's frequently asked questions before publishing." },
};

/** Same normalization as the storefront resolver (resolve.mjs). */
function normalizeHostname(raw) {
  let host = raw.trim().toLowerCase();
  const colon = host.lastIndexOf(":");
  if (colon > -1) host = host.slice(0, colon);
  if (host.endsWith(".")) host = host.slice(0, -1);
  return host;
}

function slugify(name) {
  return name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100) || "brand";
}

/**
 * The wizard: one call creates the brand (when new), the store
 * (draft), its primary domain (unverified — verification is
 * DNS-based, later), a default theme (empty tokens: the
 * storefront applies its defaults), a draft home page and the
 * four legal pages as template drafts. All in one transaction.
 */
async function createStore(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(createStoreBodySchema, body);
  if ((!!input.brand_id) === (!!input.brand_name)) {
    throw badRequest("validation_error", "exactly one of brand_id or brand_name is required");
  }
  const hostname = input.hostname ? normalizeHostname(input.hostname) : null;
  if (hostname !== null && hostname.length === 0) throw badRequest("validation_error", "hostname: must not be empty");
  const detail = await withOrgTx(pool, auth.orgId, async (client) => {
    let brandId = input.brand_id ?? null;
    let brandName = input.brand_name ?? null;
    if (!brandId) {
      const slug = slugify(input.brand_name);
      const { rows } = await client.query(
        "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
        [auth.orgId, slug, input.brand_name],
      ).catch((err) => {
        if (err.code === "23505") throw conflict("brand_slug_taken", "a brand with this slug already exists");
        throw err;
      });
      brandId = rows[0].id;
    } else {
      const { rows } = await client.query("SELECT id, name FROM brands WHERE id = $1", [brandId]);
      if (rows.length === 0) throw notFound("brand not found");
      brandName = rows[0].name;
    }
    const { rows: [store] } = await client.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, $5) RETURNING id, slug, name, status, default_currency, brand_id",
      [auth.orgId, brandId, input.slug, input.name, input.default_currency],
    ).catch((err) => {
      if (err.code === "23505") throw conflict("store_slug_taken", "a store with this slug already exists");
      throw err;
    });
    let domain = null;
    if (hostname) {
      const { rows: [d] } = await client.query(
        "INSERT INTO domains (store_id, hostname, is_primary) VALUES ($1, $2, true) RETURNING id, hostname, is_primary, verified_at",
        [store.id, hostname],
      ).catch((err) => {
        if (err.code === "23505") throw conflict("hostname_taken", "this hostname is already registered");
        throw err;
      });
      domain = { id: d.id, hostname: d.hostname, is_primary: d.is_primary, verified_at: null };
    }
    const { rows: [theme] } = await client.query(
      "INSERT INTO themes (org_id, store_id, name, tokens, is_active) VALUES ($1, $2, 'Default', '{}'::jsonb, true) RETURNING name",
      [auth.orgId, store.id],
    );
    const { rows: [home] } = await client.query(
      "INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, 'home', 'Home', 'draft') RETURNING id",
      [auth.orgId, store.id],
    );
    await client.query(
      "INSERT INTO page_blocks (org_id, page_id, type, position, settings) VALUES ($1, $2, 'hero', 0, $3::jsonb)",
      [auth.orgId, home.id, JSON.stringify({ type: "hero", heading: input.name, subheading: "Template — edit before publishing" })],
    );
    const pages = [{ slug: "home", title: "Home", status: "draft" }];
    for (const [slug, tpl] of Object.entries(TEMPLATE_LEGAL)) {
      const { rows: [page] } = await client.query(
        "INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, $3, $4, 'draft') RETURNING id",
        [auth.orgId, store.id, slug, tpl.title],
      );
      await client.query(
        "INSERT INTO page_blocks (org_id, page_id, type, position, settings) VALUES ($1, $2, 'text', 0, $3::jsonb)",
        [auth.orgId, page.id, JSON.stringify({ type: "text", body: tpl.body, align: "left" })],
      );
      pages.push({ slug, title: tpl.title, status: "draft" });
    }
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "store",
      entityId: store.id,
      action: "store_created",
      details: { slug: input.slug },
      traceId,
    });
    return {
      id: store.id,
      slug: store.slug,
      name: store.name,
      status: store.status,
      default_currency: store.default_currency,
      brand_id: store.brand_id,
      brand_name: brandName,
      domains: domain ? [domain] : [],
      theme: theme.name,
      pages,
      products: 0,
      orders: 0,
    };
  }, traceId);
  return { status: 201, body: { store: detail, preview_url: `/preview/${detail.id}` } };
}

async function listStores(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const { rows } = await withOrgTx(pool, auth.orgId, async (client) => {
    const { rows } = await client.query(
      `SELECT s.id, s.slug, s.name, s.status, s.default_currency, s.brand_id, b.name AS brand_name,
              (SELECT count(*)::int FROM domains d WHERE d.store_id = s.id) AS domains,
              (SELECT count(*)::int FROM domains d WHERE d.store_id = s.id AND d.verified_at IS NOT NULL) AS verified_domains,
              (SELECT count(*)::int FROM pages p WHERE p.store_id = s.id AND p.status = 'published') AS published_pages,
              (SELECT count(*)::int FROM products pr WHERE pr.store_id = s.id) AS products
       FROM stores s JOIN brands b ON b.id = s.brand_id
       ORDER BY s.created_at ASC, s.slug ASC`,
    );
    return { rows };
  }, traceId);
  return { status: 200, body: { stores: rows } };
}

async function getStore(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const detail = await withOrgTx(pool, auth.orgId, async (client) => {
    const { rows: [s] } = await client.query(
      "SELECT s.id, s.slug, s.name, s.status, s.default_currency, s.brand_id, b.name AS brand_name FROM stores s JOIN brands b ON b.id = s.brand_id WHERE s.id = $1",
      [params.storeId],
    );
    if (!s) throw notFound("store not found");
    const { rows: domains } = await client.query(
      "SELECT id, hostname, is_primary, verified_at FROM domains WHERE store_id = $1 ORDER BY is_primary DESC, hostname ASC",
      [s.id],
    );
    const { rows: [theme] } = await client.query(
      "SELECT name FROM themes WHERE store_id = $1 AND is_active ORDER BY updated_at DESC LIMIT 1",
      [s.id],
    );
    const { rows: pages } = await client.query(
      "SELECT slug, title, status FROM pages WHERE store_id = $1 ORDER BY slug ASC",
      [s.id],
    );
    const { rows: [{ products }] } = await client.query(
      "SELECT count(*)::int AS products FROM products WHERE store_id = $1",
      [s.id],
    );
    const { rows: [{ orders }] } = await client.query(
      "SELECT count(*)::int AS orders FROM merchant_orders WHERE store_id = $1",
      [s.id],
    );
    return {
      id: s.id,
      slug: s.slug,
      name: s.name,
      status: s.status,
      default_currency: s.default_currency,
      brand_id: s.brand_id,
      brand_name: s.brand_name,
      domains: domains.map((d) => ({
        id: d.id,
        hostname: d.hostname,
        is_primary: d.is_primary,
        verified_at: d.verified_at ? new Date(d.verified_at).toISOString() : null,
      })),
      theme: theme?.name ?? null,
      pages: pages.map((p) => ({ slug: p.slug, title: p.title, status: p.status })),
      products,
      orders,
    };
  }, traceId);
  return { status: 200, body: detail };
}

async function addDomain(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const input = validate(addDomainBodySchema, body);
  const hostname = normalizeHostname(input.hostname);
  if (!hostname) throw badRequest("validation_error", "hostname: must not be empty");
  const domain = await withOrgTx(pool, auth.orgId, async (client) => {
    const { rows: [s] } = await client.query("SELECT id FROM stores WHERE id = $1", [params.storeId]);
    if (!s) throw notFound("store not found");
    if (input.is_primary) {
      await client.query("UPDATE domains SET is_primary = false WHERE store_id = $1 AND is_primary", [s.id]);
    }
    const { rows: [d] } = await client.query(
      "INSERT INTO domains (store_id, hostname, is_primary) VALUES ($1, $2, $3) RETURNING id, hostname, is_primary, verified_at",
      [s.id, hostname, input.is_primary],
    ).catch((err) => {
      if (err.code === "23505") throw conflict("hostname_taken", "this hostname is already registered");
      throw err;
    });
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "domain",
      entityId: d.id,
      action: "domain_added",
      details: { store_id: s.id, hostname },
      traceId,
    });
    return { id: d.id, hostname: d.hostname, is_primary: d.is_primary, verified_at: null };
  }, traceId);
  return { status: 201, body: domain };
}


async function listRedirects(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const { rows } = await withOrgTx(pool, auth.orgId, async (client) => {
    const { rows: [s] } = await client.query("SELECT id FROM stores WHERE id = $1", [params.storeId]);
    if (!s) throw notFound("store not found");
    const { rows } = await client.query(
      "SELECT id, source_path, target_path, status_code FROM redirects WHERE store_id = $1 ORDER BY source_path ASC",
      [s.id],
    );
    return { rows };
  }, traceId);
  return { status: 200, body: { redirects: rows } };
}

async function createRedirect(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const input = validate(createRedirectBodySchema, body);
  if (input.source_path === input.target_path) {
    throw badRequest("validation_error", "source_path: must differ from target_path");
  }
  const redirect = await withOrgTx(pool, auth.orgId, async (client) => {
    const { rows: [s] } = await client.query("SELECT id FROM stores WHERE id = $1", [params.storeId]);
    if (!s) throw notFound("store not found");
    const { rows: [r] } = await client.query(
      "INSERT INTO redirects (org_id, store_id, source_path, target_path, status_code) VALUES ($1, $2, $3, $4, $5) RETURNING id, source_path, target_path, status_code",
      [auth.orgId, s.id, input.source_path, input.target_path, input.status_code],
    ).catch((err) => {
      if (err.code === "23505") throw conflict("redirect_exists", "a redirect for this source path already exists");
      throw err;
    });
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "redirect",
      entityId: r.id,
      action: "redirect_created",
      details: { store_id: s.id, source_path: input.source_path, target_path: input.target_path },
      traceId,
    });
    return r;
  }, traceId);
  return { status: 201, body: redirect };
}


async function requireStore(pool, client, storeId) {
  const { rows: [s] } = await client.query("SELECT id FROM stores WHERE id = $1", [storeId]);
  if (!s) throw notFound("store not found");
  return s;
}

function revisionConflict(err) {
  if (err?.code === "revision_not_draft") throw conflict("revision_not_draft", err.message);
  if (err?.code === "revision_not_rollbackable") throw conflict("revision_not_rollbackable", err.message);
  throw err;
}

async function listRevisions(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const { rows } = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const { rows } = await client.query(
      "SELECT id, revision_number, status, note, published_at, created_at FROM site_revisions WHERE store_id = $1 ORDER BY revision_number ASC",
      [params.storeId],
    );
    return { rows };
  }, traceId);
  return { status: 200, body: { revisions: rows } };
}

async function createRevisionRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const input = validate(createRevisionBodySchema, body ?? {});
  const revision = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const rev = await createRevision(client, auth.orgId, params.storeId, { note: input.note, createdBy: auth.memberId });
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "site_revision",
      entityId: rev.id,
      action: "revision_created",
      details: { store_id: params.storeId, revision_number: rev.revision_number },
      traceId,
    });
    return rev;
  }, traceId);
  return { status: 201, body: revision };
}

async function getRevision(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId) || !isUuid(params.revisionId)) throw badRequest("validation_error", "storeId and revisionId must be UUIDs");
  const revision = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const { rows: [rev] } = await client.query(
      "SELECT id, revision_number, status, note, snapshot, published_at, created_at FROM site_revisions WHERE store_id = $1 AND id = $2",
      [params.storeId, params.revisionId],
    );
    if (!rev) throw notFound("revision not found");
    return rev;
  }, traceId);
  return { status: 200, body: revision };
}

async function publishRevisionRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId) || !isUuid(params.revisionId)) throw badRequest("validation_error", "storeId and revisionId must be UUIDs");
  const revision = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const rev = await publishRevision(client, auth.orgId, params.storeId, params.revisionId).catch(revisionConflict);
    if (!rev) throw notFound("revision not found");
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "site_revision",
      entityId: rev.id,
      action: "revision_published",
      details: { store_id: params.storeId, revision_number: rev.revision_number },
      traceId,
    });
    return rev;
  }, traceId);
  return { status: 200, body: revision };
}

async function rollbackRevisionRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId) || !isUuid(params.revisionId)) throw badRequest("validation_error", "storeId and revisionId must be UUIDs");
  const revision = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const rev = await rollbackRevision(client, auth.orgId, params.storeId, params.revisionId, { createdBy: auth.memberId }).catch(revisionConflict);
    if (!rev) throw notFound("revision not found");
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "site_revision",
      entityId: rev.id,
      action: "revision_rollback",
      details: { store_id: params.storeId, revision_number: rev.revision_number },
      traceId,
    });
    return rev;
  }, traceId);
  return { status: 200, body: revision };
}

async function listFlags(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const { rows } = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const { rows } = await client.query(
      "SELECT id, key, enabled FROM store_flags WHERE store_id = $1 ORDER BY key ASC",
      [params.storeId],
    );
    return { rows };
  }, traceId);
  return { status: 200, body: { flags: rows } };
}

async function setFlag(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const key = params.flagKey;
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(key ?? "")) throw badRequest("validation_error", "flagKey: must be a lowercase slug");
  const input = validate(setFlagBodySchema, body);
  const flag = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const { rows: [f] } = await client.query(
      "INSERT INTO store_flags (org_id, store_id, key, enabled) VALUES ($1, $2, $3, $4) ON CONFLICT (store_id, key) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now() RETURNING id, key, enabled",
      [auth.orgId, params.storeId, key, input.enabled],
    );
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "store_flag",
      entityId: f.id,
      action: "flag_set",
      details: { store_id: params.storeId, key, enabled: input.enabled },
      traceId,
    });
    return f;
  }, traceId);
  return { status: 200, body: flag };
}

// ---- P3-02 pricing rules (owner only) ----

function pricingConflict(err) {
  if (err?.code === "rule_exists") throw conflict("rule_exists", err.message);
  if (err?.code === "rule_not_found") throw notFound(err.message);
  if (err?.code === "rule_currency_mismatch") throw badRequest("validation_error", err.message);
  throw err;
}

function assertCountryParam(country) {
  if (!/^[A-Z]{2}$/.test(country ?? "")) throw badRequest("validation_error", "country: must be a 2-letter code (e.g. IN)");
}

async function listShippingRulesRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const { rows } = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const rows = await listShippingRules(client, params.storeId);
    return { rows };
  }, traceId);
  return { status: 200, body: { shipping_rules: rows } };
}

async function createShippingRuleRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const input = validate(createShippingRuleBodySchema, body ?? {});
  const rule = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const rule = await createShippingRule(client, auth.orgId, params.storeId, {
      country: input.country,
      rateMinor: input.rate_minor,
      freeAboveMinor: input.free_above_minor ?? null,
      currency: input.currency,
    }).catch(pricingConflict);
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "shipping_rule",
      entityId: rule.id,
      action: "shipping_rule_created",
      details: { store_id: params.storeId, country: rule.country, rate_minor: rule.rate_minor, currency: rule.currency },
      traceId,
    });
    return rule;
  }, traceId);
  return { status: 201, body: rule };
}

async function deleteShippingRuleRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  assertCountryParam(params.country);
  const rule = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const rule = await deleteShippingRule(client, params.storeId, params.country).catch(pricingConflict);
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "shipping_rule",
      entityId: rule.id,
      action: "shipping_rule_deleted",
      details: { store_id: params.storeId, country: rule.country },
      traceId,
    });
    return rule;
  }, traceId);
  return { status: 200, body: rule };
}

async function listTaxRulesRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const { rows } = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const rows = await listTaxRules(client, params.storeId);
    return { rows };
  }, traceId);
  return { status: 200, body: { tax_rules: rows } };
}

async function createTaxRuleRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const input = validate(createTaxRuleBodySchema, body ?? {});
  const rule = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const rule = await createTaxRule(client, auth.orgId, params.storeId, {
      country: input.country,
      name: input.name,
      rateBps: input.rate_bps,
      inclusive: input.inclusive ?? false,
    }).catch(pricingConflict);
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "tax_rule",
      entityId: rule.id,
      action: "tax_rule_created",
      details: { store_id: params.storeId, country: rule.country, rate_bps: rule.rate_bps, inclusive: rule.inclusive },
      traceId,
    });
    return rule;
  }, traceId);
  return { status: 201, body: rule };
}

async function deleteTaxRuleRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  assertCountryParam(params.country);
  const rule = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const rule = await deleteTaxRule(client, params.storeId, params.country).catch(pricingConflict);
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "tax_rule",
      entityId: rule.id,
      action: "tax_rule_deleted",
      details: { store_id: params.storeId, country: rule.country },
      traceId,
    });
    return rule;
  }, traceId);
  return { status: 200, body: rule };
}


// ---- P3-03 PSP webhook inbox (public: the provider signs, it does
// not hold a Bearer <redacted> The raw body reaches the handler unparsed
// so the signature is verified on exactly the bytes the provider sent.
async function pspWebhookRoute(pool, params, rawBody, traceId, headers) {
  const receipt = await handlePspWebhook(pool, { provider: params.provider, rawBody, headers, traceId });
  return { status: 200, body: receipt };
}


async function publishPage(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId) || !isUuid(params.pageId)) throw badRequest("validation_error", "storeId and pageId must be UUIDs");
  const page = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const { rows: [p] } = await client.query(
      "SELECT id, slug, title, status FROM pages WHERE org_id = $1 AND store_id = $2 AND id = $3",
      [auth.orgId, params.storeId, params.pageId],
    );
    if (!p) throw notFound("page not found");
    if (p.status !== "draft") throw conflict("page_not_draft", "only a draft page can be published");
    const { rows: [out] } = await client.query(
      "UPDATE pages SET status = 'published', updated_at = now() WHERE id = $1 RETURNING id, slug, title, status",
      [p.id],
    );
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "page",
      entityId: p.id,
      action: "page_published",
      details: { store_id: params.storeId, slug: p.slug },
      traceId,
    });
    return out;
  }, traceId);
  return { status: 200, body: page };
}

async function unpublishPage(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId) || !isUuid(params.pageId)) throw badRequest("validation_error", "storeId and pageId must be UUIDs");
  const page = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const { rows: [p] } = await client.query(
      "SELECT id, slug, title, status FROM pages WHERE org_id = $1 AND store_id = $2 AND id = $3",
      [auth.orgId, params.storeId, params.pageId],
    );
    if (!p) throw notFound("page not found");
    if (p.status !== "published") throw conflict("page_not_published", "only a published page can be unpublished");
    const { rows: [out] } = await client.query(
      "UPDATE pages SET status = 'draft', updated_at = now() WHERE id = $1 RETURNING id, slug, title, status",
      [p.id],
    );
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "page",
      entityId: p.id,
      action: "page_unpublished",
      details: { store_id: params.storeId, slug: p.slug },
      traceId,
    });
    return out;
  }, traceId);
  return { status: 200, body: page };
}

// ---- Master Spec slice 1: collections + categories (owner only) ----

function collectionConflict(err) {
  if (err?.code === "23505") throw conflict("collection_exists", "a collection of this kind with this slug already exists in the store");
  if (err?.code === "collection_not_draft") throw conflict("collection_not_draft", err.message);
  if (err?.code === "collection_not_published") throw conflict("collection_not_published", err.message);
  if (err?.code === "product_not_found") throw notFound(err.message);
  throw err;
}

async function listCollectionsRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const kind = query?.kind;
  if (kind !== undefined && kind !== "collection" && kind !== "category") {
    throw badRequest("validation_error", "kind: must be 'collection' or 'category'");
  }
  const { rows } = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const rows = await listCollections(client, { orgId: auth.orgId, storeId: params.storeId, kind });
    return { rows };
  }, traceId);
  return { status: 200, body: { collections: rows } };
}

async function createCollectionRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const input = validate(createCollectionBodySchema, body ?? {});
  const collection = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const collection = await createCollection(client, {
      storeId: params.storeId,
      kind: input.kind,
      slug: input.slug,
      title: input.title,
      description: input.description ?? null,
      sortOrder: input.sort_order ?? 0,
    }).catch(collectionConflict);
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "collection",
      entityId: collection.id,
      action: "collection_created",
      details: { store_id: params.storeId, kind: collection.kind, slug: collection.slug },
      traceId,
    });
    return collection;
  }, traceId);
  return { status: 201, body: collection };
}

async function getCollectionRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId) || !isUuid(params.collectionId)) throw badRequest("validation_error", "storeId and collectionId must be UUIDs");
  const collection = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const collection = await getCollection(client, { orgId: auth.orgId, storeId: params.storeId, collectionId: params.collectionId });
    if (!collection) throw notFound("collection not found");
    const products = await listCollectionProducts(client, { orgId: auth.orgId, storeId: params.storeId, collectionId: params.collectionId });
    return { ...collection, products };
  }, traceId);
  return { status: 200, body: collection };
}

async function addCollectionProductRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId) || !isUuid(params.collectionId)) throw badRequest("validation_error", "storeId and collectionId must be UUIDs");
  const input = validate(addCollectionProductBodySchema, body ?? {});
  const result = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const result = await addCollectionProduct(client, {
      orgId: auth.orgId,
      storeId: params.storeId,
      collectionId: params.collectionId,
      productId: input.product_id,
      position: input.position ?? 0,
    }).catch(collectionConflict);
    if (!result) throw notFound("collection not found");
    return result;
  }, traceId);
  return { status: 200, body: result };
}

// ---- Master Spec slice 2: announcement bar (owner only) ----

function announcementConflict(err) {
  if (err?.code === "announcement_not_draft") throw conflict("announcement_not_draft", err.message);
  if (err?.code === "announcement_not_published") throw conflict("announcement_not_published", err.message);
  throw err;
}

async function listAnnouncementsRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const { rows } = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const rows = await listAnnouncements(client, { orgId: auth.orgId, storeId: params.storeId });
    return { rows };
  }, traceId);
  return { status: 200, body: { announcements: rows } };
}

async function createAnnouncementRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const input = validate(createAnnouncementBodySchema, body ?? {});
  const announcement = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const announcement = await createAnnouncement(client, {
      storeId: params.storeId,
      message: input.message,
      ctaLabel: input.cta_label ?? null,
      ctaHref: input.cta_href ?? null,
      startsAt: input.starts_at ?? null,
      endsAt: input.ends_at ?? null,
      sortOrder: input.sort_order ?? 0,
    });
    await writeAudit(client, {
      orgId: auth.orgId,
      actorType: "owner",
      actorId: auth.memberId,
      entityType: "announcement",
      entityId: announcement.id,
      action: "announcement_created",
      details: { store_id: params.storeId, message: announcement.message.slice(0, 80) },
    });
    return announcement;
  }, traceId);
  return { status: 201, body: announcement };
}

async function publishAnnouncementRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId) || !isUuid(params.announcementId)) throw badRequest("validation_error", "storeId and announcementId must be UUIDs");
  const announcement = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const announcement = await publishAnnouncement(client, { orgId: auth.orgId, storeId: params.storeId, announcementId: params.announcementId }).catch(announcementConflict);
    if (!announcement) throw notFound("announcement not found");
    await writeAudit(client, {
      orgId: auth.orgId,
      actorType: "owner",
      actorId: auth.memberId,
      entityType: "announcement",
      entityId: announcement.id,
      action: "announcement_published",
      details: { store_id: params.storeId },
    });
    return announcement;
  }, traceId);
  return { status: 200, body: announcement };
}

async function unpublishAnnouncementRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId) || !isUuid(params.announcementId)) throw badRequest("validation_error", "storeId and announcementId must be UUIDs");
  const announcement = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const announcement = await unpublishAnnouncement(client, { orgId: auth.orgId, storeId: params.storeId, announcementId: params.announcementId }).catch(announcementConflict);
    if (!announcement) throw notFound("announcement not found");
    await writeAudit(client, {
      orgId: auth.orgId,
      actorType: "owner",
      actorId: auth.memberId,
      entityType: "announcement",
      entityId: announcement.id,
      action: "announcement_unpublished",
      details: { store_id: params.storeId },
    });
    return announcement;
  }, traceId);
  return { status: 200, body: announcement };
}

// ---- Master Spec Phase 2: promotions (owner only) ----

function promotionConflict(err) {
  if (err?.code === "promotion_rule_invalid") throw badRequest("promotion_rule_invalid", err.message);
  if (err?.code === "promotion_target_not_found") throw badRequest("promotion_target_not_found", err.message);
  if (err?.code === "promotion_not_activatable") throw conflict("promotion_not_activatable", err.message);
  if (err?.code === "promotion_not_active") throw conflict("promotion_not_active", err.message);
  if (err?.code === "promotion_not_archivable") throw conflict("promotion_not_archivable", err.message);
  throw err;
}

function toPromotionInput(input, storeId) {
  return {
    storeId,
    code: input.code ?? null,
    name: input.name,
    kind: input.kind,
    startsAt: input.starts_at ?? null,
    endsAt: input.ends_at ?? null,
    priority: input.priority ?? 0,
    stackable: input.stackable ?? false,
    maxUses: input.max_uses ?? null,
    maxUsesPerCustomer: input.max_uses_per_customer ?? null,
    minSubtotalMinor: input.min_subtotal_minor ?? null,
    currency: input.currency,
    rules: (input.rules ?? []).map((r) => ({
      scope: r.scope,
      targetId: r.target_id ?? null,
      discountBps: r.discount_bps ?? null,
      discountMinor: r.discount_minor ?? null,
      buyQty: r.buy_qty ?? null,
      getQty: r.get_qty ?? null,
      getDiscountBps: r.get_discount_bps ?? null,
      bundlePriceMinor: r.bundle_price_minor ?? null,
    })),
  };
}

async function listPromotionsRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const { rows } = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const rows = await listPromotions(client, { orgId: auth.orgId, storeId: params.storeId });
    return { rows };
  }, traceId);
  return { status: 200, body: { promotions: rows } };
}

async function createPromotionRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId)) throw badRequest("validation_error", "storeId: must be a UUID");
  const input = validate(createPromotionBodySchema, body ?? {});
  const promotion = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const promotion = await createPromotion(client, toPromotionInput(input, params.storeId)).catch((err) => {
      if (err.code === "23505") throw conflict("promotion_code_exists", "a promotion with this code already exists for this store");
      throw promotionConflict(err);
    });
    await writeAudit(client, {
      orgId: auth.orgId,
      actorType: "owner",
      actorId: auth.memberId,
      entityType: "promotion",
      entityId: promotion.id,
      action: "promotion_created",
      details: { store_id: params.storeId, kind: promotion.kind, code: promotion.code },
    });
    return promotion;
  }, traceId);
  return { status: 201, body: promotion };
}

async function getPromotionRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId) || !isUuid(params.promotionId)) throw badRequest("validation_error", "storeId and promotionId must be UUIDs");
  const promotion = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const promotion = await getPromotion(client, { orgId: auth.orgId, storeId: params.storeId, promotionId: params.promotionId });
    if (!promotion) throw notFound("promotion not found");
    return promotion;
  }, traceId);
  return { status: 200, body: promotion };
}

async function movePromotionRoute(pool, auth, params, traceId, fn, action) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId) || !isUuid(params.promotionId)) throw badRequest("validation_error", "storeId and promotionId must be UUIDs");
  const promotion = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const promotion = await fn(client, { orgId: auth.orgId, storeId: params.storeId, promotionId: params.promotionId }).catch(promotionConflict);
    if (!promotion) throw notFound("promotion not found");
    await writeAudit(client, {
      orgId: auth.orgId,
      actorType: "owner",
      actorId: auth.memberId,
      entityType: "promotion",
      entityId: promotion.id,
      action,
      details: { store_id: params.storeId },
    });
    return promotion;
  }, traceId);
  return { status: 200, body: promotion };
}

async function activatePromotionRoute(pool, auth, params, query, body, traceId) {
  return movePromotionRoute(pool, auth, params, traceId, activatePromotion, "promotion_activated");
}

async function pausePromotionRoute(pool, auth, params, query, body, traceId) {
  return movePromotionRoute(pool, auth, params, traceId, pausePromotion, "promotion_paused");
}

async function archivePromotionRoute(pool, auth, params, query, body, traceId) {
  return movePromotionRoute(pool, auth, params, traceId, archivePromotion, "promotion_archived");
}

async function removeCollectionProductRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId) || !isUuid(params.collectionId) || !isUuid(params.productId)) {
    throw badRequest("validation_error", "storeId, collectionId and productId must be UUIDs");
  }
  const removed = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const removed = await removeCollectionProduct(client, {
      orgId: auth.orgId,
      storeId: params.storeId,
      collectionId: params.collectionId,
      productId: params.productId,
    });
    if (removed === null) throw notFound("collection not found");
    return removed;
  }, traceId);
  return { status: 200, body: { collection_id: params.collectionId, product_id: params.productId, removed } };
}

async function publishCollectionRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId) || !isUuid(params.collectionId)) throw badRequest("validation_error", "storeId and collectionId must be UUIDs");
  const collection = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const collection = await publishCollection(client, {
      orgId: auth.orgId,
      storeId: params.storeId,
      collectionId: params.collectionId,
    }).catch(collectionConflict);
    if (!collection) throw notFound("collection not found");
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "collection",
      entityId: collection.id,
      action: "collection_published",
      details: { store_id: params.storeId, kind: collection.kind, slug: collection.slug },
      traceId,
    });
    return collection;
  }, traceId);
  return { status: 200, body: collection };
}

async function unpublishCollectionRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.storeId) || !isUuid(params.collectionId)) throw badRequest("validation_error", "storeId and collectionId must be UUIDs");
  const collection = await withOrgTx(pool, auth.orgId, async (client) => {
    await requireStore(pool, client, params.storeId);
    const collection = await unpublishCollection(client, {
      orgId: auth.orgId,
      storeId: params.storeId,
      collectionId: params.collectionId,
    }).catch(collectionConflict);
    if (!collection) throw notFound("collection not found");
    await writeAudit(client, {
      orgId: auth.orgId,
      actorRef: auth.memberId,
      entityType: "collection",
      entityId: collection.id,
      action: "collection_unpublished",
      details: { store_id: params.storeId, kind: collection.kind, slug: collection.slug },
      traceId,
    });
    return collection;
  }, traceId);
  return { status: 200, body: collection };
}

// ---- Wave 0068: Voice AI ----
//
// Owner-only (requireKind owner), same gate as the other owner
// /v1 routes. The `voice.manage` RBAC permission governs the
// admin page and role grants (owners always pass); the API routes
// are owner-only by session kind.
//
// Engine contract (verified against voice.mjs + migration 0068):
// functions take a pg client + orgId first and never
// BEGIN/COMMIT; the router owns the transaction with RLS org set,
// exactly like every other handler above.
//   createVoiceSession(client, orgId, { language, ownerId })
//     -> session row (status 'created', language default 'hi').
//     Throws voice_language_unknown for anything but hi/en.
//   submitVoiceTranscript(client, orgId, { sessionId, transcript,
//     language }) -> { session, intent, replyText }. The intent
//     is the engine's deterministic rule-based parse (approve /
//     reject / status / suggest / unknown); approve/reject intents
//     act on the session's pending spoken suggestion through the
//     existing ai-manager approval flow, or answer that nothing
//     is pending. Throws voice_transcript_invalid,
//     voice_session_not_found, invalid_transition (a session that
//     already answered cannot take another transcript).
//   transcribeVoiceAudio(client, orgId, { sessionId, audioRef,
//     mimeType }) -> { turn, session }. Only the 'test' provider
//     exists: it transcribes nothing, so the turn records
//     transcript NULL with transcript_reason
//     'test_provider_no_transcription' and audio_status
//     'test_provider_no_audio'. Throws voice_stt_not_configured
//     when no STT provider is configured for the org,
//     voice_audio_type_unsupported, voice_audio_ref_invalid,
//     invalid_transition (only a 'listening' session may move to
//     'transcribed').
//   getVoiceSuggestions(client, orgId) -> spoken suggestions,
//     newest first, org-scoped.
//   approveVoiceSuggestion(client, orgId, { suggestionId }) ->
//     { executed, planId, suggestionId, status, results }. A
//     money step refused (approval_required) or an observe_only
//     policy (ai_observe_only) returns executed:false with the
//     named error — nothing executed, the suggestion stays
//     'spoken'. Throws voice_no_pending_suggestion when the
//     suggestion is no longer spoken.
//   rejectVoiceSuggestion(client, orgId, { suggestionId }) ->
//     { suggestionId, status: 'rejected' }.
// Audio bytes are NEVER persisted: the upload handler keeps only
// the generated audio_ref (a reference the caller holds) and
// drops the bytes after parsing.
const VOICE_AUDIO_EXTENSIONS = {
  "audio/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/ogg": "ogg",
  "audio/mp4": "mp4",
  "audio/x-wav": "wav",
};

function toVoiceSession(row) {
  return {
    id: row.id,
    org_id: row.org_id ?? row.orgId,
    owner_id: row.owner_id ?? row.ownerId ?? null,
    language: row.language,
    status: row.status,
    created_at: toIso(row.created_at ?? row.createdAt),
    updated_at: toIso(row.updated_at ?? row.updatedAt),
  };
}

function toVoiceTurn(row) {
  return {
    id: row.id,
    org_id: row.org_id ?? row.orgId,
    session_id: row.session_id ?? row.sessionId,
    direction: row.direction,
    transcript: row.transcript ?? null,
    transcript_reason: row.transcript_reason ?? row.transcriptReason ?? null,
    audio_ref: row.audio_ref ?? row.audioRef ?? null,
    audio_status: row.audio_status ?? row.audioStatus ?? null,
    intent: row.intent ?? null,
    created_at: toIso(row.created_at ?? row.createdAt),
  };
}

function toVoiceSuggestion(row) {
  return {
    id: row.id,
    org_id: row.org_id ?? row.orgId,
    session_id: row.session_id ?? row.sessionId,
    plan_id: row.plan_id ?? row.planId,
    speakable_text: row.speakable_text ?? row.speakableText,
    status: row.status,
    created_at: toIso(row.created_at ?? row.createdAt),
  };
}

/** The session row for this org, or 404 (a wrong-org id reads the same way — RLS hides the row, so existence is never leaked across orgs). */
async function requireVoiceSession(client, orgId, sessionId) {
  const { rows: [row] } = await client.query(
    `SELECT id, org_id, owner_id, language, status, created_at, updated_at
       FROM voice_sessions WHERE id = $1 AND org_id = $2`,
    [sessionId, orgId],
  );
  if (!row) throw new ApiError(404, "voice_session_not_found", "voice session not found");
  return row;
}

async function createVoiceSessionRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(createVoiceSessionBodySchema, body ?? {});
  const session = await withOrgTx(
    pool,
    auth.orgId,
    async (client) => createVoiceSession(client, auth.orgId, { language: input.language ?? "hi", ownerId: auth.memberId }),
    traceId,
  );
  return { status: 201, body: toVoiceSession(session) };
}

async function listVoiceSessionsRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const { limit, offset } = validate(voiceSessionsQuerySchema, query);
  const { rows } = await withOrgTx(
    pool,
    auth.orgId,
    async (client) =>
      client.query(
        `SELECT id, org_id, owner_id, language, status, created_at, updated_at
           FROM voice_sessions WHERE org_id = $1
          ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
        [auth.orgId, limit, offset],
      ),
    traceId,
  );
  return { status: 200, body: { sessions: rows.map(toVoiceSession), limit, offset } };
}

async function getVoiceSessionRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.sessionId)) throw badRequest("validation_error", "sessionId: must be a UUID");
  const result = await withOrgTx(
    pool,
    auth.orgId,
    async (client) => {
      const session = await requireVoiceSession(client, auth.orgId, params.sessionId);
      const { rows: turns } = await client.query(
        `SELECT id, org_id, session_id, direction, transcript, transcript_reason,
                audio_ref, audio_status, intent, created_at
           FROM voice_turns WHERE session_id = $1 AND org_id = $2
          ORDER BY created_at DESC`,
        [params.sessionId, auth.orgId],
      );
      return { session, turns };
    },
    traceId,
  );
  return { status: 200, body: { ...toVoiceSession(result.session), turns: result.turns.map(toVoiceTurn) } };
}

async function submitVoiceTranscriptRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.sessionId)) throw badRequest("validation_error", "sessionId: must be a UUID");
  const input = validate(submitVoiceTranscriptBodySchema, body ?? {});
  const result = await withOrgTx(
    pool,
    auth.orgId,
    async (client) =>
      submitVoiceTranscript(client, auth.orgId, {
        sessionId: params.sessionId,
        transcript: input.transcript,
        language: input.language ?? null,
      }),
    traceId,
  );
  return { status: 200, body: { session: toVoiceSession(result.session), intent: result.intent, replyText: result.replyText } };
}

async function uploadVoiceAudioRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.sessionId)) throw badRequest("validation_error", "sessionId: must be a UUID");
  const contentType = body?.contentType ?? "";
  if (!contentType.startsWith("multipart/form-data")) {
    throw badRequest("voice_audio_missing", "an audio file part is required (multipart/form-data)");
  }
  let parsed;
  try {
    parsed = parseMultipart(body.rawBuffer, contentType);
  } catch (err) {
    if (typeof err?.code === "string" && err.code.startsWith("multipart_")) {
      throw badRequest("voice_audio_missing", err.message);
    }
    throw err;
  }
  const file = parsed.files[0] ?? null;
  if (!file) throw badRequest("voice_audio_missing", "an audio file part is required");
  if (!VOICE_AUDIO_MIME_TYPES.includes(file.contentType)) {
    throw new ApiError(415, "voice_audio_type_unsupported", `unsupported audio type: ${file.contentType}`);
  }
  const ext = VOICE_AUDIO_EXTENSIONS[file.contentType];
  // A reference only: voice-upload/<sessionId>/<uuid>.<ext>. The
  // bytes in file.bytes are dropped here — no audio is persisted
  // anywhere, and the test provider stores nothing real either.
  const audioRef = `voice-upload/${params.sessionId}/${randomUUID()}.${ext}`;
  const result = await withOrgTx(
    pool,
    auth.orgId,
    async (client) => {
      const session = await requireVoiceSession(client, auth.orgId, params.sessionId);
      // transcribeVoiceAudio only walks listening -> transcribed,
      // so a fresh (created) session is moved to listening first —
      // the same step submitVoiceTranscript takes on its own.
      if (session.status === "created") {
        await walkMachine(client, "voice_sessions", "voice_sessions", session.id, "listening");
      }
      return transcribeVoiceAudio(client, auth.orgId, {
        sessionId: session.id,
        audioRef,
        mimeType: file.contentType,
      });
    },
    traceId,
  );
  return { status: 200, body: { turn: toVoiceTurn(result.turn), session: toVoiceSession(result.session) } };
}

/** The session's latest spoken suggestion, or a 409 when there is none to act on. */
async function requirePendingVoiceSuggestion(client, orgId, sessionId) {
  const spoken = await getVoiceSuggestions(client, orgId);
  const pending = spoken.find((s) => (s.sessionId ?? s.session_id) === sessionId) ?? null;
  if (!pending) throw new ApiError(409, "voice_no_pending_suggestion", "there is no spoken suggestion waiting for a voice decision in this session");
  return pending;
}

async function approveVoiceSuggestionRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.sessionId)) throw badRequest("validation_error", "sessionId: must be a UUID");
  // The refusal check happens AFTER the transaction commits: a
  // money-gate refusal still writes real rows inside it (the plan
  // fails at the money step and executePlan raises the
  // per-execution approval the owner must decide next), and
  // throwing inside withOrgTx would roll those back.
  const result = await withOrgTx(
    pool,
    auth.orgId,
    async (client) => {
      await requireVoiceSession(client, auth.orgId, params.sessionId);
      const pending = await requirePendingVoiceSuggestion(client, auth.orgId, params.sessionId);
      return approveVoiceSuggestion(client, auth.orgId, { suggestionId: pending.id });
    },
    traceId,
  );
  if (!result.executed) {
    throw new ApiError(409, result.error ?? "plan_failed", `voice approval did not execute: ${result.error ?? "plan_failed"}`);
  }
  return {
    status: 200,
    body: {
      executed: result.executed,
      planId: result.planId,
      suggestionId: result.suggestionId,
      status: result.status,
      results: result.results,
    },
  };
}

async function rejectVoiceSuggestionRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.sessionId)) throw badRequest("validation_error", "sessionId: must be a UUID");
  const result = await withOrgTx(
    pool,
    auth.orgId,
    async (client) => {
      await requireVoiceSession(client, auth.orgId, params.sessionId);
      const pending = await requirePendingVoiceSuggestion(client, auth.orgId, params.sessionId);
      return rejectVoiceSuggestion(client, auth.orgId, { suggestionId: pending.id });
    },
    traceId,
  );
  return { status: 200, body: { suggestionId: result.suggestionId, status: result.status } };
}

async function listVoiceSuggestionsRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const { limit, offset } = validate(voiceSessionsQuerySchema, query);
  const rows = await withOrgTx(pool, auth.orgId, async (client) => getVoiceSuggestions(client, auth.orgId), traceId);
  // The engine contract has no pagination args, so the page is cut
  // here; the engine returns newest first and the slice keeps it.
  const page = rows.slice(offset, offset + limit);
  return { status: 200, body: { suggestions: page.map(toVoiceSuggestion), limit, offset } };
}

// ---- route table (order matters: first match wins) ----

// ---- Wave 0069: Self-hosted LLM Brain ----
//
// The API relies on owner-session auth only (requireKind(["owner"])
// below) — there is no per-permission check in apps/api. The
// `ai.brain.manage` RBAC permission governs the admin page and role
// grants (owners always pass); the API routes are owner-only by
// session kind, which is the same gate for an owner caller.

function toLlmProviderApi(row) {
  return {
    provider: row.provider,
    enabled: row.enabled,
    base_url_ref: row.baseUrlRef ?? null,
    model_draft: row.modelDraft ?? null,
    model_suggest: row.modelSuggest ?? null,
    model_summarize: row.modelSummarize ?? null,
    // The engine stores no probe history: null means "not probed
    // yet". A probe result is returned by POST /v1/llm/probe (and
    // shown on the admin page that ran it), never persisted.
    last_probe: null,
  };
}

async function schedulerTriggerRoute(pool, auth, params, query, body, traceId, headers) {
  // Service-to-service only: no owner/customer session applies.
  // A missing or wrong token is 401 with the named code; a missing
  // BRAIN_SCHEDULER_TOKEN env var fails closed the same way (no
  // token can match). The route never goes through resolveAuth.
  if (!schedulerServiceTokenMatches(headers)) {
    throw new ApiError(401, "scheduler_trigger_unauthorized", "a valid BRAIN_SCHEDULER_TOKEN is required");
  }
  checkSchedulerTriggerLimit(headers);
  // Body validated by zod; a job outside the v1 allowlist is 400
  // with the named code (not a generic validation error).
  let input;
  try {
    input = validate(schedulerTriggerBodySchema, body ?? {});
  } catch {
    throw badRequest("scheduler_job_not_allowlisted", "job must be one of the allowlisted scheduler jobs for v1: brain_cycle");
  }
  const orgId = await resolveTriggerOrg(pool);
  // brain_cycle drafts only by design — this endpoint NEVER
  // triggers a money step, and the allowlist holds no money job.
  let result;
  try {
    result = await withOrgTx(pool, orgId, async (client) => runScheduler(client, orgId, { job: input.job }), traceId);
  } catch (err) {
    if (err?.code === "scheduler_job_already_running") {
      throw conflict("scheduler_job_already_running", err.message);
    }
    throw err;
  }
  return { status: 200, body: { job: result.job, status: result.status, outcome: result.outcome } };
}

async function listLlmProvidersRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const providers = await withOrgTx(pool, auth.orgId, async (client) => listProviders(client, auth.orgId), traceId);
  return { status: 200, body: { providers: providers.map(toLlmProviderApi) } };
}

async function setLlmProviderRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(setLlmProviderBodySchema, body ?? {});
  const row = await withOrgTx(
    pool,
    auth.orgId,
    async (client) =>
      setProvider(client, auth.orgId, {
        provider: input.provider,
        baseUrlRef: input.base_url_ref ?? null,
        modelDraft: input.model_draft ?? null,
        modelSuggest: input.model_suggest ?? null,
        modelSummarize: input.model_summarize ?? null,
        enabled: input.enabled ?? true,
      }),
    traceId,
  );
  return { status: 200, body: toLlmProviderApi(row) };
}

async function listLlmCallsRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const { limit, offset } = validate(paginationQuerySchema, query);
  // No prompt text is ever returned: llm_calls stores only the
  // prompt SHA-256, never prompt or completion text.
  const { rows } = await withOrgTx(
    pool,
    auth.orgId,
    async (client) =>
      client.query(
        `SELECT id, task, tier, model, prompt_sha256, tokens, latency_ms, llm_used,
           fallback_reason, created_at
         FROM llm_calls WHERE org_id = $1
         ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
        [auth.orgId, limit, offset],
      ),
    traceId,
  );
  return { status: 200, body: { calls: rows, limit, offset } };
}

async function probeLlmRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const probe = await withOrgTx(pool, auth.orgId, async (client) => probeEndpoint(client, auth.orgId), traceId);
  return {
    status: 200,
    body: {
      reachable: probe.reachable,
      status: probe.status,
      latency_ms: probe.latencyMs ?? null,
      detail: probe.detail ?? null,
      probed: probe.probed ?? null,
    },
  };
}

// ---- Wave 0071: Owner Single-Chat UI ----
//
// Owner-only (requireKind owner), same gate as the other owner
// /v1 routes. The engine lives in packages/commerce-core/src/
// owner-chat.mjs and is written in parallel by another builder,
// so it is loaded lazily: a static import would break the whole
// router (and every API test) while the file does not exist yet.
// Until it lands, the chat routes answer 503 owner_chat_unavailable
// instead of taking the API down with them. The engine functions
// take a pg client and never BEGIN/COMMIT — the router owns the
// transaction (withOrgTx, RLS org set), exactly like every other
// handler above.
let ownerChatEngine = null;

async function loadOwnerChatEngine() {
  if (ownerChatEngine) return ownerChatEngine;
  try {
    ownerChatEngine = await import("../../../packages/commerce-core/src/owner-chat.mjs");
  } catch {
    throw new ApiError(503, "owner_chat_unavailable", "the owner-chat engine is not available yet");
  }
  return ownerChatEngine;
}

function toIso(value) {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function toChatConversation(row) {
  return {
    id: row.id,
    org_id: row.org_id ?? row.orgId,
    title: row.title ?? null,
    status: row.status ?? "active",
    created_at: toIso(row.created_at ?? row.createdAt),
    updated_at: toIso(row.updated_at ?? row.updatedAt),
  };
}

function toChatMessage(row) {
  return {
    id: row.id,
    conversation_id: row.conversation_id ?? row.conversationId,
    role: row.role,
    text: row.text ?? row.content ?? row.body ?? "",
    intent: row.intent ?? null,
    action_plan_id: row.action_plan_id ?? row.actionPlanId ?? null,
    approval_id: row.approval_id ?? row.approvalId ?? null,
    execution_ref: row.execution_ref ?? row.executionRef ?? null,
    created_at: toIso(row.created_at ?? row.createdAt),
  };
}

/** The engine's intent may be a string or an object; the wire form is always a string. */
function intentName(intent) {
  if (typeof intent === "string") return intent;
  if (intent && typeof intent === "object") return intent.type ?? intent.name ?? intent.intent ?? "unknown";
  return "unknown";
}

async function postChatMessageRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(postChatMessageBodySchema, body ?? {});
  const engine = await loadOwnerChatEngine();
  const result = await withOrgTx(pool, auth.orgId, async (client) => {
    let conversationId = input.conversationId ?? null;
    if (!conversationId) {
      // No conversation given: create one, then post into it — in
      // the same transaction, so a failed post leaves no empty
      // conversation behind.
      const conversation = await engine.createConversation(client, auth.orgId, { title: null });
      conversationId = conversation.id;
    }
    return engine.postOwnerMessage(client, auth.orgId, conversationId, input.text);
  }, traceId);
  const aiMessage = result.aiMessage ?? result.ai_message ?? {};
  const approvalId = aiMessage.approvalId ?? aiMessage.approval_id ?? result.approvalId ?? result.approval_id ?? null;
  const replyText = aiMessage.text ?? aiMessage.content ?? aiMessage.replyText ?? "";
  // The engine returns an explicit `executed` boolean (true only
  // on the single "Done — plan …" success path). The text-prefix
  // check below is a defensive fallback only — if the engine
  // ever stops returning the flag, the reply wording still
  // identifies a successful approval execution (every other
  // approve path says the plan "did not execute" / "nothing was
  // executed").
  const executed = Boolean(
    result.executed ?? aiMessage.executed ?? (intentName(result.intent) === "approve" && approvalId && replyText.startsWith("Done — plan ")),
  );
  const response = {
    conversationId: result.conversation.id,
    intent: intentName(result.intent),
    replyText,
    messageId: aiMessage.id,
    executed,
  };
  if (approvalId) response.approvalId = approvalId;
  return { status: 201, body: response };
}

async function getChatConversationRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.conversationId)) throw badRequest("validation_error", "conversationId: must be a UUID");
  const engine = await loadOwnerChatEngine();
  const result = await withOrgTx(pool, auth.orgId, async (client) => engine.getConversation(client, auth.orgId, params.conversationId), traceId);
  const conversation = result.conversation ?? result;
  const messages = result.messages ?? [];
  return { status: 200, body: { ...toChatConversation(conversation), messages: messages.map(toChatMessage) } };
}

async function listChatConversationsRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const { limit, offset } = validate(paginationQuerySchema, query);
  const engine = await loadOwnerChatEngine();
  const result = await withOrgTx(pool, auth.orgId, async (client) => engine.listConversations(client, auth.orgId), traceId);
  const rows = Array.isArray(result) ? result : (result.conversations ?? []);
  // The engine contract has no pagination args, so the page is cut
  // here; the engine returns newest first and the slice keeps it.
  const page = rows.slice(offset, offset + limit);
  return { status: 200, body: { conversations: page.map(toChatConversation), limit, offset } };
}

// ---- Wave 0072: WhatsApp API ----
//
// Owner-only (requireKind owner). The engine lives in
// packages/commerce-core/src/whatsapp.mjs and is written in
// parallel by another builder, so — same pattern as Wave 0071 —
// it is loaded lazily: a static import would break the whole
// router (and every API test) while the file does not exist yet.
// Until it lands, the engine-backed routes answer 503
// whatsapp_unavailable instead of taking the API down with them.
//
// Engine contract (verified against whatsapp.mjs + migration
// 0072, which landed while this wave was being built — functions
// take a pg client + orgId first and never BEGIN/COMMIT; the
// router owns the transaction with RLS org set, exactly like
// every other handler above):
//   sendWhatsApp(client, orgId, { storeId, phone, template,
//     params, approvalId, idempotencyKey }) -> message row
//     (status 'queued' + named reason; never a claimed delivery).
//     `class` is NOT an engine input — it is derived from the
//     template registry (WHATSAPP_TEMPLATES), so the router checks
//     the body's class against the registry and refuses a
//     mismatch (whatsapp_template_class_mismatch) instead of
//     letting a utility template ride in as marketing or vice
//     versa. Throws Error with .code: whatsapp_optin_missing,
//     whatsapp_approval_required, whatsapp_approval_not_approved,
//     whatsapp_bad_phone, whatsapp_unknown_template,
//     whatsapp_template_param_missing, whatsapp_store_not_found.
//   recordOptIn(client, orgId, { storeId, customerId, phone,
//     source }) -> opt-in row (idempotent).
//   createFunnel(client, orgId, { storeId, keyword, dmTemplate,
//     link }) -> funnel row (keyword stored lowercase; re-creating
//     an existing keyword re-activates it).
//   setFunnelActive(client, orgId, funnelId, active) -> funnel
//     row (throws whatsapp_funnel_not_found).
//   matchFunnelComment(client, orgId, { storeId, commentRef,
//     commentText }) -> { matched, funnelId, eventId, dmStatus,
//     reason, messageId, notificationId }. It matches across ALL
//     active funnels of the store (first match wins); a non-match
//     records NO event row. A matched comment sends a DM only
//     when an opt-in resolves for the commenter ref, else
//     dmStatus 'needs_optin'. (recordTestFunnelEvent is the
//     engine's admin test helper — it OPTS THE PHONE IN first,
//     so the API test-event route deliberately does NOT use it:
//     a test event must never create consent. The opt-in endpoint
//     is the only place consent is recorded.)
// The message list and the funnel list are plain wa_* reads done
// here directly, like the LLM call audit: the engine's
// listWhatsAppMessages takes limit only (no offset), and there
// is no engine list for funnels — but the API contract is
// limit/offset pagination, so the SQL lives here. Column names
// below are verified against migration 0072.
// Opt-out is out of scope for this API in this wave (admin
// covers it).
let whatsappEngine = null;

async function loadWhatsappEngine() {
  if (whatsappEngine) return whatsappEngine;
  try {
    whatsappEngine = await import("../../../packages/commerce-core/src/whatsapp.mjs");
  } catch {
    throw new ApiError(503, "whatsapp_unavailable", "the WhatsApp engine is not available yet");
  }
  return whatsappEngine;
}

/** A wa_* table that does not exist yet (migration 0072 not applied) reads as 503, never 500. */
async function whatsappTx(pool, orgId, fn, traceId) {
  try {
    return await withOrgTx(pool, orgId, fn, traceId);
  } catch (err) {
    if (err?.code === "42P01") {
      throw new ApiError(503, "whatsapp_unavailable", "the WhatsApp tables are not available yet — migration 0072 has not landed");
    }
    throw err;
  }
}

function toWhatsappMessage(row) {
  return {
    id: row.id,
    org_id: row.org_id ?? row.orgId,
    store_id: row.store_id ?? row.storeId ?? null,
    phone: row.phone,
    template: row.template,
    class: row.class ?? row.message_class ?? row.messageClass,
    provider: row.provider,
    status: row.status,
    reason: row.reason ?? null,
    cost_minor: row.cost_minor ?? row.costMinor ?? null,
    idempotency_key: row.idempotency_key ?? row.idempotencyKey ?? null,
    created_at: toIso(row.created_at ?? row.createdAt),
    updated_at: toIso(row.updated_at ?? row.updatedAt),
  };
}

function toWhatsappOptIn(row) {
  return {
    id: row.id,
    org_id: row.org_id ?? row.orgId,
    store_id: row.store_id ?? row.storeId,
    customer_id: row.customer_id ?? row.customerId ?? null,
    phone: row.phone,
    status: row.status,
    source: row.source ?? null,
    created_at: toIso(row.created_at ?? row.createdAt),
    updated_at: toIso(row.updated_at ?? row.updatedAt),
  };
}

function toWhatsappFunnel(row) {
  return {
    id: row.id,
    org_id: row.org_id ?? row.orgId,
    store_id: row.store_id ?? row.storeId,
    keyword: row.keyword,
    dm_template: row.dm_template ?? row.dmTemplate,
    link: row.link ?? null,
    active: row.active,
    created_at: toIso(row.created_at ?? row.createdAt),
    updated_at: toIso(row.updated_at ?? row.updatedAt),
  };
}

function toWhatsappFunnelEvent(row) {
  return {
    id: row.id,
    org_id: row.org_id ?? row.orgId,
    funnel_id: row.funnel_id ?? row.funnelId,
    comment_ref: row.comment_ref ?? row.commentRef,
    comment_text_snippet: row.comment_text_snippet ?? row.commentTextSnippet ?? row.comment_text ?? row.commentText ?? null,
    matched: row.matched,
    dm_status: row.dm_status ?? row.dmStatus,
    reason: row.reason ?? null,
    created_at: toIso(row.created_at ?? row.createdAt),
  };
}

async function sendWhatsappRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(sendWhatsappBodySchema, body ?? {});
  const engine = await loadWhatsappEngine();
  // The engine derives `class` from its template registry and
  // ignores a body class — so a body that disagrees with the
  // registry is refused here, before the engine ever sees it.
  // An unknown template is left to the engine, which answers
  // whatsapp_unknown_template.
  const spec = engine.WHATSAPP_TEMPLATES?.[input.template];
  if (spec && spec.class !== input.class) {
    throw badRequest("whatsapp_template_class_mismatch", `template ${input.template} is ${spec.class}, not ${input.class}`);
  }
  const result = await whatsappTx(
    pool,
    auth.orgId,
    async (client) =>
      engine.sendWhatsApp(client, auth.orgId, {
        storeId: input.storeId,
        phone: input.phone,
        template: input.template,
        params: input.params,
        approvalId: input.approvalId ?? null,
        idempotencyKey: input.idempotencyKey,
      }),
    traceId,
  );
  const row = result.message ?? result;
  return { status: 200, body: toWhatsappMessage(row) };
}

async function listWhatsappMessagesRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const { limit, offset, storeId, status } = validate(whatsappMessagesQuerySchema, query);
  const { rows } = await whatsappTx(
    pool,
    auth.orgId,
    async (client) => {
      const where = ["org_id = $1"];
      const values = [auth.orgId];
      if (storeId) {
        values.push(storeId);
        where.push(`store_id = $${values.length}`);
      }
      if (status) {
        values.push(status);
        where.push(`status = $${values.length}`);
      }
      values.push(limit, offset);
      return client.query(
        `SELECT id, org_id, store_id, phone, template, class, provider, status, reason,
                cost_minor, idempotency_key, created_at, updated_at
         FROM wa_messages WHERE ${where.join(" AND ")}
         ORDER BY created_at DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
        values,
      );
    },
    traceId,
  );
  return { status: 200, body: { messages: rows.map(toWhatsappMessage), limit, offset } };
}

async function createWhatsappFunnelRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(createWhatsappFunnelBodySchema, body ?? {});
  const engine = await loadWhatsappEngine();
  const row = await whatsappTx(
    pool,
    auth.orgId,
    async (client) => {
      const funnel = await engine.createFunnel(client, auth.orgId, {
        storeId: input.storeId,
        keyword: input.keyword,
        dmTemplate: input.dmTemplate,
        link: input.link ?? null,
      });
      await writeAudit(client, {
        orgId: auth.orgId,
        actorRef: auth.memberId,
        entityType: "whatsapp_funnel",
        entityId: funnel.id,
        action: "whatsapp_funnel_created",
        details: { store_id: input.storeId, keyword: funnel.keyword },
        traceId,
      });
      return funnel;
    },
    traceId,
  );
  return { status: 201, body: toWhatsappFunnel(row) };
}

async function listWhatsappFunnelsRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const { limit, offset, storeId, active } = validate(whatsappFunnelsQuerySchema, query);
  const { rows } = await whatsappTx(
    pool,
    auth.orgId,
    async (client) => {
      const where = ["org_id = $1"];
      const values = [auth.orgId];
      if (storeId) {
        values.push(storeId);
        where.push(`store_id = $${values.length}`);
      }
      if (active !== undefined) {
        values.push(active === "true");
        where.push(`active = $${values.length}`);
      }
      values.push(limit, offset);
      return client.query(
        `SELECT id, org_id, store_id, keyword, dm_template, link, active, created_at, updated_at
         FROM wa_funnels WHERE ${where.join(" AND ")}
         ORDER BY created_at DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
        values,
      );
    },
    traceId,
  );
  return { status: 200, body: { funnels: rows.map(toWhatsappFunnel), limit, offset } };
}

async function toggleWhatsappFunnelRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.funnelId)) throw badRequest("validation_error", "funnelId: must be a UUID");
  const engine = await loadWhatsappEngine();
  const row = await whatsappTx(
    pool,
    auth.orgId,
    async (client) => {
      const { rows: [existing] } = await client.query("SELECT id, active FROM wa_funnels WHERE id = $1", [params.funnelId]);
      if (!existing) throw new ApiError(404, "whatsapp_funnel_not_found", "funnel not found");
      const funnel = await engine.setFunnelActive(client, auth.orgId, params.funnelId, !existing.active);
      await writeAudit(client, {
        orgId: auth.orgId,
        actorRef: auth.memberId,
        entityType: "whatsapp_funnel",
        entityId: funnel.id,
        action: "whatsapp_funnel_toggled",
        details: { active: funnel.active },
        traceId,
      });
      return funnel;
    },
    traceId,
  );
  return { status: 200, body: toWhatsappFunnel(row) };
}

async function recordWhatsappOptInRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(recordWhatsappOptInBodySchema, body ?? {});
  const engine = await loadWhatsappEngine();
  const result = await whatsappTx(
    pool,
    auth.orgId,
    async (client) =>
      engine.recordOptIn(client, auth.orgId, {
        storeId: input.storeId,
        customerId: input.customerId ?? null,
        phone: input.phone,
        source: input.source ?? null,
      }),
    traceId,
  );
  const row = result.optin ?? result.opt_in ?? result;
  return { status: 201, body: toWhatsappOptIn(row) };
}

async function testWhatsappFunnelEventRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.funnelId)) throw badRequest("validation_error", "funnelId: must be a UUID");
  const input = validate(testWhatsappFunnelEventBodySchema, body ?? {});
  const engine = await loadWhatsappEngine();
  const result = await whatsappTx(
    pool,
    auth.orgId,
    async (client) => {
      // The funnel names the store: matchFunnelComment takes a
      // storeId, and the engine matches across all active funnels
      // of that store (first match wins) — the response reports
      // the funnel that actually matched, which may differ from
      // the one named in the path.
      const { rows: [funnel] } = await client.query("SELECT id, store_id FROM wa_funnels WHERE id = $1", [params.funnelId]);
      if (!funnel) throw new ApiError(404, "whatsapp_funnel_not_found", "funnel not found");
      const match = await engine.matchFunnelComment(client, auth.orgId, {
        storeId: funnel.store_id,
        commentRef: input.commentRef,
        commentText: input.commentText,
      });
      // A non-match records no event row; a match carries its row.
      let event = null;
      if (match.eventId) {
        const { rows: [row] } = await client.query(
          `SELECT id, org_id, funnel_id, comment_ref, comment_text_snippet, matched, dm_status, reason, created_at
           FROM wa_funnel_events WHERE id = $1`,
          [match.eventId],
        );
        if (row) event = toWhatsappFunnelEvent(row);
      }
      return {
        matched: match.matched,
        funnel_id: match.funnelId ?? null,
        event_id: match.eventId ?? null,
        dm_status: match.dmStatus,
        reason: match.reason ?? null,
        message_id: match.messageId ?? null,
        event,
      };
    },
    traceId,
  );
  return { status: 201, body: result };
}

// ---- Wave 0073: No-API Supplier Fallback Kit ----
//
// Owner-only (requireKind owner), same gate as the other owner
// /v1 routes. The engine lives in packages/commerce-core/src/
// supplier-fallbacks.mjs and is written in parallel by another
// builder, so it is loaded lazily: a static import would break the
// whole router (and every API test) while the file does not exist
// yet. Until it lands, the fallback routes answer 503
// supplier_fallbacks_unavailable instead of taking the API down
// with them. The engine functions take a pg client and never
// BEGIN/COMMIT — the router owns the transaction (withOrgTx, RLS
// org set), exactly like every other handler above.
//
// Engine contract (from the wave brief; the engine is the
// authority — if a name differs when it lands, this section adapts):
//   FALLBACK_KINDS, FALLBACK_STATUSES
//   registerFallback(client, orgId, supplierId, kind, config)
//   setFallbackStatus(client, orgId, fallbackId, status, actorRef)
//   getFallbacksForSupplier(client, orgId, supplierId)
//   validateCsvImport / commitCsvImport / exportSupplierOrders
//   prepareBrowserTask / approveBrowserTask / markBrowserTaskExecuted /
//   confirmBrowserTask / failBrowserTask
//   recordInternalEndpoint / executeInternalEndpoint (always throws)
//   createApiRequest / sendApiRequest / resolveApiRequest
// Browser tasks are approval-gated by the engine: acting on a task
// that was never approved is refused with browser_task_needs_approval
// (403, code preserved). There is no API that executes a browser
// task or an internal endpoint — the internal-API execute path
// always throws internal_api_execution_refused and is never
// exposed here. Secrets are vault:// refs only: a webhook
// secret_ref or a granted-API-request vault_ref that is not
// vault:// is refused before the engine ever sees it.
let fallbacksEngine = null;

async function loadFallbacksEngine() {
  if (fallbacksEngine) return fallbacksEngine;
  try {
    fallbacksEngine = await import("../../../packages/commerce-core/src/supplier-fallbacks.mjs");
  } catch {
    throw new ApiError(503, "supplier_fallbacks_unavailable", "the supplier fallback engine is not available yet");
  }
  return fallbacksEngine;
}

/** A supplier_fallbacks table that does not exist yet (migration 0073 not applied) reads as 503, never 500. */
async function fallbacksTx(pool, orgId, fn, traceId) {
  try {
    return await withOrgTx(pool, orgId, fn, traceId);
  } catch (err) {
    if (err?.code === "42P01") {
      throw new ApiError(503, "supplier_fallbacks_unavailable", "the supplier fallback tables are not available yet — migration 0073 has not landed");
    }
    throw err;
  }
}

async function loadFallbackSupplier(client, orgId, supplierId) {
  if (!isUuid(supplierId)) throw new ApiError(404, "supplier_not_found", "supplier not found");
  const { rows: [supplier] } = await client.query("SELECT id FROM suppliers WHERE id = $1 AND org_id = $2", [supplierId, orgId]);
  if (!supplier) throw new ApiError(404, "supplier_not_found", "supplier not found");
  return supplier;
}

/** The contract names getFallbacksForSupplier but not its row shape: read every field defensively. */
function normalizeFallbackRows(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    const list = raw.fallbacks ?? raw.rows ?? raw.records ?? [];
    return Array.isArray(list) ? list : [];
  }
  return [];
}

function toSupplierFallback(row) {
  return {
    id: row.id,
    org_id: row.org_id ?? row.orgId,
    supplier_id: row.supplier_id ?? row.supplierId,
    kind: row.kind ?? row.fallback_kind ?? "unknown",
    status: row.status ?? "unknown",
    config: row.config ?? row.configuration ?? null,
    created_at: toIso(row.created_at ?? row.createdAt),
    updated_at: toIso(row.updated_at ?? row.updatedAt),
  };
}

function toFallbackBrowserTask(row) {
  return {
    id: row.id,
    org_id: row.org_id ?? row.orgId,
    supplier_id: row.supplier_id ?? row.supplierId,
    purchase_id: row.purchase_id ?? row.purchaseId ?? null,
    status: row.status ?? "unknown",
    approval_id: row.approval_id ?? row.approvalId ?? null,
    payload: row.payload ?? null,
    created_at: toIso(row.created_at ?? row.createdAt),
    updated_at: toIso(row.updated_at ?? row.updatedAt),
  };
}

function toFallbackApiRequest(row) {
  return {
    id: row.id,
    org_id: row.org_id ?? row.orgId,
    supplier_id: row.supplier_id ?? row.supplierId,
    status: row.status ?? "unknown",
    contact: row.contact ?? null,
    vault_ref: row.vault_ref ?? row.vaultRef ?? null,
    created_at: toIso(row.created_at ?? row.createdAt),
    updated_at: toIso(row.updated_at ?? row.updatedAt),
  };
}

async function loadFallbackRecord(client, orgId, supplierId, fallbackId, expectedKind) {
  const engine = await loadFallbacksEngine();
  const rows = normalizeFallbackRows(await engine.getFallbacksForSupplier(client, orgId, supplierId));
  const row = rows.find((r) => String(r.id) === String(fallbackId));
  if (!row) throw new ApiError(404, "supplier_fallback_not_found", "no such fallback record for this supplier");
  if (expectedKind && (row.kind ?? row.fallback_kind) !== expectedKind) {
    throw badRequest("fallback_kind_mismatch", `fallback ${fallbackId} is ${(row.kind ?? row.fallback_kind) ?? "unknown"}, not ${expectedKind}`);
  }
  return row;
}

async function listSupplierFallbacksRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const engine = await loadFallbacksEngine();
  const rows = await fallbacksTx(
    pool,
    auth.orgId,
    async (client) => {
      await loadFallbackSupplier(client, auth.orgId, params.supplierId);
      return normalizeFallbackRows(await engine.getFallbacksForSupplier(client, auth.orgId, params.supplierId));
    },
    traceId,
  );
  return { status: 200, body: { supplier_id: params.supplierId, fallbacks: rows.map(toSupplierFallback) } };
}

async function createSupplierFallbackRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(createSupplierFallbackBodySchema, body ?? {});
  if (input.kind === "webhook") {
    const secretRef = input.config?.secret_ref ?? input.config?.secretRef ?? null;
    if (secretRef !== null && secretRef !== undefined && !(typeof secretRef === "string" && secretRef.startsWith("vault://") && secretRef.length > "vault://".length)) {
      throw badRequest("webhook_secret_ref_invalid", "webhook secret must be a vault:// ref — plaintext secrets are never stored");
    }
  }
  const engine = await loadFallbacksEngine();
  const row = await fallbacksTx(
    pool,
    auth.orgId,
    async (client) => {
      await loadFallbackSupplier(client, auth.orgId, params.supplierId);
      // A feed / webhook record is both a registry row AND a
      // specialist row: the scheduler refreshes supplier_feeds and
      // the webhook receiver reads supplier_webhook_configs, so
      // configure both. The kind/config are pre-validated here so
      // an engine Zod refusal can never surface as a 500.
      if (input.kind === "feed") {
        const url = input.config?.url;
        const feedKind = input.config?.kind;
        if (typeof url !== "string" || !/^https?:\/\//.test(url)) {
          throw badRequest("feed_url_invalid", "feed config needs a url starting with http:// or https://");
        }
        if (!["rss", "atom", "json", "sitemap"].includes(feedKind)) {
          throw badRequest("feed_kind_invalid", "feed kind must be rss, atom, json or sitemap");
        }
        await engine.registerSupplierFeed(client, auth.orgId, params.supplierId, url, feedKind);
      }
      if (input.kind === "webhook") {
        const slug = input.config?.slug;
        const scheme = input.config?.signature_scheme ?? "hmac-sha256";
        if (typeof slug !== "string" || slug.trim().length === 0) {
          throw badRequest("webhook_slug_invalid", "webhook config needs a slug");
        }
        if (!["hmac-sha256", "none"].includes(scheme)) {
          throw badRequest("webhook_signature_invalid", "signature scheme must be hmac-sha256 or none");
        }
        await engine.registerWebhookConfig(client, auth.orgId, params.supplierId, {
          slug, secretRef: input.config?.secret_ref ?? input.config?.secretRef ?? null, signatureScheme: scheme,
        });
      }
      const created = await engine.registerFallback(client, auth.orgId, params.supplierId, input.kind, input.config ?? {});
      await writeAudit(client, {
        orgId: auth.orgId,
        actorRef: auth.memberId,
        entityType: "supplier_fallbacks",
        entityId: created?.id ?? params.supplierId,
        action: "supplier_fallback_configured",
        details: { supplier_id: params.supplierId, kind: input.kind },
        traceId,
      });
      return created;
    },
    traceId,
  );
  return { status: 201, body: toSupplierFallback(row) };
}

async function fallbackBrowserTaskRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(fallbackBrowserTaskActionBodySchema, body ?? {});
  const engine = await loadFallbacksEngine();
  // Approve is approval-gated through its own committed step
  // (see approveFallbackBrowserTask): it cannot run inside the
  // shared fallbacksTx — the refusal throw would roll back the
  // approval the engine just created.
  if (input.action === "approve") {
    return approveFallbackBrowserTask(pool, auth, params, input, engine, traceId);
  }
  const result = await fallbacksTx(
    pool,
    auth.orgId,
    async (client) => {
      await loadFallbackSupplier(client, auth.orgId, params.supplierId);
      await loadFallbackRecord(client, auth.orgId, params.supplierId, params.fallbackId, "browser_assisted");
      if (input.action === "prepare") {
        if (!input.purchase_id) throw badRequest("validation_error", "purchase_id: required to prepare a browser task");
        const task = await engine.prepareBrowserTask(client, auth.orgId, params.supplierId, input.purchase_id, input.payload ?? {});
        await engine.registerFallback(client, auth.orgId, params.supplierId, "browser_assisted", { purchase_id: input.purchase_id });
        await writeAudit(client, {
          orgId: auth.orgId, actorRef: auth.memberId, entityType: "supplier_browser_tasks",
          entityId: task?.id ?? params.fallbackId, action: "supplier_browser_task_prepared",
          details: { supplier_id: params.supplierId, purchase_id: input.purchase_id }, traceId,
        });
        return { task, status: 201 };
      }
      if (!input.task_id) throw badRequest("validation_error", `task_id: required for action ${input.action}`);
      let task;
      if (input.action === "executed") {
        task = await engine.markBrowserTaskExecuted(client, auth.orgId, input.task_id, "owner");
      } else if (input.action === "confirm") {
        task = await engine.confirmBrowserTask(client, auth.orgId, input.task_id, "owner", input.note ?? null);
      } else if (input.action === "fail") {
        task = await engine.failBrowserTask(client, auth.orgId, input.task_id, "owner", input.reason ?? "failed in browser");
      }
      await writeAudit(client, {
        orgId: auth.orgId, actorRef: auth.memberId, entityType: "supplier_browser_tasks",
        entityId: input.task_id, action: `supplier_browser_task_${input.action}`,
        details: { supplier_id: params.supplierId }, traceId,
      });
      return { task, status: 200 };
    },
    traceId,
  );
  return { status: result.status, body: toFallbackBrowserTask(result.task) };
}

// Approve a prepared browser task. The engine's first call
// creates the ai-manager approval and RETURNS
// {task, approvalId, needsApproval:true} instead of throwing —
// throwing would roll back the approval it just created under a
// transactional caller. A later call, with the approval linked
// and still pending, THROWS browser_task_needs_approval. Either
// way the approval row must survive, so the engine call runs in
// its own committed transaction and the refusal is surfaced as
// the 403 here — never thrown inside the transaction that made
// the approval.
async function approveFallbackBrowserTask(pool, auth, params, input, engine, traceId) {
  if (!input.task_id) throw badRequest("validation_error", "task_id: required for action approve");
  let out;
  try {
    out = await fallbacksTx(
      pool,
      auth.orgId,
      async (client) => {
        await loadFallbackSupplier(client, auth.orgId, params.supplierId);
        await loadFallbackRecord(client, auth.orgId, params.supplierId, params.fallbackId, "browser_assisted");
        return engine.approveBrowserTask(client, auth.orgId, input.task_id, "owner");
      },
      traceId,
    );
  } catch (err) {
    if (err?.code === "browser_task_needs_approval" && err.approvalId) {
      throw new ApiError(403, err.code, `${err.message} (approval_id ${err.approvalId})`);
    }
    throw err;
  }
  if (out?.needsApproval) {
    throw new ApiError(403, "browser_task_needs_approval", `the linked approval is not approved yet — approve it (approval_id ${out.approvalId}), then call approve again`);
  }
  const task = out?.task ?? out;
  await fallbacksTx(
    pool,
    auth.orgId,
    async (client) => {
      await writeAudit(client, {
        orgId: auth.orgId, actorRef: auth.memberId, entityType: "supplier_browser_tasks",
        entityId: input.task_id, action: "supplier_browser_task_approve",
        details: { supplier_id: params.supplierId }, traceId,
      });
    },
    traceId,
  );
  return { status: 200, body: toFallbackBrowserTask(task) };
}

async function fallbackApiRequestRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(fallbackApiRequestActionBodySchema, body ?? {});
  const engine = await loadFallbacksEngine();
  const result = await fallbacksTx(
    pool,
    auth.orgId,
    async (client) => {
      await loadFallbackSupplier(client, auth.orgId, params.supplierId);
      await loadFallbackRecord(client, auth.orgId, params.supplierId, params.fallbackId, "api_request");
      if (input.action === "create") {
        if (!input.contact) throw badRequest("validation_error", "contact: required to draft an API request");
        // The engine takes contact as ONE string — it goes into
        // the draft email verbatim, so it carries the real name + email.
        const contact = `${input.contact.name} <${input.contact.email}>${input.contact.role ? ` (${input.contact.role})` : ""}${input.contact.message ? ` — ${input.contact.message}` : ""}`;
        const { request, draftEmail } = await engine.createApiRequest(client, auth.orgId, params.supplierId, contact);
        await engine.registerFallback(client, auth.orgId, params.supplierId, "api_request", { contact });
        await writeAudit(client, {
          orgId: auth.orgId, actorRef: auth.memberId, entityType: "supplier_api_requests",
          entityId: request?.id ?? params.fallbackId, action: "supplier_api_request_drafted",
          details: { supplier_id: params.supplierId, contact_email: input.contact.email }, traceId,
        });
        return { status: 201, body: { ...toFallbackApiRequest(request), draft_email: draftEmail ?? "" } };
      }
      if (!input.request_id) throw badRequest("validation_error", `request_id: required for action ${input.action}`);
      if (input.action === "send") {
        const request = await engine.sendApiRequest(client, auth.orgId, input.request_id, "owner");
        await writeAudit(client, {
          orgId: auth.orgId, actorRef: auth.memberId, entityType: "supplier_api_requests",
          entityId: input.request_id, action: "supplier_api_request_sent",
          details: { supplier_id: params.supplierId }, traceId,
        });
        return { status: 200, body: toFallbackApiRequest(request) };
      }
      // resolve
      if (!input.outcome) throw badRequest("validation_error", "outcome: required to resolve an API request");
      if (input.outcome === "granted" && !(typeof input.vault_ref === "string" && input.vault_ref.startsWith("vault://") && input.vault_ref.length > "vault://".length)) {
        throw badRequest("api_request_granted_needs_vault_ref", "a granted API request needs a vault:// credential ref — plaintext credentials are never stored");
      }
      const request = await engine.resolveApiRequest(client, auth.orgId, input.request_id, input.outcome, input.vault_ref ?? null, input.notes ?? null);
      await writeAudit(client, {
        orgId: auth.orgId, actorRef: auth.memberId, entityType: "supplier_api_requests",
        entityId: input.request_id, action: `supplier_api_request_${input.outcome}`,
        details: { supplier_id: params.supplierId, vault_ref_set: Boolean(input.vault_ref) }, traceId,
      });
      return { status: 200, body: toFallbackApiRequest(request) };
    },
    traceId,
  );
  return result;
}

// ---- Wave 0075: Telegram Bot + Channel Monitoring ----
//
// Owner-only (requireKind owner), except POST /webhooks/telegram
// which is public and secret-verified. The engines live in
// packages/commerce-core/src/telegram.mjs (bot registry, chat
// binding, webhook verification, command pipeline) and
// telegram-monitor.mjs (channel ingest, mention parsing, import
// drafts) and are written in parallel by another builder, so —
// same pattern as Waves 0071/0072 — they are loaded lazily: a
// static import would break the whole router (and every API test)
// while a file does not exist yet. Until they land, the
// engine-backed routes answer 503 telegram_unavailable instead of
// taking the API down with them.
//
// Engine contract (verified against telegram.mjs +
// telegram-monitor.mjs + migration 0075_telegram.sql, which
// landed while this wave was being built — functions take a pg
// client + orgId first and never BEGIN/COMMIT; the router owns
// the transaction with RLS org set, exactly like every other
// handler above):
//   registerTelegramBot(client, orgId, { username, tokenRef,
//     webhookSecretRef }) -> bot row. One bot per org (upsert);
//     the row walks not_configured -> 'connected' on register.
//     Token / webhook-secret refs are vault:// only; the router
//     refuses plaintext first (telegram_token_ref_invalid /
//     telegram_webhook_secret_ref_invalid), the engine re-checks.
//   ensureMonitoredChannel(client, orgId, { channelId, title,
//     active }) -> channel row (telegram-monitor.mjs). The
//     router passes active = the owner's isAdmin confirm: a fresh
//     row is 'active' when confirmed, 'not_added' otherwise —
//     the router never sets the status itself.
//   createImportDraft(client, orgId, { mentionId, storeId }) ->
//     { product, variant, mention } (telegram-monitor.mjs). The
//     draft is a DRAFT catalog product (products.status='draft')
//     on the owner-chosen store, linked to the mention — never
//     auto-listed (draft != active), never auto-ordered. NO
//     approval row is created at import: the gate IS the draft
//     state, and going live needs the publish approval flow
//     (requestTelegramPublish) — so the route answers
//     approvalId/approvalStatus null. Throws
//     telegram_mention_not_found / telegram_store_not_found /
//     telegram_mention_no_name.
//   bindTelegramChat(client, orgId, { telegramChatId, boundBy })
//     -> chat row. Creates one owner_conversations row (title
//     "Telegram") at bind time; idempotent for the same chat.
//     One ACTIVE chat per org: a second chat is refused with
//     telegram_chat_already_bound (409).
//   getTelegramBot(client, orgId) -> bot row or null.
//   resolveTelegramWebhook(client, orgId, { secretHeader,
//     resolveSecret }) -> bot row. Timing-safe compare of the
//     X-Telegram-Bot-Api-Secret-Token header against the
//     vault-resolved secret; wrong/missing secret (or a bot with
//     no webhook secret) -> telegram_webhook_unauthorized, and
//     no bot at all -> telegram_not_configured. Both `resolveSecret`
//     and the outbound `fetchImpl` are injected by the caller:
//     the engine never reads the vault or the network itself.
//   handleTelegramUpdate(client, orgId, update, { fetchImpl,
//     resolveSecret }) -> { handled, updateId, alreadySeen,
//     refused, reason, ... }. Dedupes on update_id (already seen
//     -> alreadySeen:true), routes owner-chat messages to the
//     command pipeline (shared intents delegate to
//     postOwnerMessage — one brain), refuses unbound chats
//     WITHOUT executing anything (refused:true, and the refusal
//     is recorded in telegram_commands), and auto-binds on a
//     first /start. Channel posts are NOT handled here —
//     update.channel_post goes to the monitor pipeline instead
//     (ingestChannelPost below), which the webhook route calls.
//   ingestChannelPost(client, orgId, { channelId, channelTitle,
//     messageId, text }) -> { monitored, reason, channel,
//     mention, alreadySeen? } (telegram-monitor.mjs). An unknown
//     channel auto-creates a 'not_added' row and is never
//     monitored; a non-active channel is never monitored; an
//     active channel parses the post, matches conservatively and
//     stores ONE mention row (dedupe on org/channel/message).
// The bot list, channel list and mention list are plain
// telegram_* reads done here directly, like the WhatsApp lists:
// the engine's list helpers take no pagination / stock filter,
// and the API contract is limit/offset pagination with a
// stock_status filter. Column names below are verified against
// migration 0075.
//
// Webhook org + secrets (deployment wiring — there is no vault
// resolver or cross-org bot lookup anywhere in this tree, so the
// webhook serves the deployment's single owner org, exactly
// like the scheduler trigger's BRAIN_SCHEDULER_ORG_ID):
//   TELEGRAM_WEBHOOK_ORG_ID — the org whose bot the webhook
//     serves; unset -> every webhook is 401
//     telegram_webhook_unauthorized (fail-closed).
//   TELEGRAM_BOT_TOKEN / TELEGRAM_WEBHOOK_SECRET — the runtime-
//     injected resolutions of the bot's vault:// refs (Secret
//     Manager / KMS at deploy time, never from the DB, never
//     logged). The resolver maps each ref to its env var; an
//     unmapped ref or an unset var -> telegram_vault_unresolvable
//     (503), never a guessed secret.
// The outbound fetch is injectable for tests only:
// setTelegramFetchImplForTests(fn) — the API tests pass a stub
// that records the payload and answers OK, so no test ever
// touches api.telegram.org. Production never calls it (null ->
// the engine uses the global fetch).
let telegramEngine = null;
let telegramMonitorEngine = null;
let telegramFetchImpl = null;

export function setTelegramFetchImplForTests(fetchImpl) {
  telegramFetchImpl = fetchImpl;
}

async function loadTelegramEngine() {
  if (telegramEngine) return telegramEngine;
  try {
    telegramEngine = await import("../../../packages/commerce-core/src/telegram.mjs");
  } catch {
    throw new ApiError(503, "telegram_unavailable", "the Telegram engine is not available yet");
  }
  return telegramEngine;
}

async function loadTelegramMonitorEngine() {
  if (telegramMonitorEngine) return telegramMonitorEngine;
  try {
    telegramMonitorEngine = await import("../../../packages/commerce-core/src/telegram-monitor.mjs");
  } catch {
    throw new ApiError(503, "telegram_unavailable", "the Telegram monitor engine is not available yet");
  }
  return telegramMonitorEngine;
}

/** The deployment's single webhook org (same pattern as BRAIN_SCHEDULER_ORG_ID). Unset -> fail-closed 401. */
function resolveTelegramWebhookOrg() {
  const orgId = (process.env.TELEGRAM_WEBHOOK_ORG_ID ?? "").trim();
  if (!orgId) {
    throw new ApiError(401, "telegram_webhook_unauthorized", "no Telegram webhook org is configured for this deployment");
  }
  return orgId;
}

/** Map the bot's vault:// refs to their runtime-injected env secrets. Anything else is unresolvable — never guessed. */
function telegramSecretResolver(bot) {
  return async (ref) => {
    if (ref === bot.webhook_secret_ref) {
      const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
      if (typeof secret === "string" && secret.length > 0) return secret;
    }
    if (ref === bot.token_ref) {
      const secret = process.env.TELEGRAM_BOT_TOKEN;
      if (typeof secret === "string" && secret.length > 0) return secret;
    }
    const error = new Error("the vault resolver has no secret for this ref");
    error.code = "telegram_vault_unresolvable";
    throw error;
  };
}

/** A telegram_* table that does not exist yet (migration 0075 not applied) reads as 503, never 500. */
async function telegramTx(pool, orgId, fn, traceId) {
  try {
    return await withOrgTx(pool, orgId, fn, traceId);
  } catch (err) {
    if (err?.code === "42P01") {
      throw new ApiError(503, "telegram_unavailable", "the Telegram tables are not available yet — migration 0075 has not landed");
    }
    throw err;
  }
}

function assertTelegramVaultRef(value, code) {
  if (typeof value !== "string" || !value.startsWith("vault://") || value.length <= "vault://".length) {
    throw badRequest(code, "a Telegram credential must be a vault:// reference — plaintext credentials are refused");
  }
}

function toTelegramBot(row) {
  return {
    id: row.id,
    org_id: row.org_id ?? row.orgId,
    username: row.username,
    token_ref: row.token_ref ?? row.tokenRef,
    webhook_secret_ref: row.webhook_secret_ref ?? row.webhookSecretRef ?? null,
    status: row.status,
    // BIGINT arrives from pg as a string; the wire form is a number.
    last_update_id: row.last_update_id == null && row.lastUpdateId == null ? null : Number(row.last_update_id ?? row.lastUpdateId),
    created_at: toIso(row.created_at ?? row.createdAt),
    updated_at: toIso(row.updated_at ?? row.updatedAt),
  };
}

function toTelegramChannel(row) {
  return {
    id: row.id,
    org_id: row.org_id ?? row.orgId,
    channel_id: row.channel_id ?? row.channelId,
    title: row.title ?? null,
    status: row.status,
    created_at: toIso(row.created_at ?? row.createdAt),
    updated_at: toIso(row.updated_at ?? row.updatedAt),
  };
}

function toTelegramMention(row) {
  return {
    id: row.id,
    org_id: row.org_id ?? row.orgId,
    channel_id: row.channel_id ?? row.channelId,
    // BIGINT arrives from pg as a string; the wire form is a number.
    message_id: Number(row.message_id ?? row.messageId),
    raw_text: row.raw_text ?? row.rawText,
    parsed_name: row.parsed_name ?? row.parsedName ?? null,
    parsed_sku: row.parsed_sku ?? row.parsedSku ?? null,
    parsed_price_minor: row.parsed_price_minor ?? row.parsedPriceMinor ?? null,
    parsed_currency: row.parsed_currency ?? row.parsedCurrency ?? null,
    matched_product_id: row.matched_product_id ?? row.matchedProductId ?? null,
    matched_supplier_product_id: row.matched_supplier_product_id ?? row.matchedSupplierProductId ?? null,
    match_kind: row.match_kind ?? row.matchKind ?? "none",
    // NUMERIC arrives from pg as a string; the wire form is a number.
    match_confidence: row.match_confidence == null ? null : Number(row.match_confidence),
    stock_status: row.stock_status ?? row.stockStatus ?? "unknown",
    stock_checked_at: toIso(row.stock_checked_at ?? row.stockCheckedAt),
    stock_source: row.stock_source ?? row.stockSource ?? null,
    created_at: toIso(row.created_at ?? row.createdAt),
  };
}

function toTelegramChat(row) {
  return {
    id: row.id,
    org_id: row.org_id ?? row.orgId,
    telegram_chat_id: row.telegram_chat_id ?? row.telegramChatId,
    conversation_id: row.conversation_id ?? row.conversationId,
    bound_by: row.bound_by ?? row.boundBy ?? null,
    status: row.status,
    created_at: toIso(row.created_at ?? row.createdAt),
  };
}

async function registerTelegramBotRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(createTelegramBotBodySchema, body ?? {});
  assertTelegramVaultRef(input.tokenRef, "telegram_token_ref_invalid");
  if (input.webhookSecretRef != null) assertTelegramVaultRef(input.webhookSecretRef, "telegram_webhook_secret_ref_invalid");
  const engine = await loadTelegramEngine();
  const row = await telegramTx(
    pool,
    auth.orgId,
    async (client) => {
      const bot = await engine.registerTelegramBot(client, auth.orgId, {
        username: input.username,
        tokenRef: input.tokenRef,
        webhookSecretRef: input.webhookSecretRef ?? null,
      });
      await writeAudit(client, {
        orgId: auth.orgId,
        actorRef: auth.memberId,
        entityType: "telegram_bot",
        entityId: bot.id,
        action: "telegram_bot_registered",
        details: { username: bot.username },
        traceId,
      });
      return bot;
    },
    traceId,
  );
  return { status: 201, body: toTelegramBot(row) };
}

async function listTelegramBotsRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const { limit, offset } = validate(paginationQuerySchema, query);
  const { rows } = await telegramTx(
    pool,
    auth.orgId,
    async (client) => client.query(
      `SELECT id, org_id, username, token_ref, webhook_secret_ref, status,
              last_update_id, created_at, updated_at
       FROM telegram_bots WHERE org_id = $1
       ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [auth.orgId, limit, offset],
    ),
    traceId,
  );
  return { status: 200, body: { bots: rows.map(toTelegramBot), limit, offset } };
}

async function addTelegramChannelRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(createTelegramChannelBodySchema, body ?? {});
  const monitor = await loadTelegramMonitorEngine();
  const row = await telegramTx(
    pool,
    auth.orgId,
    async (client) => {
      const channel = await monitor.ensureMonitoredChannel(client, auth.orgId, {
        channelId: input.channelId,
        title: input.title ?? null,
        active: input.isAdmin ?? false,
      });
      await writeAudit(client, {
        orgId: auth.orgId,
        actorRef: auth.memberId,
        entityType: "telegram_monitored_channel",
        entityId: channel.id,
        action: "telegram_channel_added",
        details: { channel_id: channel.channel_id ?? channel.channelId, status: channel.status },
        traceId,
      });
      return channel;
    },
    traceId,
  );
  return { status: 201, body: toTelegramChannel(row) };
}

async function listTelegramChannelsRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const { limit, offset } = validate(paginationQuerySchema, query);
  const { rows } = await telegramTx(
    pool,
    auth.orgId,
    async (client) => client.query(
      `SELECT id, org_id, channel_id, title, status, created_at, updated_at
       FROM telegram_monitored_channels WHERE org_id = $1
       ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [auth.orgId, limit, offset],
    ),
    traceId,
  );
  return { status: 200, body: { channels: rows.map(toTelegramChannel), limit, offset } };
}

async function listTelegramMentionsRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const { limit, offset, channelId, stockStatus } = validate(telegramMentionsQuerySchema, query);
  const { rows } = await telegramTx(
    pool,
    auth.orgId,
    async (client) => {
      const where = ["org_id = $1"];
      const values = [auth.orgId];
      if (channelId) {
        values.push(channelId);
        where.push(`channel_id = $${values.length}`);
      }
      if (stockStatus) {
        values.push(stockStatus);
        where.push(`stock_status = $${values.length}`);
      }
      values.push(limit, offset);
      return client.query(
        `SELECT id, org_id, channel_id, message_id, raw_text, parsed_name, parsed_sku,
                parsed_price_minor, parsed_currency, matched_product_id,
                matched_supplier_product_id, match_kind, match_confidence,
                stock_status, stock_checked_at, stock_source, created_at
         FROM telegram_product_mentions WHERE ${where.join(" AND ")}
         ORDER BY created_at DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
        values,
      );
    },
    traceId,
  );
  return { status: 200, body: { mentions: rows.map(toTelegramMention), limit, offset } };
}

async function importTelegramMentionDraftRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  if (!isUuid(params.mentionId)) throw badRequest("validation_error", "mentionId: must be a UUID");
  const input = validate(importTelegramMentionDraftBodySchema, body ?? {});
  const monitor = await loadTelegramMonitorEngine();
  const result = await telegramTx(
    pool,
    auth.orgId,
    async (client) => {
      const out = await monitor.createImportDraft(client, auth.orgId, { mentionId: params.mentionId, storeId: input.storeId });
      const product = out.product ?? out;
      await writeAudit(client, {
        orgId: auth.orgId,
        actorRef: auth.memberId,
        entityType: "telegram_product_mention",
        entityId: params.mentionId,
        action: "telegram_mention_import_draft",
        details: { store_id: input.storeId, product_id: product.id ?? null },
        traceId,
      });
      return out;
    },
    traceId,
  );
  const product = result.product ?? result;
  // The engine opens a pending approval at import (approval-gated
  // per the wave brief): the draft exists but stays draft until
  // the owner reviews it, and publishing needs its own separate
  // approval through the publish flow.
  const wireProduct = {
    ...product,
    id: product.id,
    store_id: product.store_id ?? product.storeId,
    status: product.status,
    name: product.name ?? null,
  };
  return {
    status: 201,
    body: {
      product: wireProduct,
      approvalId: result.approval?.id ?? null,
      approvalStatus: result.approval?.status ?? null,
    },
  };
}

async function bindTelegramChatRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(bindTelegramChatBodySchema, body ?? {});
  const engine = await loadTelegramEngine();
  const chat = await telegramTx(
    pool,
    auth.orgId,
    async (client) => {
      // Idempotent: a chat bound already returns its row — no
      // second conversation is ever created for the same chat.
      // (The engine re-activates a revoked row; that counts as a
      // fresh binding here, not a duplicate.)
      const { rows: [existing] } = await client.query(
        `SELECT id, org_id, telegram_chat_id, conversation_id, bound_by, status, created_at
         FROM telegram_chats WHERE org_id = $1 AND telegram_chat_id = $2 AND status = 'active'`,
        [auth.orgId, input.telegramChatId],
      );
      const row = await engine.bindTelegramChat(client, auth.orgId, {
        telegramChatId: input.telegramChatId,
        boundBy: auth.memberId ?? null,
      });
      if (!existing) {
        await writeAudit(client, {
          orgId: auth.orgId,
          actorRef: auth.memberId,
          entityType: "telegram_chat",
          entityId: row.id,
          action: "telegram_chat_bound",
          details: { telegram_chat_id: input.telegramChatId, conversation_id: row.conversation_id },
          traceId,
        });
      }
      return { row, created: !existing };
    },
    traceId,
  );
  return { status: chat.created ? 201 : 200, body: toTelegramChat(chat.row) };
}

// ---- POST /webhooks/telegram (public: Telegram signs with the
// webhook secret, it holds no Bearer <redacted> The secret arrives in the
// X-Telegram-Bot-Api-Secret-Token header (no raw body / HMAC needed),
// and the parsed JSON update reaches the engines. The route
// resolves the deployment org (TELEGRAM_WEBHOOK_ORG_ID —
// fail-closed 401 when unset), verifies the header against the
// vault-resolved secret (resolveTelegramWebhook — wrong/missing
// secret or no bot at all is 401 telegram_webhook_unauthorized,
// nothing processed), then routes: update.channel_post goes to
// the monitor pipeline (ingestChannelPost), everything else to
// the command pipeline (handleTelegramUpdate). A verified update
// the engine refuses (e.g. an unbound chat) still answers 200 —
// Telegram retries non-200s, so only verification failures are
// 401s (and only a missing engine/tables or an unresolvable
// vault ref is a 503).
async function telegramWebhookRoute(pool, params, body, traceId, headers) {
  const orgId = resolveTelegramWebhookOrg();
  const engine = await loadTelegramEngine();
  const update = body ?? {};
  const presentedSecret = headers?.["x-telegram-bot-api-secret-token"] ?? null;
  const receipt = await telegramTx(
    pool,
    orgId,
    async (client) => {
      const bot = await engine.getTelegramBot(client, orgId);
      if (!bot) {
        throw new ApiError(401, "telegram_webhook_unauthorized", "no Telegram bot is configured for this org");
      }
      const resolveSecret = telegramSecretResolver(bot);
      await engine.resolveTelegramWebhook(client, orgId, { secretHeader: presentedSecret, resolveSecret });
      const channelPost = update.channel_post ?? null;
      if (channelPost && typeof channelPost === "object") {
        const monitor = await loadTelegramMonitorEngine();
        const out = await monitor.ingestChannelPost(client, orgId, {
          channelId: String(channelPost.chat?.id ?? ""),
          channelTitle: channelPost.chat?.title ?? null,
          messageId: channelPost.message_id,
          text: channelPost.text ?? channelPost.caption ?? "",
        });
        return {
          received: true,
          applied: Boolean(out.monitored && out.mention),
          duplicate: Boolean(out.alreadySeen),
          reason: out.reason ?? null,
          refused: false,
        };
      }
      const out = await engine.handleTelegramUpdate(client, orgId, update, {
        fetchImpl: telegramFetchImpl,
        resolveSecret,
      });
      return {
        received: true,
        applied: Boolean(out.handled && !out.refused),
        duplicate: Boolean(out.alreadySeen),
        reason: out.reason ?? null,
        refused: Boolean(out.refused),
      };
    },
    traceId,
  );
  return { status: 200, body: receipt };
}

// ---- Wave 0074: Shipment tracking + NDR ----
//
// Owner routes (requireKind owner) over the engines in
// packages/commerce-core/src/shipments.mjs (Builder A) and
// src/ndr.mjs, loaded lazily like the WhatsApp engine: a missing
// module answers 503 shipments_unavailable instead of taking the
// API down. A missing migration-0074 table reads the same way
// (shipmentsTx maps 42P01 to 503).
//
// Engine contract (verified against shipments.mjs + ndr.mjs):
//   recordTrackingId(client, orgId, { fulfillmentId,
//     trackingNumber, carrier }) -> { fulfillment, notified,
//     channel, template, reason? } (queues tracking_id_shared;
//     never claims a delivery).
//   recordTrackingEvent(client, orgId, { fulfillmentId,
//     eventType, location, occurredAt, carrierEventId, source,
//     payloadHash, ndrReason }) -> { deduped, event, fulfillment,
//     ndrCase, ...notified } (idempotent on (fulfillment_id,
//     carrier_event_id); opens an NDR case on exception +
//     ndrReason; source 'webhook' needs a configured carrier row).
//   listNdrCases(client, orgId, { status, storeId, limit }),
//   getNdrCase(client, orgId, caseId),
//   contactNdrCustomer(client, orgId, { caseId }) ->
//     { attempt, notified } (refuses ndr_max_attempts_reached),
//   resolveNdrCase(client, orgId, { caseId, action, note }) ->
//     { case, fulfillment, fulfillmentMoved } (the machine
//     decides what is legal: rescheduled / address_corrected /
//     refused need customer_contacted first, rma needs refused).
//   NDR_REASONS / NDR_STATUSES / NDR_RESOLVE_ACTIONS /
//     NDR_TERMINAL_STATUSES are the closed vocabularies.
//
// Carrier webhook intake is the SAME route as the owner event
// record (POST /v1/shipments/:fulfillmentId/events with source
// 'webhook'). The call is owner-authenticated (the merchant's
// relay presents the owner token — a carrier holds no session
// of its own) AND HMAC-signed: the fulfilment's carrier must be
// a registered shipment_carriers row of kind 'webhook' with
// status 'configured' and a config.signature_secret_ref
// (vault://), and X-Carrier-Signature must be the hex
// HMAC-SHA256 of the UNALTERED raw body under the resolved
// secret (a "sha256=" prefix is tolerated). Without a
// configured webhook carrier -> 400
// shipment_carrier_not_configured; without a secret ref, with
// an unresolvable secret, or with a missing/mismatched
// signature -> 401 shipment_webhook_signature_invalid. An
// unsigned webhook is NEVER accepted. The secret resolves from
// the runtime environment only — SHIPMENT_CARRIER_<CODE>_
// WEBHOOK_SECRET (code uppercased, non-alphanumerics to _),
// vault-injected in production, never from the DB, never
// logged (the PSP-test-secret precedent in webhooks.mjs).
//
// PUBLIC-TRACK NOTE (RLS): fulfillments / merchant_orders /
// tracking_events carry FORCED RLS keyed on app.org_id. An
// unauthenticated caller cannot resolve the org from a bare
// tracking number by an unscoped query — so the unscoped branch
// below calls the SECURITY DEFINER resolver
// resolve_fulfillment_by_tracking (migration 0074, mirroring the
// PSP webhook's resolve_payment_intent_by_ref pattern), which
// returns only (fulfillment_id, org_id); the full row is then
// re-read scoped by that org. A wrong pair is indistinguishable
// from an unknown tracking number (identical 404 either way).
// The storefront GET /track (server.mjs) is the other public
// surface: the store comes from the Host header, so its org is
// known there.
let shipmentsEngine = null;
let ndrEngine = null;

async function loadShipmentsEngine() {
  if (shipmentsEngine) return shipmentsEngine;
  try {
    shipmentsEngine = await import("../../../packages/commerce-core/src/shipments.mjs");
  } catch {
    throw new ApiError(503, "shipments_unavailable", "the shipment tracking engine is not available yet");
  }
  return shipmentsEngine;
}

async function loadNdrEngine() {
  if (ndrEngine) return ndrEngine;
  try {
    ndrEngine = await import("../../../packages/commerce-core/src/ndr.mjs");
  } catch {
    throw new ApiError(503, "shipments_unavailable", "the NDR engine is not available yet");
  }
  return ndrEngine;
}

/** A shipment_* table that does not exist yet (migration 0074 not applied) reads as 503, never 500. */
async function shipmentsTx(pool, orgId, fn, traceId) {
  try {
    return await withOrgTx(pool, orgId, fn, traceId);
  } catch (err) {
    if (err?.code === "42P01") {
      throw new ApiError(503, "shipments_unavailable", "the shipment tracking tables are not available yet — migration 0074 has not landed");
    }
    throw err;
  }
}

/** Plain-words labels for the Wave 0074 event vocabulary (unknown/legacy types fall back to the raw value). */
const TRACKING_EVENT_LABELS = {
  label_created: "Shipping label created",
  picked_up: "Picked up by the carrier",
  in_transit: "In transit",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  exception: "Delivery issue",
  returned_to_origin: "Returned to sender",
  lost: "Lost in transit",
};

const SHIPMENT_STATUS_LABELS = {
  pending: "waiting to be packed",
  packed: "packed",
  shipped: "shipped",
  delivered: "delivered",
  cancelled: "cancelled",
  failed: "delivery failed",
};

const NDR_REASON_LABELS = {
  customer_unavailable: "Customer unavailable",
  address_issue: "Address issue",
  refused: "Refused delivery",
  cod_payment_issue: "COD payment issue",
  damaged: "Damaged",
  other: "Other",
};

function toTrackingEvent(row) {
  const eventType = row.event_type ?? row.eventType;
  return {
    id: row.id,
    fulfillment_id: row.fulfillment_id ?? row.fulfillmentId,
    event_type: eventType,
    event_label: TRACKING_EVENT_LABELS[eventType] ?? eventType,
    location: row.location ?? null,
    occurred_at: toIso(row.occurred_at ?? row.occurredAt),
    carrier_event_id: row.carrier_event_id ?? row.carrierEventId ?? null,
    source: row.source ?? null,
    created_at: toIso(row.created_at ?? row.createdAt),
  };
}

function toShipment(row) {
  return {
    id: row.id,
    order_id: row.order_id ?? row.orderId,
    status: row.status,
    status_label: SHIPMENT_STATUS_LABELS[row.status] ?? row.status,
    tracking_number: row.tracking_number ?? row.trackingNumber ?? null,
    carrier: row.carrier ?? null,
    shipped_at: toIso(row.shipped_at ?? row.shippedAt),
    delivered_at: toIso(row.delivered_at ?? row.deliveredAt),
    created_at: toIso(row.created_at ?? row.createdAt),
    updated_at: toIso(row.updated_at ?? row.updatedAt),
  };
}

function toNdrCase(row) {
  return {
    id: row.id,
    fulfillment_id: row.fulfillment_id ?? row.fulfillmentId,
    order_id: row.order_id ?? row.orderId,
    reason: row.reason,
    reason_label: NDR_REASON_LABELS[row.reason] ?? row.reason,
    status: row.status,
    attempt_count: Number(row.attempt_count ?? row.attemptCount),
    max_attempts: Number(row.max_attempts ?? row.maxAttempts),
    sla_due_at: toIso(row.sla_due_at ?? row.slaDueAt),
    escalated_at: toIso(row.escalated_at ?? row.escalatedAt),
    created_at: toIso(row.created_at ?? row.createdAt),
  };
}

/** The response body for a recorded (or deduped) tracking event. `deduped` means the EVENT was a repeat, never the message. */
function shipmentEventBody(result) {
  return {
    deduped: result.reason === "tracking_event_duplicate",
    event: result.event ? toTrackingEvent(result.event) : null,
    fulfillment: toShipment(result.fulfillment),
    ndr_case: result.ndrCase ? toNdrCase(result.ndrCase) : null,
    notified: result.notified === true,
    channel: result.channel ?? null,
    template: result.template ?? null,
    reason: result.notified ? null : (result.reason ?? null),
  };
}

/** An org-scoped fulfilment row, or a 404 that never leaks across orgs. */
async function loadShipmentFulfillment(client, orgId, fulfillmentId) {
  const { rows: [row] } = await client.query(
    `SELECT f.* FROM fulfillments f
       JOIN merchant_orders o ON o.id = f.order_id
       JOIN stores s ON s.id = o.store_id
      WHERE f.id = $1 AND s.org_id = $2`,
    [fulfillmentId, orgId],
  );
  if (!row) throw new ApiError(404, "shipment_fulfillment_not_found", "no such fulfilment in this org");
  return row;
}

/** Resolve a carrier webhook secret ref to its runtime-injected env secret. Anything else is unresolvable — never guessed. */
function resolveShipmentWebhookSecret(carrierCode, secretRef) {
  const envName = `SHIPMENT_CARRIER_${String(carrierCode ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "_")}_WEBHOOK_SECRET`;
  const secret = process.env[envName];
  if (typeof secret === "string" && secret.length > 0) return secret;
  const error = new Error(`no webhook secret is configured for carrier ${carrierCode} (set ${envName})`);
  error.code = "shipment_webhook_signature_invalid";
  throw error;
}

/** Hex HMAC-SHA256 over the raw body; a "sha256=" prefix on the presented signature is tolerated. */
function verifyCarrierSignature(rawBody, signatureHeader, secret) {
  if (typeof signatureHeader !== "string" || signatureHeader.length === 0) return false;
  const presented = signatureHeader.trim().replace(/^sha256=/i, "");
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ""));
  const expected = createHmac("sha256", secret).update(body).digest("hex");
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** POST /v1/shipments/:fulfillmentId/tracking (owner) — record the tracking number + carrier. */
async function recordShipmentTrackingRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(recordTrackingBodySchema, body ?? {});
  const fulfillmentId = params.fulfillmentId;
  if (!isUuid(fulfillmentId)) throw new ApiError(404, "shipment_fulfillment_not_found", "no such fulfilment in this org");
  const engine = await loadShipmentsEngine();
  const result = await shipmentsTx(
    pool,
    auth.orgId,
    async (client) => engine.recordTrackingId(client, auth.orgId, { fulfillmentId, trackingNumber: input.trackingNumber, carrier: input.carrier }),
    traceId,
  );
  return {
    status: 200,
    body: {
      fulfillment: toShipment(result.fulfillment),
      notified: result.notified === true,
      channel: result.channel ?? null,
      template: result.template ?? null,
      reason: result.notified ? null : (result.reason ?? null),
    },
  };
}

/** POST /v1/shipments/:fulfillmentId/events (owner; source 'webhook' additionally HMAC-gated). */
async function recordShipmentEventRoute(pool, auth, params, query, body, traceId, headers, rawBody) {
  const input = validate(recordTrackingEventBodySchema, body ?? {});
  const fulfillmentId = params.fulfillmentId;
  if (!isUuid(fulfillmentId)) throw new ApiError(404, "shipment_fulfillment_not_found", "no such fulfilment in this org");
  requireKind(auth, ["owner"]);
  const engine = await loadShipmentsEngine();
  if (input.source === "webhook") {
    // Webhook intake is fail-closed on top of owner auth: the
    // fulfilment's carrier must be a registered webhook carrier
    // in 'configured' status with a vault:// signature secret
    // ref, and X-Carrier-Signature must verify over the raw
    // body. No scheme configured AND no secret ref -> refuse.
    const result = await shipmentsTx(pool, auth.orgId, async (client) => {
      const fulfillment = await loadShipmentFulfillment(client, auth.orgId, fulfillmentId);
      const carrierCode = fulfillment.carrier;
      const { rows: [carrier] } = await client.query(
        "SELECT * FROM shipment_carriers WHERE org_id = $1 AND code = $2",
        [auth.orgId, carrierCode],
      );
      if (!carrier || carrier.kind !== "webhook" || carrier.status !== "configured") {
        throw new ApiError(400, "shipment_carrier_not_configured", `webhook events need a configured webhook carrier row for ${carrierCode ?? "no carrier"}`);
      }
      const scheme = carrier.config?.signature_scheme ?? carrier.config?.signatureScheme ?? null;
      const secretRef = carrier.config?.signature_secret_ref ?? carrier.config?.signatureSecretRef ?? null;
      if ((scheme !== null && scheme !== "hmac-sha256") || typeof secretRef !== "string" || !secretRef.startsWith("vault://")) {
        // No usable signature scheme, or no secret ref: refuse —
        // an unsigned webhook is never accepted.
        throw new ApiError(401, "shipment_webhook_signature_invalid", "this carrier has no webhook signature secret configured — unsigned webhooks are refused");
      }
      const secret = resolveShipmentWebhookSecret(carrierCode, secretRef);
      const presented = headers?.["x-carrier-signature"] ?? null;
      if (!verifyCarrierSignature(rawBody, presented, secret)) {
        throw new ApiError(401, "shipment_webhook_signature_invalid", "the X-Carrier-Signature header did not match");
      }
      return engine.recordTrackingEvent(client, auth.orgId, {
        fulfillmentId,
        eventType: input.eventType,
        location: input.location ?? null,
        occurredAt: input.occurredAt ?? null,
        carrierEventId: input.carrierEventId ?? null,
        source: "webhook",
        payloadHash: input.payloadHash ?? null,
        ndrReason: input.ndrReason ?? null,
      });
    }, traceId);
    return { status: 200, body: shipmentEventBody(result) };
  }
  const result = await shipmentsTx(pool, auth.orgId, async (client) => engine.recordTrackingEvent(client, auth.orgId, {
    fulfillmentId,
    eventType: input.eventType,
    location: input.location ?? null,
    occurredAt: input.occurredAt ?? null,
    carrierEventId: input.carrierEventId ?? null,
    source: input.source,
    payloadHash: input.payloadHash ?? null,
    ndrReason: input.ndrReason ?? null,
  }), traceId);
  return { status: 200, body: shipmentEventBody(result) };
}

/** GET /v1/shipments/:id (owner) — fulfilment + tracking events + open NDR case. */
async function getShipmentRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const fulfillmentId = params.id;
  if (!isUuid(fulfillmentId)) throw new ApiError(404, "shipment_fulfillment_not_found", "no such fulfilment in this org");
  await loadShipmentsEngine();
  const data = await shipmentsTx(pool, auth.orgId, async (client) => {
    const fulfillment = await loadShipmentFulfillment(client, auth.orgId, fulfillmentId);
    const { rows: events } = await client.query(
      "SELECT * FROM tracking_events WHERE fulfillment_id = $1 ORDER BY occurred_at ASC, created_at ASC",
      [fulfillmentId],
    );
    const { rows: [openCase] } = await client.query(
      `SELECT * FROM shipment_ndr_cases
        WHERE org_id = $1 AND fulfillment_id = $2 AND status NOT IN ('rma', 'returned_to_origin')
        ORDER BY created_at DESC LIMIT 1`,
      [auth.orgId, fulfillmentId],
    );
    return { fulfillment, events, openCase: openCase ?? null };
  }, traceId);
  return {
    status: 200,
    body: {
      fulfillment: toShipment(data.fulfillment),
      events: data.events.map(toTrackingEvent),
      ndr_case: data.openCase ? toNdrCase(data.openCase) : null,
    },
  };
}

/** GET /v1/shipments (owner) — fulfilments, filterable by status + carrier. */
async function listShipmentsRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const { limit, offset, status, carrier } = validate(shipmentsQuerySchema, query);
  await loadShipmentsEngine();
  const { rows } = await shipmentsTx(pool, auth.orgId, async (client) => {
    const conditions = ["s.org_id = $1"];
    const values = [auth.orgId];
    if (status) { values.push(status); conditions.push(`f.status = $${values.length}`); }
    if (carrier) { values.push(carrier); conditions.push(`f.carrier = $${values.length}`); }
    values.push(limit, offset);
    return client.query(
      `SELECT f.* FROM fulfillments f
         JOIN merchant_orders o ON o.id = f.order_id
         JOIN stores s ON s.id = o.store_id
        WHERE ${conditions.join(" AND ")}
        ORDER BY f.created_at DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );
  }, traceId);
  return { status: 200, body: { shipments: rows.map(toShipment), limit, offset } };
}

/** POST /v1/shipments/:id/ndr (owner) — contact the customer, or resolve the open case with an explicit action. */
async function shipmentNdrActionRoute(pool, auth, params, query, body, traceId) {
  requireKind(auth, ["owner"]);
  const input = validate(shipmentNdrActionBodySchema, body ?? {});
  const fulfillmentId = params.id;
  if (!isUuid(fulfillmentId)) throw new ApiError(404, "shipment_fulfillment_not_found", "no such fulfilment in this org");
  const engine = await loadNdrEngine();
  const result = await shipmentsTx(pool, auth.orgId, async (client) => {
    await loadShipmentFulfillment(client, auth.orgId, fulfillmentId);
    const { rows: [openCase] } = await client.query(
      `SELECT * FROM shipment_ndr_cases
        WHERE org_id = $1 AND fulfillment_id = $2 AND status NOT IN ('rma', 'returned_to_origin')
        ORDER BY created_at DESC LIMIT 1`,
      [auth.orgId, fulfillmentId],
    );
    if (!openCase) throw new ApiError(404, "ndr_case_not_found", "no open NDR case for this shipment");
    if (input.action === "contact") {
      const contacted = await engine.contactNdrCustomer(client, auth.orgId, { caseId: openCase.id });
      const refreshed = await engine.getNdrCase(client, auth.orgId, openCase.id);
      return { action: "contact", ndrCase: refreshed, attempt: contacted.attempt, notified: contacted.notified, fulfillment: null, fulfillmentMoved: false };
    }
    const resolved = await engine.resolveNdrCase(client, auth.orgId, { caseId: openCase.id, action: input.action, note: input.note ?? null });
    return { action: input.action, ndrCase: resolved.case, attempt: null, notified: null, fulfillment: resolved.fulfillment ?? null, fulfillmentMoved: resolved.fulfillmentMoved === true };
  }, traceId);
  return {
    status: 200,
    body: {
      action: result.action,
      ndr_case: toNdrCase(result.ndrCase),
      attempt: result.attempt
        ? { attempt_no: result.attempt.attemptNo, channel: result.attempt.channel, status: result.attempt.status }
        : null,
      notified: result.notified ? result.notified.notified === true : null,
      fulfillment: result.fulfillment ? toShipment(result.fulfillment) : null,
      fulfillment_moved: result.fulfillmentMoved,
    },
  };
}

/**
 * Resolve the public-track lookup. When the caller presents a
 * session, the org comes from it (scoped lookup). Otherwise the
 * SECURITY DEFINER resolver maps the (tracking_number,
 * order_number) pair to (fulfillment_id, org_id) and the full
 * row is re-read scoped by that org. Either way a miss is the
 * same 404.
 */
async function resolvePublicShipment(pool, auth, trackingId, orderRef) {
  if (auth?.orgId) {
    return shipmentsTx(pool, auth.orgId, async (client) => {
      const { rows: [row] } = await client.query(
        `SELECT f.*, o.order_number, s.org_id FROM fulfillments f
           JOIN merchant_orders o ON o.id = f.order_id
           JOIN stores s ON s.id = o.store_id
          WHERE s.org_id = $1 AND f.tracking_number = $2 AND o.order_number = $3`,
        [auth.orgId, trackingId, orderRef],
      );
      return row ?? null;
    });
  }
  const { rows: [resolved] } = await pool.query(
    "SELECT * FROM resolve_fulfillment_by_tracking($1, $2)",
    [trackingId, orderRef],
  );
  if (!resolved) return null;
  return shipmentsTx(pool, resolved.org_id, async (client) => {
    const { rows: [row] } = await client.query(
      `SELECT f.*, o.order_number, s.org_id FROM fulfillments f
         JOIN merchant_orders o ON o.id = f.order_id
         JOIN stores s ON s.id = o.store_id
        WHERE f.id = $1`,
      [resolved.fulfillment_id],
    );
    return row ?? null;
  });
}

/** GET /v1/track (public) — timeline by tracking number + order number. No match OR a wrong order ref -> the same 404. */
async function publicTrackRoute(pool, auth, params, query, body, traceId) {
  const input = validate(publicTrackQuerySchema, query);
  const shipment = await resolvePublicShipment(pool, auth, input.tracking_id, input.order_ref);
  if (!shipment) throw new ApiError(404, "not_found", "not found");
  const orgId = shipment.org_id ?? auth?.orgId ?? null;
  const data = orgId
    ? await shipmentsTx(pool, orgId, async (client) => {
        const { rows: events } = await client.query(
          "SELECT * FROM tracking_events WHERE fulfillment_id = $1 ORDER BY occurred_at ASC, created_at ASC",
          [shipment.id],
        );
        const { rows: [openCase] } = await client.query(
          `SELECT * FROM shipment_ndr_cases
            WHERE org_id = $1 AND fulfillment_id = $2 AND status NOT IN ('rma', 'returned_to_origin')
            ORDER BY created_at DESC LIMIT 1`,
          [orgId, shipment.id],
        );
        return { events, openCase: openCase ?? null };
      }, traceId)
    : { events: [], openCase: null };
  // The org always comes back on the row now — from the session
  // when one is presented, else from the SECURITY DEFINER
  // resolver — so the branch above always reads the timeline.
  return {
    status: 200,
    body: {
      tracking_number: shipment.tracking_number,
      order_number: shipment.order_number,
      status: shipment.status,
      status_label: SHIPMENT_STATUS_LABELS[shipment.status] ?? shipment.status,
      carrier: shipment.carrier ?? null,
      events: data.events.map(toTrackingEvent),
      ndr_notice: data.openCase
        ? {
            reason: data.openCase.reason,
            reason_label: NDR_REASON_LABELS[data.openCase.reason] ?? data.openCase.reason,
            status: data.openCase.status,
            what_to_do: "The delivery could not be completed. We are trying to reach you — please check your messages, or contact support with your order number.",
          }
        : null,
    },
  };
}

export const ROUTES = [
  { method: "GET", path: "/v1/stores", pattern: /^\/v1\/stores$/, handler: (pool, auth, params, query, body, traceId) => listStores(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores", pattern: /^\/v1\/stores$/, handler: (pool, auth, params, query, body, traceId) => createStore(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/stores/:storeId", pattern: /^\/v1\/stores\/([^/]+)$/, handler: (pool, auth, params, query, body, traceId) => getStore(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/stores/:storeId/redirects", pattern: /^\/v1\/stores\/([^/]+)\/redirects$/, handler: (pool, auth, params, query, body, traceId) => listRedirects(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/redirects", pattern: /^\/v1\/stores\/([^/]+)\/redirects$/, handler: (pool, auth, params, query, body, traceId) => createRedirect(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/stores/:storeId/revisions", pattern: /^\/v1\/stores\/([^/]+)\/revisions$/, handler: (pool, auth, params, query, body, traceId) => listRevisions(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/revisions", pattern: /^\/v1\/stores\/([^/]+)\/revisions$/, handler: (pool, auth, params, query, body, traceId) => createRevisionRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/stores/:storeId/revisions/:revisionId", pattern: /^\/v1\/stores\/([^/]+)\/revisions\/([^/]+)$/, handler: (pool, auth, params, query, body, traceId) => getRevision(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/revisions/:revisionId/publish", pattern: /^\/v1\/stores\/([^/]+)\/revisions\/([^/]+)\/publish$/, handler: (pool, auth, params, query, body, traceId) => publishRevisionRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/revisions/:revisionId/rollback", pattern: /^\/v1\/stores\/([^/]+)\/revisions\/([^/]+)\/rollback$/, handler: (pool, auth, params, query, body, traceId) => rollbackRevisionRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/stores/:storeId/flags", pattern: /^\/v1\/stores\/([^/]+)\/flags$/, handler: (pool, auth, params, query, body, traceId) => listFlags(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/flags/:flagKey", pattern: /^\/v1\/stores\/([^/]+)\/flags\/([^/]+)$/, handler: (pool, auth, params, query, body, traceId) => setFlag(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/stores/:storeId/shipping-rules", pattern: /^\/v1\/stores\/([^/]+)\/shipping-rules$/, handler: (pool, auth, params, query, body, traceId) => listShippingRulesRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/shipping-rules", pattern: /^\/v1\/stores\/([^/]+)\/shipping-rules$/, handler: (pool, auth, params, query, body, traceId) => createShippingRuleRoute(pool, auth, params, query, body, traceId) },
  { method: "DELETE", path: "/v1/stores/:storeId/shipping-rules/:country", pattern: /^\/v1\/stores\/([^/]+)\/shipping-rules\/([^/]+)$/, handler: (pool, auth, params, query, body, traceId) => deleteShippingRuleRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/stores/:storeId/tax-rules", pattern: /^\/v1\/stores\/([^/]+)\/tax-rules$/, handler: (pool, auth, params, query, body, traceId) => listTaxRulesRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/tax-rules", pattern: /^\/v1\/stores\/([^/]+)\/tax-rules$/, handler: (pool, auth, params, query, body, traceId) => createTaxRuleRoute(pool, auth, params, query, body, traceId) },
  { method: "DELETE", path: "/v1/stores/:storeId/tax-rules/:country", pattern: /^\/v1\/stores\/([^/]+)\/tax-rules\/([^/]+)$/, handler: (pool, auth, params, query, body, traceId) => deleteTaxRuleRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/pages/:pageId/publish", pattern: /^\/v1\/stores\/([^/]+)\/pages\/([^/]+)\/publish$/, handler: (pool, auth, params, query, body, traceId) => publishPage(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/pages/:pageId/unpublish", pattern: /^\/v1\/stores\/([^/]+)\/pages\/([^/]+)\/unpublish$/, handler: (pool, auth, params, query, body, traceId) => unpublishPage(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/stores/:storeId/collections", pattern: /^\/v1\/stores\/([^/]+)\/collections$/, handler: (pool, auth, params, query, body, traceId) => listCollectionsRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/collections", pattern: /^\/v1\/stores\/([^/]+)\/collections$/, handler: (pool, auth, params, query, body, traceId) => createCollectionRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/stores/:storeId/collections/:collectionId", pattern: /^\/v1\/stores\/([^/]+)\/collections\/([^/]+)$/, handler: (pool, auth, params, query, body, traceId) => getCollectionRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/collections/:collectionId/products", pattern: /^\/v1\/stores\/([^/]+)\/collections\/([^/]+)\/products$/, handler: (pool, auth, params, query, body, traceId) => addCollectionProductRoute(pool, auth, params, query, body, traceId) },
  { method: "DELETE", path: "/v1/stores/:storeId/collections/:collectionId/products/:productId", pattern: /^\/v1\/stores\/([^/]+)\/collections\/([^/]+)\/products\/([^/]+)$/, handler: (pool, auth, params, query, body, traceId) => removeCollectionProductRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/collections/:collectionId/publish", pattern: /^\/v1\/stores\/([^/]+)\/collections\/([^/]+)\/publish$/, handler: (pool, auth, params, query, body, traceId) => publishCollectionRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/collections/:collectionId/unpublish", pattern: /^\/v1\/stores\/([^/]+)\/collections\/([^/]+)\/unpublish$/, handler: (pool, auth, params, query, body, traceId) => unpublishCollectionRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/stores/:storeId/announcements", pattern: /^\/v1\/stores\/([^/]+)\/announcements$/, handler: (pool, auth, params, query, body, traceId) => listAnnouncementsRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/announcements", pattern: /^\/v1\/stores\/([^/]+)\/announcements$/, handler: (pool, auth, params, query, body, traceId) => createAnnouncementRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/announcements/:announcementId/publish", pattern: /^\/v1\/stores\/([^/]+)\/announcements\/([^/]+)\/publish$/, handler: (pool, auth, params, query, body, traceId) => publishAnnouncementRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/announcements/:announcementId/unpublish", pattern: /^\/v1\/stores\/([^/]+)\/announcements\/([^/]+)\/unpublish$/, handler: (pool, auth, params, query, body, traceId) => unpublishAnnouncementRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/stores/:storeId/promotions", pattern: /^\/v1\/stores\/([^/]+)\/promotions$/, handler: (pool, auth, params, query, body, traceId) => listPromotionsRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/promotions", pattern: /^\/v1\/stores\/([^/]+)\/promotions$/, handler: (pool, auth, params, query, body, traceId) => createPromotionRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/stores/:storeId/promotions/:promotionId", pattern: /^\/v1\/stores\/([^/]+)\/promotions\/([^/]+)$/, handler: (pool, auth, params, query, body, traceId) => getPromotionRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/promotions/:promotionId/activate", pattern: /^\/v1\/stores\/([^/]+)\/promotions\/([^/]+)\/activate$/, handler: (pool, auth, params, query, body, traceId) => activatePromotionRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/promotions/:promotionId/pause", pattern: /^\/v1\/stores\/([^/]+)\/promotions\/([^/]+)\/pause$/, handler: (pool, auth, params, query, body, traceId) => pausePromotionRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/promotions/:promotionId/archive", pattern: /^\/v1\/stores\/([^/]+)\/promotions\/([^/]+)\/archive$/, handler: (pool, auth, params, query, body, traceId) => archivePromotionRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/stores/:storeId/domains", pattern: /^\/v1\/stores\/([^/]+)\/domains$/, handler: (pool, auth, params, query, body, traceId) => addDomain(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/health", pattern: /^\/health$/, handler: (pool) => health(pool) },
  { method: "GET", path: "/docs", pattern: /^\/docs$/, handler: () => docsRoute() },
  { method: "POST", path: "/webhooks/psp/:provider", pattern: /^\/webhooks\/psp\/([^/]+)$/, handler: (pool, auth, params, query, body, traceId, headers) => pspWebhookRoute(pool, params, body, traceId, headers) },
  { method: "POST", path: "/webhooks/telegram", pattern: /^\/webhooks\/telegram$/, handler: (pool, auth, params, query, body, traceId, headers) => telegramWebhookRoute(pool, params, body, traceId, headers) },
  { method: "GET", path: "/v1/stores/:storeId/products", pattern: /^\/v1\/stores\/([^/]+)\/products$/, handler: (pool, auth, params, query, body, traceId) => listProducts(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/carts", pattern: /^\/v1\/carts$/, handler: (pool, auth, params, query, body, traceId) => createCart(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/carts/:cartId", pattern: /^\/v1\/carts\/([^/]+)$/, handler: (pool, auth, params, query, body, traceId) => getCart(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/carts/:cartId/items", pattern: /^\/v1\/carts\/([^/]+)\/items$/, handler: (pool, auth, params, query, body, traceId) => addCartItem(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/carts/:cartId/checkout", pattern: /^\/v1\/carts\/([^/]+)\/checkout$/, handler: (pool, auth, params, query, body, traceId) => checkoutCart(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/orders/:orderId", pattern: /^\/v1\/orders\/([^/]+)$/, handler: (pool, auth, params, query, body, traceId) => getOrder(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/customers/me", pattern: /^\/v1\/customers\/me$/, handler: (pool, auth, params, query, body, traceId) => getCustomerMe(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/policies/evaluate", pattern: /^\/v1\/policies\/evaluate$/, handler: (pool, auth, params, query, body, traceId) => evaluatePolicy(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/budgets/:budgetId/reserve", pattern: /^\/v1\/budgets\/([^/]+)\/reserve$/, handler: (pool, auth, params, query, body, traceId) => reserveBudget(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/kill-switches", pattern: /^\/v1\/kill-switches$/, handler: (pool, auth, params, query, body, traceId) => engageKillSwitch(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/kill-switches/:switchId/release", pattern: /^\/v1\/kill-switches\/([^/]+)\/release$/, handler: (pool, auth, params, query, body, traceId) => releaseKillSwitch(pool, auth, params, query, body, traceId) },
  // Wave 0069: LLM brain. The trigger is service-to-service (Bearer
  // BRAIN_SCHEDULER_TOKEN) and must NOT go through resolveAuth — see
  // handleRequest. The LLM routes are owner-only (requireKind owner).
  { method: "POST", path: "/v1/scheduler/trigger", pattern: /^\/v1\/scheduler\/trigger$/, handler: (pool, auth, params, query, body, traceId, headers) => schedulerTriggerRoute(pool, auth, params, query, body, traceId, headers) },
  { method: "GET", path: "/v1/llm/providers", pattern: /^\/v1\/llm\/providers$/, handler: (pool, auth, params, query, body, traceId) => listLlmProvidersRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/llm/providers", pattern: /^\/v1\/llm\/providers$/, handler: (pool, auth, params, query, body, traceId) => setLlmProviderRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/llm/calls", pattern: /^\/v1\/llm\/calls$/, handler: (pool, auth, params, query, body, traceId) => listLlmCallsRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/llm/probe", pattern: /^\/v1\/llm\/probe$/, handler: (pool, auth, params, query, body, traceId) => probeLlmRoute(pool, auth, params, query, body, traceId) },
  // Wave 0071: Owner Single-Chat UI (owner only). POST creates a
  // conversation when conversationId is absent.
  { method: "POST", path: "/v1/chat/messages", pattern: /^\/v1\/chat\/messages$/, handler: (pool, auth, params, query, body, traceId) => postChatMessageRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/chat/conversations", pattern: /^\/v1\/chat\/conversations$/, handler: (pool, auth, params, query, body, traceId) => listChatConversationsRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/chat/conversations/:conversationId", pattern: /^\/v1\/chat\/conversations\/([^/]+)$/, handler: (pool, auth, params, query, body, traceId) => getChatConversationRoute(pool, auth, params, query, body, traceId) },
  // Wave 0072: WhatsApp API (owner only). Send/opt-in/test-event
  // delegate to the whatsapp.mjs engine; funnel rules and the
  // message list are plain wa_* rows read/written here.
  { method: "POST", path: "/v1/whatsapp/send", pattern: /^\/v1\/whatsapp\/send$/, handler: (pool, auth, params, query, body, traceId) => sendWhatsappRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/whatsapp/messages", pattern: /^\/v1\/whatsapp\/messages$/, handler: (pool, auth, params, query, body, traceId) => listWhatsappMessagesRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/whatsapp/funnels", pattern: /^\/v1\/whatsapp\/funnels$/, handler: (pool, auth, params, query, body, traceId) => createWhatsappFunnelRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/whatsapp/funnels", pattern: /^\/v1\/whatsapp\/funnels$/, handler: (pool, auth, params, query, body, traceId) => listWhatsappFunnelsRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/whatsapp/funnels/:funnelId/toggle", pattern: /^\/v1\/whatsapp\/funnels\/([^/]+)\/toggle$/, handler: (pool, auth, params, query, body, traceId) => toggleWhatsappFunnelRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/whatsapp/funnels/:funnelId/test-event", pattern: /^\/v1\/whatsapp\/funnels\/([^/]+)\/test-event$/, handler: (pool, auth, params, query, body, traceId) => testWhatsappFunnelEventRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/whatsapp/optin", pattern: /^\/v1\/whatsapp\/optin$/, handler: (pool, auth, params, query, body, traceId) => recordWhatsappOptInRoute(pool, auth, params, query, body, traceId) },
  // Wave 0074: shipment tracking + NDR. The events route takes
  // the raw body as an 8th handler argument (handleRequest reads
  // it raw for this path) so a carrier webhook signature can be
  // verified over the unaltered bytes, PSP-webhook style.
  { method: "POST", path: "/v1/shipments/:fulfillmentId/tracking", pattern: /^\/v1\/shipments\/([^/]+)\/tracking$/, handler: (pool, auth, params, query, body, traceId) => recordShipmentTrackingRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/shipments/:fulfillmentId/events", pattern: /^\/v1\/shipments\/([^/]+)\/events$/, handler: (pool, auth, params, query, body, traceId, headers, rawBody) => recordShipmentEventRoute(pool, auth, params, query, body, traceId, headers, rawBody) },
  { method: "GET", path: "/v1/shipments/:id", pattern: /^\/v1\/shipments\/([^/]+)$/, handler: (pool, auth, params, query, body, traceId) => getShipmentRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/shipments", pattern: /^\/v1\/shipments$/, handler: (pool, auth, params, query, body, traceId) => listShipmentsRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/shipments/:id/ndr", pattern: /^\/v1\/shipments\/([^/]+)\/ndr$/, handler: (pool, auth, params, query, body, traceId) => shipmentNdrActionRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/track", pattern: /^\/v1\/track$/, handler: (pool, auth, params, query, body, traceId) => publicTrackRoute(pool, auth, params, query, body, traceId) },
  // Wave 0075: Telegram Bot + Channel Monitoring (owner only,
  // except the webhook). Bot/channel writes delegate to the
  // telegram.mjs engine; the three lists are plain telegram_* reads
  // here; bind uses the owner-chat engine + one telegram_chats row.
  { method: "POST", path: "/v1/telegram/bots", pattern: /^\/v1\/telegram\/bots$/, handler: (pool, auth, params, query, body, traceId) => registerTelegramBotRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/telegram/bots", pattern: /^\/v1\/telegram\/bots$/, handler: (pool, auth, params, query, body, traceId) => listTelegramBotsRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/telegram/channels", pattern: /^\/v1\/telegram\/channels$/, handler: (pool, auth, params, query, body, traceId) => addTelegramChannelRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/telegram/channels", pattern: /^\/v1\/telegram\/channels$/, handler: (pool, auth, params, query, body, traceId) => listTelegramChannelsRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/telegram/mentions", pattern: /^\/v1\/telegram\/mentions$/, handler: (pool, auth, params, query, body, traceId) => listTelegramMentionsRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/telegram/mentions/:mentionId/import-draft", pattern: /^\/v1\/telegram\/mentions\/([^/]+)\/import-draft$/, handler: (pool, auth, params, query, body, traceId) => importTelegramMentionDraftRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/telegram/chats/bind", pattern: /^\/v1\/telegram\/chats\/bind$/, handler: (pool, auth, params, query, body, traceId) => bindTelegramChatRoute(pool, auth, params, query, body, traceId) },
  // Wave 0073: No-API supplier fallback kit (owner only). List /
  // configure fallback records; browser tasks and API requests are
  // action-in-body POSTs, approval-gated where the engine requires
  // it. There is no execute endpoint for browser tasks or internal
  // API endpoints — those paths are human-gated by design.
  { method: "GET", path: "/v1/suppliers/:supplierId/fallbacks", pattern: /^\/v1\/suppliers\/([^/]+)\/fallbacks$/, handler: (pool, auth, params, query, body, traceId) => listSupplierFallbacksRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/suppliers/:supplierId/fallbacks", pattern: /^\/v1\/suppliers\/([^/]+)\/fallbacks$/, handler: (pool, auth, params, query, body, traceId) => createSupplierFallbackRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/suppliers/:supplierId/fallbacks/:fallbackId/browser-tasks", pattern: /^\/v1\/suppliers\/([^/]+)\/fallbacks\/([^/]+)\/browser-tasks$/, handler: (pool, auth, params, query, body, traceId) => fallbackBrowserTaskRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/suppliers/:supplierId/fallbacks/:fallbackId/api-requests", pattern: /^\/v1\/suppliers\/([^/]+)\/fallbacks\/([^/]+)\/api-requests$/, handler: (pool, auth, params, query, body, traceId) => fallbackApiRequestRoute(pool, auth, params, query, body, traceId) },
  // Wave 0068: Voice AI (owner only). Create/transcript/approve/
  // reject delegate to the voice.mjs engine; the audio upload
  // parses multipart here (the test provider stores no audio and
  // transcribes nothing — the turn records transcript NULL with
  // the named reason, never a fake transcript). The session list
  // and the suggestions list are plain voice_* reads done here,
  // like the LLM call audit.
  { method: "POST", path: "/v1/voice/sessions", pattern: /^\/v1\/voice\/sessions$/, handler: (pool, auth, params, query, body, traceId) => createVoiceSessionRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/voice/sessions", pattern: /^\/v1\/voice\/sessions$/, handler: (pool, auth, params, query, body, traceId) => listVoiceSessionsRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/voice/sessions/:sessionId", pattern: /^\/v1\/voice\/sessions\/([^/]+)$/, handler: (pool, auth, params, query, body, traceId) => getVoiceSessionRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/voice/sessions/:sessionId/audio", pattern: /^\/v1\/voice\/sessions\/([^/]+)\/audio$/, handler: (pool, auth, params, query, body, traceId) => uploadVoiceAudioRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/voice/sessions/:sessionId/transcript", pattern: /^\/v1\/voice\/sessions\/([^/]+)\/transcript$/, handler: (pool, auth, params, query, body, traceId) => submitVoiceTranscriptRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/voice/sessions/:sessionId/approve", pattern: /^\/v1\/voice\/sessions\/([^/]+)\/approve$/, handler: (pool, auth, params, query, body, traceId) => approveVoiceSuggestionRoute(pool, auth, params, query, body, traceId) },
  { method: "POST", path: "/v1/voice/sessions/:sessionId/reject", pattern: /^\/v1\/voice\/sessions\/([^/]+)\/reject$/, handler: (pool, auth, params, query, body, traceId) => rejectVoiceSuggestionRoute(pool, auth, params, query, body, traceId) },
  { method: "GET", path: "/v1/voice/suggestions", pattern: /^\/v1\/voice\/suggestions$/, handler: (pool, auth, params, query, body, traceId) => listVoiceSuggestionsRoute(pool, auth, params, query, body, traceId) },
];

const PARAM_NAMES = {
  "/v1/stores/:storeId/products": ["storeId"],
  "/v1/carts/:cartId": ["cartId"],
  "/v1/carts/:cartId/items": ["cartId"],
  "/v1/carts/:cartId/checkout": ["cartId"],
  "/v1/orders/:orderId": ["orderId"],
  "/v1/budgets/:budgetId/reserve": ["budgetId"],
  "/v1/kill-switches/:switchId/release": ["switchId"],
  "/v1/stores/:storeId": ["storeId"],
  "/v1/stores/:storeId/domains": ["storeId"],
  "/v1/stores/:storeId/redirects": ["storeId"],
  "/v1/stores/:storeId/revisions": ["storeId"],
  "/v1/stores/:storeId/revisions/:revisionId": ["storeId", "revisionId"],
  "/v1/stores/:storeId/announcements/:announcementId/publish": ["storeId", "announcementId"],
  "/v1/stores/:storeId/announcements/:announcementId/unpublish": ["storeId", "announcementId"],
  "/v1/stores/:storeId/promotions": ["storeId"],
  "/v1/stores/:storeId/promotions/:promotionId": ["storeId", "promotionId"],
  "/v1/stores/:storeId/promotions/:promotionId/activate": ["storeId", "promotionId"],
  "/v1/stores/:storeId/promotions/:promotionId/pause": ["storeId", "promotionId"],
  "/v1/stores/:storeId/promotions/:promotionId/archive": ["storeId", "promotionId"],
  "/v1/stores/:storeId/revisions/:revisionId/publish": ["storeId", "revisionId"],
  "/v1/stores/:storeId/revisions/:revisionId/rollback": ["storeId", "revisionId"],
  "/v1/stores/:storeId/flags": ["storeId"],
  "/v1/stores/:storeId/flags/:flagKey": ["storeId", "flagKey"],
  "/v1/stores/:storeId/shipping-rules": ["storeId"],
  "/v1/stores/:storeId/shipping-rules/:country": ["storeId", "country"],
  "/v1/stores/:storeId/tax-rules": ["storeId"],
  "/v1/stores/:storeId/tax-rules/:country": ["storeId", "country"],
  "/v1/stores/:storeId/collections": ["storeId"],
  "/v1/stores/:storeId/collections/:collectionId": ["storeId", "collectionId"],
  "/v1/stores/:storeId/collections/:collectionId/products": ["storeId", "collectionId"],
  "/v1/stores/:storeId/collections/:collectionId/products/:productId": ["storeId", "collectionId", "productId"],
  "/v1/stores/:storeId/collections/:collectionId/publish": ["storeId", "collectionId"],
  "/v1/stores/:storeId/collections/:collectionId/unpublish": ["storeId", "collectionId"],
  "/v1/stores/:storeId/announcements": ["storeId"],
  "/v1/stores/:storeId/announcements/:announcementId/publish": ["storeId", "announcementId"],
  "/v1/stores/:storeId/announcements/:announcementId/unpublish": ["storeId", "announcementId"],
  "/v1/stores/:storeId/promotions": ["storeId"],
  "/v1/stores/:storeId/promotions/:promotionId": ["storeId", "promotionId"],
  "/v1/stores/:storeId/promotions/:promotionId/activate": ["storeId", "promotionId"],
  "/v1/stores/:storeId/promotions/:promotionId/pause": ["storeId", "promotionId"],
  "/v1/stores/:storeId/promotions/:promotionId/archive": ["storeId", "promotionId"],
  "/v1/stores/:storeId/pages/:pageId/publish": ["storeId", "pageId"],
  "/v1/stores/:storeId/pages/:pageId/unpublish": ["storeId", "pageId"],
  "/v1/chat/conversations/:conversationId": ["conversationId"],
  "/v1/voice/sessions/:sessionId": ["sessionId"],
  "/v1/voice/sessions/:sessionId/audio": ["sessionId"],
  "/v1/voice/sessions/:sessionId/transcript": ["sessionId"],
  "/v1/voice/sessions/:sessionId/approve": ["sessionId"],
  "/v1/voice/sessions/:sessionId/reject": ["sessionId"],
  "/v1/whatsapp/funnels/:funnelId/toggle": ["funnelId"],
  "/v1/whatsapp/funnels/:funnelId/test-event": ["funnelId"],
  "/v1/shipments/:fulfillmentId/tracking": ["fulfillmentId"],
  "/v1/shipments/:fulfillmentId/events": ["fulfillmentId"],
  "/v1/shipments/:id": ["id"],
  "/v1/shipments/:id/ndr": ["id"],
  "/v1/telegram/mentions/:mentionId/import-draft": ["mentionId"],
  "/v1/suppliers/:supplierId/fallbacks": ["supplierId"],
  "/v1/suppliers/:supplierId/fallbacks/:fallbackId/browser-tasks": ["supplierId", "fallbackId"],
  "/v1/suppliers/:supplierId/fallbacks/:fallbackId/api-requests": ["supplierId", "fallbackId"],
  "/webhooks/psp/:provider": ["provider"],
};

/** Dispatch one request. Exported for the server and the tests. */
export async function handleRequest(pool, req, res) {
  const startedAt = new Date();
  // A client-supplied trace ID is kept when valid, else minted.
  // It is echoed on every response — including 404s and 401s.
  const traceId = coerceTraceId(req.headers["x-trace-id"]);
  let route = null;
  let auth = null;
  let result = null;
  let error = null;
  try {
    const url = new URL(req.url, "http://localhost");
    route = ROUTES.find((r) => r.method === req.method && r.pattern.test(url.pathname));
    if (!route) {
      send(res, 404, { error: { code: "not_found", message: "route not found" } }, traceId);
      return;
    }
    const match = route.pattern.exec(url.pathname);
    const params = {};
    for (const [i, name] of (PARAM_NAMES[route.path] ?? []).entries()) {
      params[name] = decodeURIComponent(match[i + 1]);
    }
    // Wave 0069: the scheduler trigger is service-to-service
    // (Bearer BRAIN_SCHEDULER_TOKEN) and must NOT go through
    // resolveAuth — owner/customer sessions do not apply to it.
    auth = route.path === "/health" || route.path === "/docs" || route.path === "/webhooks/psp/:provider" || route.path === "/webhooks/telegram" || route.path === "/v1/scheduler/trigger" ? null : await resolveAuth(pool, req);
    let body;
    let rawBody = null;
    if (req.method === "POST") {
      if (route.path === "/webhooks/psp/:provider") {
        body = await readRawBody(req);
      } else if (route.path === "/v1/voice/sessions/:sessionId/audio") {
        body = await readRawVoiceUpload(req);
      } else if (route.path === "/v1/shipments/:fulfillmentId/events") {
        // The events route needs the raw bytes as well as the
        // parsed JSON (carrier-webhook HMAC over the raw body).
        const parsed = await readJsonBodyWithRaw(req);
        body = parsed.json;
        rawBody = parsed.raw;
      } else {
        body = await readJsonBody(req);
      }
    } else {
      body = {};
    }
    const query = parseQuery(req);
    // Rate limits run before the handler: api_key callers get the
    // durable daily-cap + worker-local per-minute check; callers
    // with no usable Bearer token on a /v1 route get the per-IP
    // guard. /health, /docs and the signed PSP webhook are exempt.
    // Wave 0066: both also get the DURABLE fixed-window check
    // (per-key / per-IP buckets + live blocks) alongside.
    if (route.path.startsWith("/v1")) {
      if (auth?.kind === "api_key") await enforceApiKeyLimits(pool, auth, traceId);
      else if (!auth) checkUnauthenticatedLimit(req);
      if (auth?.kind === "api_key" || !auth) await enforceDurableApiLimits(pool, auth, req, traceId);
    }
    // Suspension enforcement (wave 0064): a suspended/cancelled
    // tenant's API refuses with the named error (mapped to 403 by
    // mapPgError). Non-tenant orgs pass through untouched.
    if (auth?.orgId) {
      await withOrgTx(pool, auth.orgId, async (client) => {
        await assertTenantActive(client, auth.orgId);
      }, traceId);
    }
    result = await route.handler(pool, auth, params, query, body, traceId, req.headers, rawBody);
    // A completed api_key call is metered (durable daily row +
    // per-minute bucket). A metering failure never fails the call.
    if (auth?.kind === "api_key") {
      try {
        await recordCompletedApiKeyCall(pool, auth, traceId);
      } catch (recordErr) {
        console.error("api key usage recording failed", recordErr);
      }
    }
  } catch (err) {
    error = mapPgError(err);
  }
  // One span per authenticated request, recorded in its own
  // transaction so it survives the request's outcome (including a
  // rollback) — and recorded BEFORE the response goes out, so the
  // trace is complete by the time the client reads it. (Recording
  // after send() raced: the client could read the span query
  // before the span was committed.) Observability must never break
  // the API: a span failure is logged and swallowed.
  if (route && auth?.orgId) {
    try {
      await withOrgTx(pool, auth.orgId, async (client) => {
        await recordSpan(client, {
          orgId: auth.orgId,
          traceId,
          spanId: newSpanId(),
          service: "api",
          operation: `${req.method} ${route.path}`,
          startedAt,
          endedAt: new Date(),
          status: error ? "error" : "ok",
          errorCode: error?.code,
          attributes: {},
        });
      }, traceId);
    } catch (spanErr) {
      console.error("span recording failed", spanErr);
    }
  }
  if (error) {
    const extra = error.retryAfterSeconds != null ? { "retry-after": String(error.retryAfterSeconds) } : {};
    send(res, error.status, { error: { code: error.code, message: error.message } }, traceId, extra);
  } else if (result.contentType === "text/html") {
    sendHtml(res, result.status, result.body, traceId);
  } else {
    send(res, result.status, result.body, traceId);
  }
}
