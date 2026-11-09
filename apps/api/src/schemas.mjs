// @botsteam-commerce/api — wire schemas (single source of truth).
//
// The router validates requests against these; the SDK parses
// responses with them. The OpenAPI document (openapi.json) mirrors
// them by hand — the contract test pins router <-> OpenAPI agreement.
// Money is always integer minor units; no floats cross the wire.
import { z } from "zod";

const uuid = z.string().uuid();
const currency = z.string().length(3);
const isoDate = z.string().datetime({ offset: true });

// ---- requests ----
export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export const createCartBodySchema = z.object({
  store_id: uuid,
  currency,
  customer_id: uuid.optional(),
});

export const addItemBodySchema = z.object({
  variant_id: uuid,
  quantity: z.number().int().min(1).max(999),
});

export const evaluateBodySchema = z.object({
  action: z.string().min(1).max(300),
  context: z.record(z.string(), z.unknown()).default({}),
});

export const reserveBodySchema = z.object({
  reference_type: z.string().min(1).max(200),
  reference_id: uuid,
  amount_minor: z.number().int().positive(),
  expires_at: isoDate,
});

export const engageBodySchema = z.object({
  scope: z.string().min(1).max(300),
  reason: z.string().min(1).max(1000),
});

// ---- responses ----
export const errorBodySchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

export const healthResponseSchema = z.object({
  status: z.enum(["ok", "degraded"]),
  db: z.enum(["ok", "down"]),
});

export const variantSchema = z.object({
  id: uuid,
  sku: z.string(),
  price_minor: z.number().int(),
  currency,
});

export const productSchema = z.object({
  id: uuid,
  slug: z.string(),
  name: z.string(),
  status: z.string(),
  variants: z.array(variantSchema),
});

export const productsResponseSchema = z.object({
  products: z.array(productSchema),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const cartItemSchema = z.object({
  id: uuid,
  variant_id: uuid,
  sku: z.string(),
  quantity: z.number().int(),
  unit_price_minor: z.number().int(),
  currency,
});

export const cartSchema = z.object({
  cart_id: uuid,
  store_id: uuid,
  customer_id: uuid.nullable(),
  currency,
  status: z.string(),
  expires_at: isoDate,
});

export const cartResponseSchema = z.object({
  cart: cartSchema,
  items: z.array(cartItemSchema),
});

export const checkoutResponseSchema = z.object({
  checkout_id: uuid,
  cart_id: uuid,
  total_minor: z.number().int(),
  currency,
  status: z.string(),
  expires_at: isoDate,
});

export const orderLineSchema = z.object({
  id: uuid,
  variant_id: uuid,
  quantity: z.number().int(),
  unit_price_minor: z.number().int(),
  line_total_minor: z.number().int(),
  currency,
});

export const orderSchema = z.object({
  order_id: uuid,
  store_id: uuid,
  checkout_id: uuid,
  order_number: z.string(),
  status: z.string(),
  total_minor: z.number().int(),
  currency,
  customer_id: uuid.nullable(),
});

export const orderResponseSchema = z.object({
  order: orderSchema,
  lines: z.array(orderLineSchema),
});

export const customerSchema = z.object({
  id: uuid,
  org_id: uuid,
  email: z.string(),
  name: z.string().nullable(),
  phone: z.string().nullable(),
  status: z.string(),
});

export const policyEvaluateResponseSchema = z.object({
  decision: z.enum(["allow", "deny", "require_approval"]),
  policy_id: uuid.nullable(),
  reason: z.string(),
});

export const reserveResponseSchema = z.object({
  reservation_id: uuid,
  budget_id: uuid,
  available_minor: z.number().int(),
});

export const killSwitchResponseSchema = z.object({
  switch_id: uuid,
  scope: z.string(),
  reason: z.string(),
});

export const releaseResponseSchema = z.object({ released: z.literal(true) });

// ---- stores (P2-09 registry / wizard) ----
export const createStoreBodySchema = z.object({
  brand_id: uuid.optional(),
  brand_name: z.string().min(1).max(200).optional(),
  slug: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(100),
  name: z.string().min(1).max(200),
  default_currency: currency,
  hostname: z.string().min(1).max(253).optional(),
});

export const addDomainBodySchema = z.object({
  hostname: z.string().min(1).max(253),
  is_primary: z.boolean().default(false),
});

export const domainSchema = z.object({
  id: uuid,
  hostname: z.string(),
  is_primary: z.boolean(),
  verified_at: z.string().nullable(),
});

export const storeSummarySchema = z.object({
  id: uuid,
  slug: z.string(),
  name: z.string(),
  status: z.string(),
  default_currency: z.string(),
  brand_id: uuid,
  brand_name: z.string(),
  domains: z.number().int(),
  verified_domains: z.number().int(),
  published_pages: z.number().int(),
  products: z.number().int(),
});

export const storeListResponseSchema = z.object({
  stores: z.array(storeSummarySchema),
});

export const storeDetailSchema = z.object({
  id: uuid,
  slug: z.string(),
  name: z.string(),
  status: z.string(),
  default_currency: z.string(),
  brand_id: uuid,
  brand_name: z.string(),
  domains: z.array(domainSchema),
  theme: z.string().nullable(),
  pages: z.array(z.object({ slug: z.string(), title: z.string(), status: z.string() })),
  products: z.number().int(),
  orders: z.number().int(),
});

export const createStoreResponseSchema = z.object({
  store: storeDetailSchema,
  preview_url: z.string(),
});

export const createRedirectBodySchema = z.object({
  source_path: z.string().startsWith("/").max(500),
  target_path: z.string().startsWith("/").max(500),
  status_code: z.union([z.literal(301), z.literal(302)]).default(301),
});

export const createShippingRuleBodySchema = z.object({
  country: z.string().length(2).regex(/^[A-Z]{2}$/),
  rate_minor: z.number().int().min(0),
  free_above_minor: z.number().int().min(0).optional().nullable(),
  currency: z.string().length(3).regex(/^[A-Z]{3}$/),
});

export const shippingRuleSchema = z.object({
  id: uuid,
  store_id: uuid,
  country: z.string().length(2),
  rate_minor: z.number().int(),
  free_above_minor: z.number().int().nullable(),
  currency: z.string().length(3),
  created_at: z.string(),
});

export const shippingRuleListResponseSchema = z.object({
  shipping_rules: z.array(shippingRuleSchema),
});

export const createTaxRuleBodySchema = z.object({
  country: z.string().length(2).regex(/^[A-Z]{2}$/),
  name: z.string().min(1).max(100),
  rate_bps: z.number().int().min(0).max(10000),
  inclusive: z.boolean().optional().default(false),
});

export const taxRuleSchema = z.object({
  id: uuid,
  store_id: uuid,
  country: z.string().length(2),
  name: z.string(),
  rate_bps: z.number().int(),
  inclusive: z.boolean(),
  created_at: z.string(),
});

export const taxRuleListResponseSchema = z.object({
  tax_rules: z.array(taxRuleSchema),
});

export const redirectSchema = z.object({
  id: uuid,
  source_path: z.string(),
  target_path: z.string(),
  status_code: z.number().int(),
});

export const redirectListResponseSchema = z.object({
  redirects: z.array(redirectSchema),
});

export const createRevisionBodySchema = z.object({
  note: z.string().trim().max(500).optional(),
});

export const revisionSnapshotSchema = z.object({
  themes: z.array(z.object({
    name: z.string(),
    tokens: z.object({}).passthrough(),
    isActive: z.boolean(),
  })),
  pages: z.array(z.object({
    slug: z.string(),
    title: z.string(),
    status: z.string(),
    blocks: z.array(z.object({
      type: z.string(),
      position: z.number().int(),
      settings: z.object({}).passthrough(),
    })),
  })),
});

export const revisionSchema = z.object({
  id: uuid,
  revision_number: z.number().int(),
  status: z.string(),
  note: z.string().nullable(),
  published_at: isoDate.nullable(),
  created_at: isoDate,
});

export const revisionDetailSchema = revisionSchema.extend({
  snapshot: revisionSnapshotSchema,
});

export const revisionListResponseSchema = z.object({
  revisions: z.array(revisionSchema),
});

export const setFlagBodySchema = z.object({
  enabled: z.boolean(),
});

export const storeFlagSchema = z.object({
  id: uuid,
  key: z.string(),
  enabled: z.boolean(),
});

export const storeFlagListResponseSchema = z.object({
  flags: z.array(storeFlagSchema),
});

export const createCollectionBodySchema = z.object({
  kind: z.enum(["collection", "category"]),
  slug: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).optional().nullable(),
  sort_order: z.number().int().optional().default(0),
});

export const createAnnouncementBodySchema = z.object({
  message: z.string().trim().min(1).max(500),
  cta_label: z.string().trim().min(1).max(100).optional().nullable(),
  cta_href: z.string().trim().max(500).optional().nullable(),
  starts_at: z.string().datetime({ offset: true }).optional().nullable(),
  ends_at: z.string().datetime({ offset: true }).optional().nullable(),
  sort_order: z.number().int().optional().default(0),
});

export const announcementSchema = z.object({
  id: uuid,
  org_id: uuid,
  store_id: uuid,
  message: z.string(),
  cta_label: z.string().nullable(),
  cta_href: z.string().nullable(),
  starts_at: z.string().nullable(),
  ends_at: z.string().nullable(),
  status: z.string(),
  sort_order: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const announcementListResponseSchema = z.object({
  announcements: z.array(announcementSchema),
});

export const promotionRuleSchema = z.object({
  scope: z.enum(["product", "collection", "category", "cart"]),
  target_id: uuid.nullable().optional(),
  discount_bps: z.number().int().min(0).max(10000).nullable().optional(),
  discount_minor: z.number().int().nonnegative().nullable().optional(),
  buy_qty: z.number().int().positive().nullable().optional(),
  get_qty: z.number().int().positive().nullable().optional(),
  get_discount_bps: z.number().int().min(0).max(10000).nullable().optional(),
  bundle_price_minor: z.number().int().nonnegative().nullable().optional(),
});

export const createPromotionBodySchema = z.object({
  code: z.string().regex(/^[A-Z0-9][A-Z0-9-]{0,49}$/).nullable().optional(),
  name: z.string().min(1),
  kind: z.enum(["percentage_discount", "fixed_discount", "threshold_discount", "buy_x_get_y", "bundle_price"]),
  starts_at: z.string().datetime({ offset: true }).nullable().optional(),
  ends_at: z.string().datetime({ offset: true }).nullable().optional(),
  priority: z.number().int().optional().default(0),
  stackable: z.boolean().optional().default(false),
  max_uses: z.number().int().positive().nullable().optional(),
  max_uses_per_customer: z.number().int().positive().nullable().optional(),
  min_subtotal_minor: z.number().int().nonnegative().nullable().optional(),
  currency: z.string().length(3),
  rules: z.array(promotionRuleSchema).min(1),
});

export const promotionRuleResponseSchema = z.object({
  id: uuid,
  promotion_id: uuid,
  scope: z.string(),
  target_id: uuid.nullable(),
  discount_bps: z.number().int().nullable(),
  discount_minor: z.number().int().nullable(),
  buy_qty: z.number().int().nullable(),
  get_qty: z.number().int().nullable(),
  get_discount_bps: z.number().int().nullable(),
  bundle_price_minor: z.number().int().nullable(),
});

export const promotionSchema = z.object({
  id: uuid,
  org_id: uuid,
  store_id: uuid,
  code: z.string().nullable(),
  name: z.string(),
  kind: z.string(),
  status: z.string(),
  starts_at: z.string().nullable(),
  ends_at: z.string().nullable(),
  priority: z.number().int(),
  stackable: z.boolean(),
  max_uses: z.number().int().nullable(),
  max_uses_per_customer: z.number().int().nullable(),
  min_subtotal_minor: z.number().int().nullable(),
  currency: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  rules: z.array(promotionRuleResponseSchema),
});

export const promotionListResponseSchema = z.object({
  promotions: z.array(promotionSchema),
});

export const collectionSchema = z.object({
  id: uuid,
  org_id: uuid,
  store_id: uuid,
  kind: z.enum(["collection", "category"]),
  slug: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  status: z.string(),
  sort_order: z.number().int(),
  product_count: z.number().int().optional(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const collectionListResponseSchema = z.object({
  collections: z.array(collectionSchema),
});

export const collectionProductSchema = z.object({
  id: uuid,
  slug: z.string(),
  name: z.string(),
  status: z.string(),
});

export const collectionDetailSchema = collectionSchema.extend({
  products: z.array(collectionProductSchema),
});

export const addCollectionProductResponseSchema = z.object({
  added: z.boolean(),
});

export const removeCollectionProductResponseSchema = z.object({
  collection_id: z.string(),
  product_id: z.string(),
  removed: z.number().int(),
});

export const addCollectionProductBodySchema = z.object({
  product_id: uuid,
  position: z.number().int().optional().default(0),
});

export const pageSchema = z.object({
  id: uuid,
  slug: z.string(),
  title: z.string(),
  status: z.string(),
});

// ---- Wave 0069: Self-hosted LLM Brain ----

// The trigger allowlist is EXACTLY ["brain_cycle"] for v1. Any other
// job is rejected with scheduler_job_not_allowlisted before anything
// runs. brain_cycle drafts only — it never triggers a money step.
export const schedulerTriggerBodySchema = z.object({
  job: z.enum(["brain_cycle"]),
});

export const setLlmProviderBodySchema = z.object({
  provider: z.enum(["test", "self-hosted"]),
  // A reference only ('env:NAME' or 'vault://...'); the pattern is
  // validated by the engine in setProvider (llm_base_url_ref_invalid),
  // not duplicated here — never a raw URL or credential.
  base_url_ref: z.string().optional().nullable(),
  model_draft: z.string().trim().min(1).max(200).optional().nullable(),
  model_suggest: z.string().trim().min(1).max(200).optional().nullable(),
  model_summarize: z.string().trim().min(1).max(200).optional().nullable(),
  enabled: z.boolean().optional(),
});

// ---- Wave 0071: Owner Single-Chat UI ----
//
// One chat window for the owner: POST /v1/chat/messages sends a
// message (creating a conversation when conversationId is absent)
// and returns the AI reply; the two GET routes read a thread and
// list conversations. No money crosses this API (no minor-unit
// fields anywhere in the chat shapes).
export const postChatMessageBodySchema = z.object({
  conversationId: uuid.optional(),
  text: z.string().trim().min(1).max(10000),
});

export const chatMessageSchema = z.object({
  id: uuid,
  conversation_id: uuid,
  role: z.string(),
  text: z.string(),
  intent: z.string().nullable(),
  action_plan_id: uuid.nullable(),
  approval_id: uuid.nullable(),
  execution_ref: z.string().nullable(),
  created_at: isoDate,
});

export const chatConversationSchema = z.object({
  id: uuid,
  org_id: uuid,
  title: z.string().nullable(),
  status: z.string(),
  created_at: isoDate,
  updated_at: isoDate,
});

export const chatConversationDetailSchema = chatConversationSchema.extend({
  messages: z.array(chatMessageSchema),
});

export const chatMessageResponseSchema = z.object({
  conversationId: uuid,
  intent: z.string(),
  replyText: z.string(),
  messageId: uuid,
  approvalId: uuid.optional(),
  executed: z.boolean(),
});

export const chatConversationListResponseSchema = z.object({
  conversations: z.array(chatConversationSchema),
  limit: z.number().int(),
  offset: z.number().int(),
});

// ---- Wave 0072: WhatsApp API ----
//
// Owner-only. The request bodies use the camelCase names from the
// wave brief (storeId, idempotencyKey, ...); responses return the
// stored rows in snake_case, like the other list endpoints. The
// template registry and the E.164 rule live in the engine
// (whatsapp.mjs) — the router only requires non-empty strings and
// passes the engine's named error codes through unchanged (see
// mapPgError in router.mjs). A send never claims a delivery: the
// row comes back status 'queued' with a named reason, cost NULL
// on the test provider.
export const sendWhatsappBodySchema = z.object({
  storeId: uuid,
  phone: z.string().trim().min(1).max(20),
  template: z.string().trim().min(1).max(200),
  params: z.record(z.string(), z.unknown()).default({}),
  class: z.enum(["utility", "marketing"]),
  idempotencyKey: z.string().trim().min(1).max(200),
  approvalId: uuid.optional().nullable(),
});

export const whatsappMessagesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  storeId: uuid.optional(),
  status: z.enum(["queued", "sent", "failed", "skipped"]).optional(),
});

export const createWhatsappFunnelBodySchema = z.object({
  storeId: uuid,
  keyword: z.string().trim().min(1).max(100),
  dmTemplate: z.string().trim().min(1).max(200),
  link: z.string().trim().max(2000).optional().nullable(),
});

export const whatsappFunnelsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  storeId: uuid.optional(),
  active: z.enum(["true", "false"]).optional(),
});

export const recordWhatsappOptInBodySchema = z.object({
  storeId: uuid,
  customerId: uuid.optional(),
  phone: z.string().trim().min(1).max(20),
  source: z.string().trim().min(1).max(200).optional(),
});

export const testWhatsappFunnelEventBodySchema = z.object({
  commentRef: z.string().trim().min(1).max(500),
  commentText: z.string().trim().min(1).max(5000),
});

// ---- Wave 0073: No-API supplier fallback kit ----
// Bodies use snake_case (the older /v1 majority: carts, promotions).
// kind is one of the engine's FALLBACK_KINDS; config is free-form
// per kind (feed: {url, kind}; webhook: {slug, signature_scheme,
// secret_ref}; the rest carry whatever the kind needs). A webhook
// secret_ref that is not vault:// is refused by the router before
// the engine ever sees it (webhook_secret_ref_invalid).
export const createSupplierFallbackBodySchema = z.object({
  kind: z.enum(["csv", "feed", "webhook", "browser_assisted", "internal_api", "api_request"]),
  config: z.record(z.string(), z.unknown()).default({}),
});

export const fallbackBrowserTaskActionBodySchema = z.object({
  action: z.enum(["prepare", "approve", "executed", "confirm", "fail"]),
  purchase_id: uuid.optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  task_id: uuid.optional(),
  note: z.string().trim().max(1000).optional().nullable(),
  reason: z.string().trim().max(1000).optional().nullable(),
});

export const fallbackApiRequestActionBodySchema = z.object({
  action: z.enum(["create", "send", "resolve"]),
  contact: z.object({
    name: z.string().trim().min(1).max(200),
    email: z.string().trim().max(200),
    role: z.string().trim().max(200).optional().nullable(),
    message: z.string().trim().max(5000).optional().nullable(),
  }).optional(),
  request_id: uuid.optional(),
  outcome: z.enum(["granted", "denied"]).optional(),
  vault_ref: z.string().trim().max(500).optional().nullable(),
  notes: z.string().trim().max(5000).optional().nullable(),
});

export const supplierFallbackSchema = z.object({
  id: uuid,
  org_id: uuid,
  supplier_id: uuid,
  kind: z.string(),
  status: z.string(),
  config: z.record(z.string(), z.unknown()).nullable(),
  created_at: isoDate.nullable(),
  updated_at: isoDate.nullable(),
});

export const supplierFallbackListResponseSchema = z.object({
  supplier_id: uuid,
  fallbacks: z.array(supplierFallbackSchema),
});

export const fallbackBrowserTaskSchema = z.object({
  id: uuid,
  org_id: uuid,
  supplier_id: uuid,
  purchase_id: uuid.nullable(),
  status: z.string(),
  approval_id: uuid.nullable(),
  payload: z.record(z.string(), z.unknown()).nullable(),
  created_at: isoDate.nullable(),
  updated_at: isoDate.nullable(),
});

export const fallbackApiRequestSchema = z.object({
  id: uuid,
  org_id: uuid,
  supplier_id: uuid,
  status: z.string(),
  contact: z.string().nullable(),
  vault_ref: z.string().nullable(),
  created_at: isoDate.nullable(),
  updated_at: isoDate.nullable(),
});

export const whatsappMessageSchema = z.object({
  id: uuid,
  org_id: uuid,
  store_id: uuid.nullable(),
  phone: z.string(),
  template: z.string(),
  class: z.string(),
  provider: z.string(),
  status: z.string(),
  reason: z.string().nullable(),
  cost_minor: z.number().int().nullable(),
  idempotency_key: z.string().nullable(),
  created_at: isoDate,
  updated_at: isoDate.nullable(),
});

export const whatsappMessageListResponseSchema = z.object({
  messages: z.array(whatsappMessageSchema),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const whatsappFunnelSchema = z.object({
  id: uuid,
  org_id: uuid,
  store_id: uuid,
  keyword: z.string(),
  dm_template: z.string(),
  link: z.string().nullable(),
  active: z.boolean(),
  created_at: isoDate,
  updated_at: isoDate.nullable(),
});

export const whatsappFunnelListResponseSchema = z.object({
  funnels: z.array(whatsappFunnelSchema),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const whatsappOptInSchema = z.object({
  id: uuid,
  org_id: uuid,
  store_id: uuid,
  customer_id: uuid.nullable(),
  phone: z.string(),
  status: z.string(),
  source: z.string().nullable(),
  created_at: isoDate,
  updated_at: isoDate.nullable(),
});

export const whatsappFunnelEventSchema = z.object({
  id: uuid,
  org_id: uuid,
  funnel_id: uuid,
  comment_ref: z.string(),
  comment_text_snippet: z.string().nullable(),
  matched: z.boolean(),
  dm_status: z.string(),
  reason: z.string().nullable(),
  created_at: isoDate,
});

// The test-event response is the engine's match result, not just
// the row: a non-matching comment records NO event row (the
// engine returns matched:false with event null), while a match
// carries the recorded row under `event`.
export const testWhatsappFunnelEventResponseSchema = z.object({
  matched: z.boolean(),
  funnel_id: uuid.nullable(),
  event_id: uuid.nullable(),
  dm_status: z.string(),
  reason: z.string().nullable(),
  message_id: uuid.nullable(),
  event: whatsappFunnelEventSchema.nullable(),
});

// ---- Wave 0068: Voice AI (owner voice assistant loop) ----
//
// Owner-only. Request bodies use the camelCase names from the
// wave brief (sessionId, transcript, ...); stored rows come back
// in snake_case, like the other list endpoints. The transcript
// reply keeps the engine's camelCase `replyText` name from the
// brief; the approve result keeps the engine's camelCase planId /
// suggestionId. No audio bytes ever cross this API in a response:
// the audio upload returns only the recorded turn (transcript
// NULL on the test provider — never a fake transcript) and the
// caller's audio_ref, which is a reference only.
export const createVoiceSessionBodySchema = z.object({
  language: z.enum(["hi", "en"]).optional(),
});

export const submitVoiceTranscriptBodySchema = z.object({
  transcript: z.string().trim().min(1).max(5000),
  language: z.enum(["hi", "en"]).optional(),
});

export const voiceSessionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export const voiceSessionSchema = z.object({
  id: uuid,
  org_id: uuid,
  owner_id: uuid.nullable(),
  language: z.string(),
  status: z.string(),
  created_at: isoDate,
  updated_at: isoDate,
});

export const voiceTurnSchema = z.object({
  id: uuid,
  org_id: uuid,
  session_id: uuid,
  direction: z.string(),
  transcript: z.string().nullable(),
  transcript_reason: z.string().nullable(),
  audio_ref: z.string().nullable(),
  audio_status: z.string().nullable(),
  intent: z.string().nullable(),
  created_at: isoDate,
});

export const voiceSessionDetailSchema = voiceSessionSchema.extend({
  turns: z.array(voiceTurnSchema),
});

export const voiceSessionListResponseSchema = z.object({
  sessions: z.array(voiceSessionSchema),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const voiceTranscriptResponseSchema = z.object({
  session: voiceSessionSchema,
  intent: z.string(),
  replyText: z.string(),
});

export const voiceAudioResponseSchema = z.object({
  turn: voiceTurnSchema,
  session: voiceSessionSchema,
});

export const voiceSuggestionSchema = z.object({
  id: uuid,
  org_id: uuid,
  session_id: uuid,
  plan_id: uuid,
  speakable_text: z.string(),
  status: z.string(),
  created_at: isoDate,
});

export const voiceSuggestionListResponseSchema = z.object({
  suggestions: z.array(voiceSuggestionSchema),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const voiceApproveResponseSchema = z.object({
  executed: z.boolean(),
  planId: uuid,
  suggestionId: uuid,
  status: z.string().optional(),
  results: z.array(z.unknown()).optional(),
});

export const voiceRejectResponseSchema = z.object({
  suggestionId: uuid,
  status: z.string(),
});

// ---- Wave 0075: Telegram Bot + Channel Monitoring ----
//
// Owner-only (except POST /webhooks/telegram, which is public and
// secret-verified). Request bodies use the camelCase names from the
// wave brief (tokenRef, channelId, telegramChatId, storeId, ...);
// stored rows come back in snake_case, like the other list
// endpoints. token_ref / webhook_secret_ref are vault:// references
// ONLY — the router refuses anything else with
// telegram_token_ref_invalid / telegram_webhook_secret_ref_invalid
// before the engine ever sees it, and no secret ever crosses this
// API in a response (the bot shape carries the refs, never a
// token). Money is always integer minor units: a mention's
// parsed_price_minor is the parsed price token in minor units, or
// NULL when the post carries no price.
export const createTelegramBotBodySchema = z.object({
  username: z.string().trim().min(1).max(100),
  tokenRef: z.string().trim().min(1).max(500),
  webhookSecretRef: z.string().trim().min(1).max(500).optional().nullable(),
});

export const createTelegramChannelBodySchema = z.object({
  channelId: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(200).optional().nullable(),
  isAdmin: z.boolean().optional().default(false),
});

export const telegramMentionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  channelId: uuid.optional(),
  stockStatus: z.enum(["in_stock", "out_of_stock", "unknown"]).optional(),
});

export const importTelegramMentionDraftBodySchema = z.object({
  storeId: uuid,
});

export const bindTelegramChatBodySchema = z.object({
  telegramChatId: z.string().trim().min(1).max(200),
});

export const telegramBotSchema = z.object({
  id: uuid,
  org_id: uuid,
  username: z.string(),
  token_ref: z.string(),
  webhook_secret_ref: z.string().nullable(),
  status: z.string(),
  last_update_id: z.number().int().nullable(),
  created_at: isoDate,
  updated_at: isoDate.nullable(),
});

export const telegramBotListResponseSchema = z.object({
  bots: z.array(telegramBotSchema),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const telegramChannelSchema = z.object({
  id: uuid,
  org_id: uuid,
  channel_id: z.string(),
  title: z.string().nullable(),
  status: z.string(),
  created_at: isoDate.nullable(),
  updated_at: isoDate.nullable(),
});

export const telegramChannelListResponseSchema = z.object({
  channels: z.array(telegramChannelSchema),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const telegramMentionSchema = z.object({
  id: uuid,
  org_id: uuid,
  channel_id: uuid,
  message_id: z.number().int(),
  raw_text: z.string(),
  parsed_name: z.string().nullable(),
  parsed_sku: z.string().nullable(),
  parsed_price_minor: z.number().int().nullable(),
  parsed_currency: z.string().nullable(),
  matched_product_id: uuid.nullable(),
  matched_supplier_product_id: uuid.nullable(),
  match_kind: z.string(),
  match_confidence: z.number().nullable(),
  stock_status: z.string(),
  stock_checked_at: isoDate.nullable(),
  stock_source: z.string().nullable(),
  created_at: isoDate,
});

export const telegramMentionListResponseSchema = z.object({
  mentions: z.array(telegramMentionSchema),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const telegramImportDraftResponseSchema = z.object({
  product: z.object({
    id: uuid,
    store_id: uuid,
    status: z.string(),
    name: z.string().nullable().optional(),
  }).passthrough(),
  approvalId: uuid.nullable(),
  approvalStatus: z.string().nullable(),
});

export const telegramChatSchema = z.object({
  id: uuid,
  org_id: uuid,
  telegram_chat_id: z.string(),
  conversation_id: uuid,
  bound_by: z.string().nullable(),
  status: z.string(),
  created_at: isoDate,
});

export const telegramWebhookReceiptSchema = z.object({
  received: z.boolean(),
  applied: z.boolean(),
  duplicate: z.boolean(),
  reason: z.string().nullable(),
  refused: z.boolean().optional(),
});

// ---- Wave 0074: Shipment tracking + NDR ----
//
// Owner routes use camelCase bodies (the WhatsApp precedent);
// responses return snake_case rows. The event vocabulary, the NDR
// reasons and the state machines live in the engines
// (shipments.mjs / ndr.mjs) — the router only requires
// well-shaped strings here and passes the engines' named error
// codes through unchanged (see mapPgError in router.mjs). A
// recorded event never claims a delivery: the response reports
// `notified` (queued) or a named reason, never a sent claim.
// The public GET /v1/track takes query params, not a body.
export const recordTrackingBodySchema = z.object({
  trackingNumber: z.string().trim().min(1).max(200),
  carrier: z.string().trim().min(1).max(100),
});

export const recordTrackingEventBodySchema = z.object({
  eventType: z.string().trim().min(1).max(100),
  location: z.string().trim().max(500).optional().nullable(),
  occurredAt: z.string().trim().max(100).optional().nullable(),
  carrierEventId: z.string().trim().min(1).max(200).optional().nullable(),
  source: z.enum(["manual", "webhook", "poll", "test"]).default("manual"),
  payloadHash: z.string().trim().max(200).optional().nullable(),
  ndrReason: z.string().trim().min(1).max(100).optional().nullable(),
});

export const shipmentsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  status: z.string().trim().min(1).max(100).optional(),
  carrier: z.string().trim().min(1).max(100).optional(),
});

export const shipmentNdrActionBodySchema = z.object({
  action: z.enum(["contact", "rescheduled", "address_corrected", "refused", "rma", "returned_to_origin"]),
  note: z.string().trim().max(2000).optional().nullable(),
});

export const publicTrackQuerySchema = z.object({
  tracking_id: z.string().trim().min(1).max(200),
  order_ref: z.string().trim().min(1).max(100),
});

export const trackingEventSchema = z.object({
  id: uuid,
  fulfillment_id: uuid,
  event_type: z.string(),
  event_label: z.string(),
  location: z.string().nullable(),
  occurred_at: isoDate,
  carrier_event_id: z.string().nullable(),
  source: z.string().nullable(),
  created_at: isoDate,
});

export const shipmentSchema = z.object({
  id: uuid,
  order_id: uuid,
  status: z.string(),
  status_label: z.string(),
  tracking_number: z.string().nullable(),
  carrier: z.string().nullable(),
  shipped_at: isoDate.nullable(),
  delivered_at: isoDate.nullable(),
  created_at: isoDate,
  updated_at: isoDate,
});

export const ndrCaseSchema = z.object({
  id: uuid,
  fulfillment_id: uuid,
  order_id: uuid,
  reason: z.string(),
  reason_label: z.string(),
  status: z.string(),
  attempt_count: z.number().int(),
  max_attempts: z.number().int(),
  sla_due_at: isoDate.nullable(),
  escalated_at: isoDate.nullable(),
  created_at: isoDate,
});

export const publicTrackResponseSchema = z.object({
  tracking_number: z.string(),
  order_number: z.string(),
  status: z.string(),
  status_label: z.string(),
  carrier: z.string().nullable(),
  events: z.array(trackingEventSchema),
  ndr_notice: z.object({
    reason: z.string(),
    reason_label: z.string(),
    status: z.string(),
    what_to_do: z.string(),
  }).nullable(),
});
