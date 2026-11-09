// @botsteam-commerce/commerce-core — Wave 0075: Telegram Bot engine.
//
// One brain: Telegram commands DELEGATE shared intents (approve /
// reject / status_today / list_suggestions / lookup_order /
// lookup_store / lookup_product / help / unknown) to owner-chat.mjs
// postOwnerMessage. Telegram adds its own intent layer ONLY for
// telegram-specific intents: stock_check, list_products,
// stock_report. The telegram parser runs first; a shared intent is
// handed to postOwnerMessage as-is.
//
// Fail-closed throughout:
//   - Bot token and webhook secret are vault:// refs ONLY — a
//     plaintext ref is refused with telegram_token_ref_invalid
//     and never stored. The engine cannot resolve a vault ref
//     itself (llm.mjs precedent): callers pass a `resolveSecret`
//     function (ref) => secret; without one, any send or
//     verification fails closed with telegram_vault_unresolvable.
//   - Webhook verification is a timing-safe compare against the
//     vault-resolved secret; wrong/missing -> 401-equivalent
//     telegram_webhook_unauthorized, nothing processed.
//   - No bot configured -> telegram_not_configured. Only the
//     bound owner chat can issue commands — any other chat gets a
//     polite refusal, nothing executes, audit row with
//     executed=false.
//   - Dedupe on update_id (UNIQUE(org_id, update_id), ON
//     CONFLICT DO NOTHING -> already_seen).
//   - Stock comes ONLY from catalog inventory (available -
//     reserved, same formula as agentic.mjs liveCatalogRows) or
//     the gated supplier adapter (requireCapability first;
//     capability_not_verified -> unknown with the named reason).
//     A launch post is a lead, never a stock fact. No data ->
//     stock_status 'unknown', never guessed.
//   - "List across all channels" creates DRAFT telegram_listings
//     rows only. Publish flips draft -> published and the product
//     draft -> active, and ONLY runs through the ai-manager
//     approval flow (publish_telegram_listings step kind).
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT (the caller owns the transaction); errors are Error
// objects with a `.code` property. Money is always integer minor
// units. Outbound sends use an INJECTABLE fetch (tests pass a
// stub; no real api.telegram.org call in tests, ever).

import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { postOwnerMessage, createConversation } from "./owner-chat.mjs";
import {
  walkMachine,
  createActionPlan,
  requestApproval,
} from "./ai-manager.mjs";
import { requireCapability, createGatedSupplierAdapter } from "./supplier-capabilities.mjs";
import { createSupplierAdapter } from "../../supplier/src/index.mjs";
import { MV_CHANNELS } from "./mv.mjs";

export const TELEGRAM_CHANNELS = MV_CHANNELS;
export const TELEGRAM_API_BASE = "https://api.telegram.org";

function telegramError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const VAULT_REF_RE = /^vault:\/\/.+/;

function requireVaultRef(ref, code = "telegram_token_ref_invalid") {
  if (typeof ref !== "string" || !VAULT_REF_RE.test(ref)) {
    throw telegramError(code, "a Telegram credential must be a vault:// ref — a plaintext secret is never stored");
  }
  return ref;
}

async function resolveSecretOrThrow(resolveSecret, ref) {
  if (typeof resolveSecret !== "function") {
    throw telegramError(
      "telegram_vault_unresolvable",
      "no vault resolver was provided — a vault:// ref cannot be resolved by this engine",
    );
  }
  const secret = await resolveSecret(ref);
  if (typeof secret !== "string" || secret.length === 0) {
    throw telegramError("telegram_vault_unresolvable", "the vault resolver returned no secret for the ref");
  }
  return secret;
}

// ---- Bot registry ----

const registerBotSchema = z.object({
  username: z.string().trim().min(1).max(200).nullable().optional(),
  tokenRef: z.string(),
  webhookSecretRef: z.string().nullable().optional(),
});

/**
 * Register (or re-register) the org's Telegram bot. Token and
 * webhook-secret refs must be vault:// refs — plaintext is
 * refused and never stored. A registered bot walks to
 * 'connected'; a re-registration updates the refs in place.
 */
export async function registerTelegramBot(client, orgId, input) {
  const { username, tokenRef, webhookSecretRef } = registerBotSchema.parse(input ?? {});
  requireVaultRef(tokenRef, "telegram_token_ref_invalid");
  if (webhookSecretRef !== null && webhookSecretRef !== undefined) {
    requireVaultRef(webhookSecretRef, "telegram_token_ref_invalid");
  }
  const { rows: [existing] } = await client.query(
    "SELECT * FROM telegram_bots WHERE org_id = $1",
    [orgId],
  );
  let bot;
  if (existing) {
    const { rows: [updated] } = await client.query(
      `UPDATE telegram_bots
          SET username = COALESCE($1, username), token_ref = $2, webhook_secret_ref = $3, updated_at = now()
        WHERE id = $4 RETURNING *`,
      [username ?? null, tokenRef, webhookSecretRef ?? null, existing.id],
    );
    bot = updated;
  } else {
    const { rows: [inserted] } = await client.query(
      `INSERT INTO telegram_bots (org_id, username, token_ref, webhook_secret_ref)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [orgId, username ?? null, tokenRef, webhookSecretRef ?? null],
    );
    bot = inserted;
  }
  if (bot.status === "not_configured") {
    await walkMachine(client, "telegram_bots", "telegram_bots", bot.id, "connected");
    const { rows: [walked] } = await client.query("SELECT * FROM telegram_bots WHERE id = $1", [bot.id]);
    return walked;
  }
  if (bot.status === "disabled") {
    await walkMachine(client, "telegram_bots", "telegram_bots", bot.id, "connected");
    const { rows: [walked] } = await client.query("SELECT * FROM telegram_bots WHERE id = $1", [bot.id]);
    return walked;
  }
  return bot;
}

/** The org's Telegram bot row, or null when none is registered. */
export async function getTelegramBot(client, orgId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM telegram_bots WHERE org_id = $1",
    [orgId],
  );
  return row ?? null;
}

// ---- Chat binding ----

/**
 * Bind a Telegram chat to the owner brain: creates one
 * owner_conversations row (title "Telegram") and the
 * telegram_chats row pointing at it. Idempotent: an already
 * active binding for the same chat is returned unchanged.
 */
export async function bindTelegramChat(client, orgId, { telegramChatId, boundBy = null }) {
  const parsed = z.object({
    telegramChatId: z.string().trim().min(1).max(200),
    boundBy: z.string().trim().max(200).nullable().optional(),
  }).parse({ telegramChatId, boundBy });
  const { rows: [existing] } = await client.query(
    "SELECT * FROM telegram_chats WHERE org_id = $1 AND telegram_chat_id = $2",
    [orgId, parsed.telegramChatId],
  );
  if (existing) {
    if (existing.status === "active") return existing;
    await walkMachine(client, "telegram_chats", "telegram_chats", existing.id, "active");
    const { rows: [walked] } = await client.query("SELECT * FROM telegram_chats WHERE id = $1", [existing.id]);
    return walked;
  }
  // First /start wins: one bound owner chat per org. A second
  // chat cannot bind while another chat is active.
  const { rows: [other] } = await client.query(
    "SELECT id FROM telegram_chats WHERE org_id = $1 AND status = 'active' LIMIT 1",
    [orgId],
  );
  if (other) {
    throw telegramError("telegram_chat_already_bound", "this bot is already bound to another chat for this org");
  }
  const conversation = await createConversation(client, orgId, { title: "Telegram" });
  const { rows: [row] } = await client.query(
    `INSERT INTO telegram_chats (org_id, telegram_chat_id, conversation_id, bound_by)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [orgId, parsed.telegramChatId, conversation.id, parsed.boundBy],
  );
  return row;
}

/** Revoke a bound chat: it can no longer issue commands. */
export async function revokeTelegramChat(client, orgId, chatId) {
  const { rows: [chat] } = await client.query(
    "SELECT * FROM telegram_chats WHERE id = $1 AND org_id = $2",
    [chatId, orgId],
  );
  if (!chat) throw telegramError("telegram_chat_not_found", "no such Telegram chat for this org");
  if (chat.status === "revoked") return chat;
  await walkMachine(client, "telegram_chats", "telegram_chats", chat.id, "revoked");
  const { rows: [walked] } = await client.query("SELECT * FROM telegram_chats WHERE id = $1", [chat.id]);
  return walked;
}

async function loadActiveChat(client, orgId, telegramChatId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM telegram_chats WHERE org_id = $1 AND telegram_chat_id = $2 AND status = 'active'",
    [orgId, telegramChatId],
  );
  return row ?? null;
}

// ---- Webhook verification ----

/**
 * Timing-safe compare of the X-Telegram-Bot-Api-Secret-Token
 * header against the expected secret. Length mismatch is false,
 * never an exception — a wrong or missing header is simply
 * unauthorized.
 */
export function verifyTelegramWebhookSecret(expectedSecret, providedSecret) {
  if (typeof expectedSecret !== "string" || expectedSecret.length === 0) return false;
  if (typeof providedSecret !== "string" || providedSecret.length === 0) return false;
  const expected = Buffer.from(expectedSecret, "utf8");
  const provided = Buffer.from(providedSecret, "utf8");
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

/**
 * Resolve the webhook for this org: loads the bot, resolves its
 * webhook secret through the caller's vault resolver, and
 * timing-safe compares it with the presented header. Wrong or
 * missing secret -> telegram_webhook_unauthorized, nothing
 * processed. A bot with no webhook secret configured cannot
 * authenticate a webhook at all -> unauthorized (fail-closed).
 * Returns the bot row on success.
 */
export async function resolveTelegramWebhook(client, orgId, { secretHeader, resolveSecret }) {
  const bot = await getTelegramBot(client, orgId);
  if (!bot) {
    throw telegramError("telegram_not_configured", "no Telegram bot is configured for this org");
  }
  if (!bot.webhook_secret_ref) {
    throw telegramError(
      "telegram_webhook_unauthorized",
      "this bot has no webhook secret configured — a webhook cannot be authenticated",
    );
  }
  const expected = await resolveSecretOrThrow(resolveSecret, bot.webhook_secret_ref);
  if (!verifyTelegramWebhookSecret(expected, secretHeader)) {
    throw telegramError("telegram_webhook_unauthorized", "the X-Telegram-Bot-Api-Secret-Token header did not match");
  }
  return bot;
}

// ---- Outbound send (injectable fetch) ----

/**
 * Send one Telegram message via the Bot API. `fetchImpl` is
 * injectable (tests pass a stub that records the payload; no
 * real api.telegram.org call in tests, ever). Without a
 * configured bot -> telegram_not_configured (fail-closed). A
 * non-OK Bot API response -> telegram_send_failed.
 */
export async function sendTelegramMessage(client, orgId, { telegramChatId, text, fetchImpl = null, resolveSecret = null }) {
  const parsed = z.object({
    telegramChatId: z.string().trim().min(1).max(200),
    text: z.string().trim().min(1).max(4096),
  }).parse({ telegramChatId, text });
  const bot = await getTelegramBot(client, orgId);
  if (!bot || bot.status !== "connected") {
    throw telegramError("telegram_not_configured", "no connected Telegram bot is configured for this org");
  }
  const token = await resolveSecretOrThrow(resolveSecret, bot.token_ref);
  const doFetch = fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== "function") {
    throw telegramError("telegram_send_failed", "no fetch implementation is available for the Telegram send");
  }
  const response = await doFetch(`${TELEGRAM_API_BASE}/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: parsed.telegramChatId, text: parsed.text }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.ok === false) {
    throw telegramError(
      "telegram_send_failed",
      `Telegram send failed (HTTP ${response.status}${payload?.description ? `: ${payload.description}` : ""})`,
    );
  }
  return { ok: true, messageId: payload?.result?.message_id ?? null, chatId: parsed.telegramChatId };
}

// ---- Stock truth ----

/**
 * Stock for one product (catalog first) or one supplier product
 * (gated adapter fallback). Catalog: the same available -
 * reserved formula as agentic.mjs liveCatalogRows — a tracked
 * variant is in stock only while available > reserved; an
 * untracked variant has no stock record, so its availability is
 * unknown, never guessed. Supplier: requireCapability
 * ('availability') first; capability_not_verified -> unknown
 * with that named reason; a verified capability calls the
 * gated adapter's getAvailability. No data -> unknown.
 */
export async function checkProductStock(client, orgId, { productId = null, supplierProductId = null, destinationCountry = null } = {}) {
  if (productId) {
    const { rows: variants } = await client.query(
      `SELECT v.id, v.sku,
              COALESCE(ir.available_quantity, 0) AS available_quantity,
              COALESCE(ir.reserved_quantity, 0) AS reserved_quantity,
              (ir.id IS NOT NULL) AS tracked
         FROM product_variants v
         LEFT JOIN inventory_records ir ON ir.variant_id = v.id AND ir.org_id = $1
        WHERE v.product_id = $2`,
      [orgId, productId],
    );
    if (variants.length === 0) {
      return { stockStatus: "unknown", stockSource: null, reason: "stock_no_variants" };
    }
    const tracked = variants.filter((v) => v.tracked);
    if (tracked.length === 0) {
      return { stockStatus: "unknown", stockSource: null, reason: "stock_untracked" };
    }
    const available = tracked.reduce((sum, v) => sum + (v.available_quantity - v.reserved_quantity), 0);
    if (available > 0) {
      return { stockStatus: "in_stock", stockSource: "catalog_inventory", reason: null, availableQuantity: available };
    }
    return { stockStatus: "out_of_stock", stockSource: "catalog_inventory", reason: null, availableQuantity: 0 };
  }
  if (supplierProductId) {
    const { rows: [sp] } = await client.query(
      `SELECT sp.id, sp.supplier_id, sp.supplier_sku, s.adapter, s.org_id
         FROM supplier_products sp JOIN suppliers s ON s.id = sp.supplier_id
        WHERE sp.id = $1 AND s.org_id = $2`,
      [supplierProductId, orgId],
    );
    if (!sp) {
      return { stockStatus: "unknown", stockSource: null, reason: "stock_supplier_product_not_found" };
    }
    try {
      await requireCapability(client, orgId, { supplierId: sp.supplier_id, capability: "availability" });
    } catch (err) {
      if (err.code === "capability_not_verified") {
        return { stockStatus: "unknown", stockSource: null, reason: "capability_not_verified" };
      }
      throw err;
    }
    try {
      const adapter = await createSupplierAdapter(sp.adapter);
      const gated = createGatedSupplierAdapter(client, orgId, { supplierId: sp.supplier_id, adapter });
      const [availability] = await gated.getAvailability({
        variants: [{ providerVariantId: sp.supplier_sku }],
        destinationCountry: destinationCountry ?? undefined,
      });
      if (!availability) {
        return { stockStatus: "unknown", stockSource: null, reason: "stock_supplier_no_availability" };
      }
      return {
        stockStatus: availability.inStock ? "in_stock" : "out_of_stock",
        stockSource: "supplier_adapter",
        reason: null,
        availableQuantity: availability.inStock ? (availability.stock ?? null) : 0,
      };
    } catch (err) {
      return { stockStatus: "unknown", stockSource: null, reason: err.code ?? "stock_supplier_error" };
    }
  }
  return { stockStatus: "unknown", stockSource: null, reason: "stock_no_product" };
}

// ---- Telegram intent parsing (pure, deterministic) ----

const TELEGRAM_HELP_TOKENS = new Set(["help", "madad", "मदद"]);
const TELEGRAM_SUGGEST_TOKENS = new Set(["suggest", "suggestion", "suggestions", "sujhav", "sujhaav", "salah", "सुझाव", "सलाह"]);
const TELEGRAM_NOISE_TOKENS = new Set(["please", "karo", "kar", "do", "mujhe", "the", "a", "an", "ko", "ka", "ki", "ke", "hai", "hain", "kya", "batao", "dikhao"]);

function normalizeTelegramText(text) {
  return String(text ?? "").trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ");
}

function telegramWordSet(normalized) {
  return new Set(normalized.split(/[\s,.;:!?]+/).filter(Boolean));
}

function parseListNames(normalized) {
  // "list A, B and C" / "ye products list karo" / "list karo" —
  // strip the command words, split on commas / and / aur.
  let rest = normalized.replace(/^\/?(list|ye products list|in products ko list|products list)\b/, "");
  rest = rest.replace(/\b(karo|kar do|kar dena|please)\b/g, "").trim();
  if (!rest) return [];
  return rest
    .split(/[,]+|\s+and\s+|\s+aur\s+/)
    .map((part) => part.replace(/^(products?|items?)\s+/, "").trim())
    .filter(Boolean);
}

/**
 * Telegram intent layer. Telegram-specific intents only;
 * anything else returns { intent: "shared" } and the caller
 * delegates the message as-is to postOwnerMessage (the single
 * brain). "list suggestions" is shared, not a product list.
 */
export function parseTelegramIntent(text) {
  const normalized = normalizeTelegramText(text).replace(/^\//, "");
  if (!normalized) return { intent: "shared", matched: null };
  const words = telegramWordSet(normalized);
  if (normalized === "start" || normalized.startsWith("start ")) {
    return { intent: "start", matched: "start" };
  }
  if ([...TELEGRAM_HELP_TOKENS].some((t) => words.has(t))) {
    return { intent: "help", matched: "help" };
  }
  if (normalized.includes("stock report") || normalized.includes("stock ki report") || normalized.includes("stock summary")) {
    return { intent: "stock_report", matched: "stock report" };
  }
  const stockCheckMatch = normalized.match(/^stock\s+check\s+(.+)$/) || normalized.match(/^stock\s+(.+)$/) || normalized.match(/^(.+?)\s+(ka|ki)\s+stock$/) || normalized.match(/^(.+?)\s+ka stock (check|batao|dikhao)$/);
  if (stockCheckMatch) {
    const query = stockCheckMatch[1].trim();
    if (query && !TELEGRAM_NOISE_TOKENS.has(query)) {
      return { intent: "stock_check", matched: "stock check", query };
    }
  }
  if ([...TELEGRAM_SUGGEST_TOKENS].some((t) => words.has(t))) {
    return { intent: "shared", matched: null };
  }
  if (normalized === "list" || normalized.startsWith("list ") || normalized.startsWith("list,") || normalized.includes("list karo") || normalized.includes("list kar do") || normalized.startsWith("ye products list") || normalized.startsWith("in products ko list")) {
    return { intent: "list_products", matched: "list", names: parseListNames(normalized) };
  }
  return { intent: "shared", matched: null };
}

// ---- Listings (drafts + publish) ----

/**
 * Create DRAFT telegram_listings rows: for each product, for
 * EVERY store in the org, for each channel in MV_CHANNELS
 * (web/agent/pos/manual). Products must belong to the org.
 * Idempotent on (org, product, store, channel) — an existing
 * draft is returned as existing, never duplicated.
 */
export async function createListDrafts(client, orgId, { productIds }) {
  const ids = z.array(z.string().uuid()).min(1).parse(productIds);
  const { rows: stores } = await client.query(
    "SELECT id FROM stores WHERE org_id = $1 ORDER BY created_at",
    [orgId],
  );
  if (stores.length === 0) {
    throw telegramError("telegram_no_stores", "this org has no stores to list products in");
  }
  const created = [];
  const existing = [];
  for (const productId of ids) {
    const { rows: [product] } = await client.query(
      `SELECT p.id, p.name FROM products p JOIN stores s ON s.id = p.store_id
        WHERE p.id = $1 AND s.org_id = $2`,
      [productId, orgId],
    );
    if (!product) {
      throw telegramError("telegram_product_not_found", `no such product for this org: ${productId}`);
    }
    for (const store of stores) {
      for (const channel of TELEGRAM_CHANNELS) {
        const { rows: [row] } = await client.query(
          `INSERT INTO telegram_listings (org_id, product_id, store_id, channel)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (org_id, product_id, store_id, channel) DO NOTHING
           RETURNING *`,
          [orgId, productId, store.id, channel],
        );
        if (row) created.push(row);
        else existing.push({ productId, storeId: store.id, channel });
      }
    }
  }
  return { created, existing, createdCount: created.length, existingCount: existing.length };
}

/**
 * Publish draft telegram_listings: flip each listing draft ->
 * published (walkMachine) and its product draft -> active.
 * products has no state trigger, so the product flip is a
 * direct UPDATE + audit row (the design note's accepted
 * fallback). Already-published listings are reported, never
 * re-flipped. This is the publish_telegram_listings executor
 * core — it runs ONLY from executePlan after an approval.
 */
export async function publishTelegramListings(client, orgId, { listingIds, approvalId = null }) {
  const ids = z.array(z.string().uuid()).min(1).parse(listingIds);
  const published = [];
  const alreadyPublished = [];
  const skipped = [];
  for (const listingId of ids) {
    const { rows: [listing] } = await client.query(
      "SELECT * FROM telegram_listings WHERE id = $1 AND org_id = $2",
      [listingId, orgId],
    );
    if (!listing) {
      skipped.push({ listingId, reason: "telegram_listing_not_found" });
      continue;
    }
    if (listing.status === "published") {
      alreadyPublished.push(listingId);
      continue;
    }
    if (listing.status !== "draft") {
      skipped.push({ listingId, reason: `telegram_listing_not_draft:${listing.status}` });
      continue;
    }
    const { rows: [product] } = await client.query(
      "SELECT id, status FROM products WHERE id = $1",
      [listing.product_id],
    );
    let productActivated = false;
    if (product && product.status === "draft") {
      await client.query(
        "UPDATE products SET status = 'active', updated_at = now() WHERE id = $1",
        [product.id],
      );
      productActivated = true;
    }
    await walkMachine(client, "telegram_listings", "telegram_listings", listing.id, "published");
    await client.query(
      "UPDATE telegram_listings SET approval_id = $1, listed_at = now() WHERE id = $2",
      [approvalId, listing.id],
    );
    await client.query(
      `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details)
       VALUES ($1, 'ai_ceo', 'telegram-publish', 'telegram_listings', $2, 'telegram_listing_published', $3::jsonb)`,
      [orgId, listing.id, JSON.stringify({ productId: listing.product_id, storeId: listing.store_id, channel: listing.channel, productActivated, approvalId })],
    );
    published.push({ listingId: listing.id, productId: listing.product_id, storeId: listing.store_id, channel: listing.channel, productActivated });
  }
  return { published, alreadyPublished, skipped, publishedCount: published.length };
}

/**
 * Create the approval-gated publish plan for a set of draft
 * listings: one publish_telegram_listings step, then an
 * ai_approvals row whose summary carries the plan id (so the
 * owner's 'haan' resolves it through the existing flow).
 * Nothing is published here — executePlan does that, after
 * the owner approves.
 */
export async function requestTelegramPublish(client, orgId, { listingIds }) {
  const ids = z.array(z.string().uuid()).min(1).parse(listingIds);
  const plan = await createActionPlan(client, orgId, {
    steps: [{ kind: "publish_telegram_listings", payload: { listingIds: ids } }],
  });
  const approval = await requestApproval(client, orgId, {
    action: "publish_telegram_listings",
    risk: "medium",
    summary: `Publish ${ids.length} Telegram listing(s) (plan ${plan.id}) — flip the listed products draft -> active on every store and channel.`,
  });
  return { plan, approval };
}

// ---- Command answers (telegram-specific intents) ----

async function findProductsForStockCheck(client, orgId, query) {
  const trimmed = query.trim();
  // SKU first: exact (case-insensitive) match on a variant sku
  // or a supplier_products.supplier_sku.
  const { rows: skuProducts } = await client.query(
    `SELECT p.id, p.name, p.status FROM products p
       JOIN stores s ON s.id = p.store_id
       JOIN product_variants v ON v.product_id = p.id
      WHERE s.org_id = $1 AND v.sku ILIKE $2`,
    [orgId, trimmed],
  );
  if (skuProducts.length > 0) {
    return { kind: "sku", products: skuProducts, supplierProducts: [] };
  }
  const { rows: skuSuppliers } = await client.query(
    `SELECT sp.id, sp.supplier_sku, sp.title FROM supplier_products sp
       JOIN suppliers s ON s.id = sp.supplier_id
      WHERE s.org_id = $1 AND sp.supplier_sku ILIKE $2`,
    [orgId, trimmed],
  );
  if (skuSuppliers.length > 0) {
    return { kind: "sku", products: [], supplierProducts: skuSuppliers };
  }
  // Name: ONLY exact case-insensitive name equality counts.
  const { rows: nameProducts } = await client.query(
    `SELECT p.id, p.name, p.status FROM products p
       JOIN stores s ON s.id = p.store_id
      WHERE s.org_id = $1 AND p.name ILIKE $2`,
    [orgId, trimmed],
  );
  return { kind: "name", products: nameProducts, supplierProducts: [] };
}

async function answerStockCheck(client, orgId, query) {
  const found = await findProductsForStockCheck(client, orgId, query);
  if (found.products.length === 0 && found.supplierProducts.length === 0) {
    return { text: `No product or supplier product matched "${query}" — I checked exact SKU and exact name only, and guessed nothing.`, executed: false };
  }
  const lines = [];
  for (const product of found.products) {
    const stock = await checkProductStock(client, orgId, { productId: product.id });
    lines.push(`Stock — ${product.name} (${product.status}): ${stock.stockStatus}${stock.stockSource ? ` (${stock.stockSource})` : ""}${stock.reason ? ` — ${stock.reason}` : ""}.`);
  }
  for (const sp of found.supplierProducts) {
    const stock = await checkProductStock(client, orgId, { supplierProductId: sp.id });
    lines.push(`Stock — ${sp.title} (supplier SKU ${sp.supplier_sku}): ${stock.stockStatus}${stock.stockSource ? ` (${stock.stockSource})` : ""}${stock.reason ? ` — ${stock.reason}` : ""}.`);
  }
  return { text: lines.join("\n"), executed: false };
}

async function answerStockReport(client, orgId) {
  const { rows: products } = await client.query(
    `SELECT p.id, p.name, p.status FROM products p
       JOIN stores s ON s.id = p.store_id
      WHERE s.org_id = $1 ORDER BY p.name LIMIT 50`,
    [orgId],
  );
  if (products.length === 0) {
    return { text: "Stock report: no products in this org yet.", executed: false };
  }
  const lines = ["Stock report:"];
  for (const product of products) {
    const stock = await checkProductStock(client, orgId, { productId: product.id });
    lines.push(`- ${product.name} (${product.status}): ${stock.stockStatus}${stock.stockSource ? ` (${stock.stockSource})` : ""}${stock.reason ? ` — ${stock.reason}` : ""}`);
  }
  return { text: lines.join("\n"), executed: false };
}

async function answerListProducts(client, orgId, names) {
  let productIds = [];
  let unresolved = [];
  if (names.length > 0) {
    for (const name of names) {
      const { rows: [product] } = await client.query(
        `SELECT p.id FROM products p JOIN stores s ON s.id = p.store_id
          WHERE s.org_id = $1 AND p.name ILIKE $2 ORDER BY p.created_at LIMIT 1`,
        [orgId, name],
      );
      if (product) productIds.push(product.id);
      else unresolved.push(name);
    }
  } else {
    // "ye products list karo" with no names: the products just
    // announced in monitored channels (matched mentions from the
    // last 7 days). Nothing else is ever invented as "these".
    const { rows } = await client.query(
      `SELECT DISTINCT matched_product_id AS id FROM telegram_product_mentions
        WHERE org_id = $1 AND matched_product_id IS NOT NULL AND created_at >= now() - interval '7 days'`,
      [orgId],
    );
    productIds = rows.map((r) => r.id);
    if (productIds.length === 0) {
      return {
        text: "Which products should I list? Name them — e.g. 'list Red Tee, Blue Mug' — or announce them in a monitored channel first and then say 'ye products list karo'.",
        executed: false,
      };
    }
  }
  if (productIds.length === 0) {
    return {
      text: `I could not find these products: ${unresolved.join(", ")}. I match exact names only — check the spelling and try again. Nothing was listed.`,
      executed: false,
    };
  }
  const drafts = await createListDrafts(client, orgId, { productIds });
  // Publish-plan the fresh drafts; if every listing already
  // existed as a draft, plan the existing drafts instead — the
  // owner still approves before anything goes live.
  let listingIds = drafts.created.map((l) => l.id);
  if (listingIds.length === 0) {
    const { rows } = await client.query(
      `SELECT id FROM telegram_listings WHERE org_id = $1 AND product_id = ANY($2::uuid[]) AND status = 'draft'`,
      [orgId, productIds],
    );
    listingIds = rows.map((r) => r.id);
  }
  if (listingIds.length === 0) {
    return {
      text: `Those products already have published listings — there is nothing new to draft or publish.`,
      executed: false,
    };
  }
  const { plan, approval } = await requestTelegramPublish(client, orgId, { listingIds });
  const lines = [
    `Drafts created: ${drafts.createdCount} listing(s) across ${TELEGRAM_CHANNELS.length} channels per store (${drafts.existingCount} already existed as drafts).`,
  ];
  if (unresolved.length > 0) lines.push(`Not found (exact name only): ${unresolved.join(", ")}.`);
  lines.push(`Say 'haan' to publish them (approval ${approval.id}, plan ${plan.id}) or 'nahi' to reject. Nothing is live until you approve.`);
  return { text: lines.join("\n"), executed: true, approvalId: approval.id, actionPlanId: plan.id };
}

function answerTelegramHelp() {
  return [
    "Telegram commands:",
    "- stock check <name or SKU> — stock from real inventory only",
    "- stock report — stock for every product",
    "- list <names> — draft listings across all stores and channels (needs your 'haan' to publish)",
    "- ye products list karo — list the products just announced in a monitored channel",
    "- today's status, suggestions, look up an order / store / product — ask as in the owner chat",
    "- haan / nahi — approve or reject a pending approval",
  ].join("\n");
}

function answerTelegramStart(bot) {
  return [
    `Hello — this bot is bound to your owner chat${bot?.username ? ` (@${bot.username})` : ""}.`,
    answerTelegramHelp(),
  ].join("\n");
}

const TELEGRAM_NON_OWNER_REFUSAL =
  "This bot only takes commands from the owner's bound chat. If this is the owner's chat, bind it with /start from the owner's Telegram account — nothing was executed.";

// ---- Webhook intake: handle one Telegram update ----

/**
 * Handle one Telegram message update (the webhook intake; the
 * poll job reuses it). Verifies nothing here — the caller
 * (router) verifies the webhook secret first via
 * resolveTelegramWebhook. Flow:
 *  1. No bot -> telegram_not_configured (fail-closed).
 *  2. Dedupe on update_id -> already_seen, nothing re-runs.
 *  3. Unbound chat: /start binds it (first /start wins);
 *     anything else gets the polite refusal, nothing executes.
 *  4. Bound chat: telegram-specific intents run here; shared
 *     intents delegate to postOwnerMessage (single brain).
 *  5. Every reply is recorded in telegram_commands.reply.
 */
export async function handleTelegramUpdate(client, orgId, update, { fetchImpl = null, resolveSecret = null } = {}) {
  const bot = await getTelegramBot(client, orgId);
  if (!bot) {
    throw telegramError("telegram_not_configured", "no Telegram bot is configured for this org");
  }
  const updateId = update?.update_id;
  if (typeof updateId !== "number") {
    throw telegramError("telegram_update_invalid", "a Telegram update needs a numeric update_id");
  }
  const message = update?.message ?? null;
  if (!message || typeof message.text !== "string") {
    return { handled: false, updateId, reason: "telegram_update_not_a_text_message" };
  }
  const telegramChatId = String(message.chat?.id ?? "");
  const text = message.text.trim();
  if (!telegramChatId || !text) {
    return { handled: false, updateId, reason: "telegram_update_invalid" };
  }
  const parsed = parseTelegramIntent(text);
  const intent = parsed.intent === "shared" ? null : parsed.intent;
  // Dedupe first: the audit row is the dedupe key.
  const { rows: [commandRow] } = await client.query(
    `INSERT INTO telegram_commands (org_id, chat_id, update_id, command, intent)
     VALUES ($1, NULL, $2, $3, $4)
     ON CONFLICT (org_id, update_id) DO NOTHING
     RETURNING *`,
    [orgId, updateId, text.slice(0, 1000), intent ?? "shared"],
  );
  if (!commandRow) {
    return { handled: false, updateId, alreadySeen: true, reason: "telegram_update_already_seen" };
  }

  const chat = await loadActiveChat(client, orgId, telegramChatId);
  let replyText;
  let executed = false;
  let approvalId = null;
  let actionPlanId = null;

  const recordReply = async (chatIdForRow) => {
    await client.query(
      "UPDATE telegram_commands SET chat_id = $1, reply = $2, executed = $3, approval_id = $4, action_plan_id = $5 WHERE id = $6",
      [chatIdForRow, replyText, executed, approvalId, actionPlanId, commandRow.id],
    );
  };

  if (!chat) {
    if (parsed.intent === "start") {
      let bound;
      try {
        bound = await bindTelegramChat(client, orgId, {
          telegramChatId,
          boundBy: message.from?.username ? `@${message.from.username}` : null,
        });
      } catch (err) {
        if (err.code !== "telegram_chat_already_bound") throw err;
        replyText = "This bot is already bound to another chat for this org, so it cannot bind to this one. Nothing was executed.";
        await sendTelegramMessage(client, orgId, { telegramChatId, text: replyText, fetchImpl, resolveSecret });
        await recordReply(null);
        return { handled: true, updateId, commandId: commandRow.id, intent: "start", reply: replyText, executed: false, refused: true, reason: "telegram_chat_already_bound" };
      }
      replyText = answerTelegramStart(bot);
      await sendTelegramMessage(client, orgId, { telegramChatId, text: replyText, fetchImpl, resolveSecret });
      await recordReply(bound.id);
      return { handled: true, updateId, commandId: commandRow.id, intent: "start", reply: replyText, executed: false, boundChatId: bound.id };
    }
    replyText = TELEGRAM_NON_OWNER_REFUSAL;
    await sendTelegramMessage(client, orgId, { telegramChatId, text: replyText, fetchImpl, resolveSecret });
    await recordReply(null);
    return { handled: true, updateId, commandId: commandRow.id, intent: intent ?? "shared", reply: replyText, executed: false, refused: true, reason: "telegram_chat_not_bound" };
  }

  // Bound owner chat.
  if (parsed.intent === "start") {
    replyText = answerTelegramStart(bot);
  } else if (parsed.intent === "help") {
    replyText = answerTelegramHelp();
  } else if (parsed.intent === "stock_check") {
    const answer = await answerStockCheck(client, orgId, parsed.query);
    replyText = answer.text;
    executed = answer.executed;
  } else if (parsed.intent === "stock_report") {
    const answer = await answerStockReport(client, orgId);
    replyText = answer.text;
    executed = answer.executed;
  } else if (parsed.intent === "list_products") {
    const answer = await answerListProducts(client, orgId, parsed.names ?? []);
    replyText = answer.text;
    executed = answer.executed;
    approvalId = answer.approvalId ?? null;
    actionPlanId = answer.actionPlanId ?? null;
  } else {
    // Shared intent: the single brain answers (and approves /
    // rejects through the existing approval flow).
    const result = await postOwnerMessage(client, orgId, chat.conversation_id, text);
    replyText = result.aiMessage.text;
    approvalId = result.aiMessage.approvalId ?? null;
    actionPlanId = result.aiMessage.actionPlanId ?? null;
    // postOwnerMessage returns no `executed` boolean (0071
    // integration item): derive it from the reply prefix +
    // actionPlanId presence.
    executed = replyText.startsWith("Done — plan") && Boolean(actionPlanId);
  }

  await sendTelegramMessage(client, orgId, { telegramChatId, text: replyText, fetchImpl, resolveSecret });
  await recordReply(chat.id);
  return { handled: true, updateId, commandId: commandRow.id, intent: intent ?? "shared", reply: replyText, executed, approvalId, actionPlanId };
}

// ---- Poll job ----

/**
 * telegram_update_poll: long-poll getUpdates ONLY when no
 * webhook is configured (webhook_secret_ref set -> skip with
 * reason telegram_poll_skipped_webhook_configured). No bot or
 * no resolvable token -> fail-closed skip, the job never fails
 * the run. Offset lives in telegram_bots.last_update_id. Each
 * update runs under a SAVEPOINT so one bad update cannot fail
 * the poll.
 */
export async function runTelegramUpdatePoll(client, orgId, { fetchImpl = null, resolveSecret = null } = {}) {
  const bot = await getTelegramBot(client, orgId);
  if (!bot) {
    return { skipped: true, reason: "telegram_not_configured", processed: 0 };
  }
  if (bot.webhook_secret_ref) {
    return { skipped: true, reason: "telegram_poll_skipped_webhook_configured", processed: 0 };
  }
  let token;
  try {
    token = await resolveSecretOrThrow(resolveSecret, bot.token_ref);
  } catch (err) {
    return { skipped: true, reason: err.code ?? "telegram_vault_unresolvable", processed: 0 };
  }
  const doFetch = fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== "function") {
    return { skipped: true, reason: "telegram_poll_no_fetch", processed: 0 };
  }
  // pg returns BIGINT as a string: coerce before arithmetic,
  // or "100" + 1 becomes "1001" and the poll re-reads old updates.
  const lastId = bot.last_update_id === null || bot.last_update_id === undefined
    ? null
    : Number(bot.last_update_id);
  const offset = lastId === null ? 0 : lastId + 1;
  const response = await doFetch(
    `${TELEGRAM_API_BASE}/bot${token}/getUpdates?offset=${offset}&timeout=0`,
    { method: "GET" },
  );
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.ok === false) {
    return { skipped: true, reason: "telegram_poll_failed", processed: 0, httpStatus: response.status };
  }
  const updates = Array.isArray(payload?.result) ? payload.result : [];
  let processed = 0;
  let maxUpdateId = lastId;
  for (const update of updates) {
    await client.query("SAVEPOINT telegram_update_poll");
    try {
      await handleTelegramUpdate(client, orgId, update, { fetchImpl, resolveSecret });
      processed += 1;
      await client.query("RELEASE SAVEPOINT telegram_update_poll");
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT telegram_update_poll");
      await client.query("RELEASE SAVEPOINT telegram_update_poll");
      // One bad update never fails the poll; the next poll
      // re-reads it from the same offset (offset only advances
      // past updates that were handled).
      continue;
    }
    if (typeof update?.update_id === "number" && (maxUpdateId === null || update.update_id > maxUpdateId)) {
      maxUpdateId = update.update_id;
    }
  }
  if (maxUpdateId !== bot.last_update_id) {
    await client.query("UPDATE telegram_bots SET last_update_id = $1, updated_at = now() WHERE id = $2", [maxUpdateId, bot.id]);
  }
  return { skipped: false, processed, lastUpdateId: maxUpdateId };
}

// ---- Read helpers (admin/API surface) ----

/** Telegram command audit rows for the org, newest first. */
export async function listTelegramCommands(client, orgId, { limit = 50, offset = 0 } = {}) {
  const { rows } = await client.query(
    `SELECT id, org_id, chat_id, update_id, command, intent, reply, executed, approval_id, action_plan_id, created_at
       FROM telegram_commands WHERE org_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
    [orgId, limit, offset],
  );
  return rows;
}

/** Telegram listings for the org, newest first. */
export async function listTelegramListings(client, orgId, { productId = null, status = null, limit = 50, offset = 0 } = {}) {
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (productId) { params.push(productId); conditions.push(`product_id = $${params.length}`); }
  if (status) { params.push(status); conditions.push(`status = $${params.length}`); }
  params.push(limit);
  const limitParam = params.length;
  params.push(offset);
  const { rows } = await client.query(
    `SELECT id, org_id, product_id, store_id, channel, status, approval_id, listed_at, created_at, updated_at
       FROM telegram_listings WHERE ${conditions.join(" AND ")}
      ORDER BY created_at DESC LIMIT $${limitParam} OFFSET $${params.length}`,
    params,
  );
  return rows;
}
