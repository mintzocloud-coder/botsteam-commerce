// @botsteam-commerce/commerce-core — Wave 0075: Telegram Channel
// Monitoring (channel post ingest + mention parser + import drafts).
//
// A bot reads channel posts ONLY when added as admin of that
// channel (platform fact). A post arriving for a channel with no
// telegram_monitored_channels row auto-creates a 'not_added' row
// so the owner can add it from admin — it is never monitored
// until status='active'. No userbot: no MTProto user-account
// session. Third-party channels the bot is not added to CANNOT
// be monitored — platform limit, recorded as such.
//
// Parser (deterministic, no ML): a channel post is split into
// lines/bullets. A line is a candidate mention if it contains a
// price pattern (₹|Rs.?|$ + number) OR an SKU pattern
// ([A-Z0-9][A-Z0-9-]{3,}) OR is a short standalone line
// (<= 120 chars). parsed_name = line text trimmed (max 200
// chars); parsed_sku = first SKU-pattern token or NULL;
// parsed_price_minor = integer minor units from the price token
// + parsed_currency from the symbol (₹->INR, $->USD, Rs->INR;
// ambiguous -> NULL currency, never guessed).
//
// Matching is conservative: SKU = exact match on
// supplier_products.supplier_sku or a product variant sku;
// name = exact case-insensitive name equality ONLY. Anything
// else -> match_kind 'none', never invented.
//
// Stock truth: ONLY catalog inventory (available - reserved,
// via checkProductStock in telegram.mjs) or the gated supplier
// adapter. A launch post is a LEAD, never a stock fact. No data
// -> stock_status 'unknown', never guessed.
//
// One mention row per (org, channel, message): the migration's
// UNIQUE(org_id, channel_id, message_id) allows a single row per
// message, so a multi-line post contributes its FIRST candidate
// line as the parsed mention, with the full post text kept in
// raw_text.
//
// Import drafts: a mention names no supplier and
// supplier_products has no draft state, so an import draft is a
// DRAFT catalog product (products.status='draft') on an
// owner-chosen store (storeId param, required), linked to the
// mention via matched_product_id (match_kind stays 'none' — the
// kind records that no match was found; the id records the draft
// created from it). Never auto-listed (draft != active), never
// auto-ordered; going live needs the publish approval flow.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT (the caller owns the transaction); errors are Error
// objects with a `.code` property. Money is always integer minor
// units.

import { z } from "zod";
import { walkMachine, requestApproval } from "./ai-manager.mjs";
import { checkProductStock } from "./telegram.mjs";

function monitorError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const PRICE_RE = /(₹|Rs\.?|\$)\s*([\d,]+(?:\.\d{1,2})?)/;
const SKU_TOKEN_RE = /\b[A-Z0-9][A-Z0-9-]{3,}\b/;
const CANDIDATE_MAX_CHARS = 120;
const PARSED_NAME_MAX = 200;

function parsePriceToken(line) {
  const match = line.match(PRICE_RE);
  if (!match) return { parsedPriceMinor: null, parsedCurrency: null };
  const symbol = match[1];
  const amount = Number.parseFloat(match[2].replace(/,/g, ""));
  if (!Number.isFinite(amount) || amount < 0) return { parsedPriceMinor: null, parsedCurrency: null };
  const currency = symbol === "$" ? "USD" : "INR";
  return { parsedPriceMinor: Math.round(amount * 100), parsedCurrency: currency };
}

function parseSkuToken(line) {
  const match = line.match(SKU_TOKEN_RE);
  return match ? match[0] : null;
}

function isCandidateLine(line) {
  if (PRICE_RE.test(line)) return true;
  if (SKU_TOKEN_RE.test(line)) return true;
  if (line.length > 0 && line.length <= CANDIDATE_MAX_CHARS) return true;
  return false;
}

/**
 * Parse one channel post into its candidate mentions (one per
 * candidate line). Pure and deterministic. Each entry carries
 * the raw line plus parsed_name / parsed_sku /
 * parsed_price_minor / parsed_currency.
 */
export function parseChannelPost(text) {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .flatMap((line) => line.split(/•|\u2022/).map((part) => part.trim()))
    .map((line) => line.replace(/^[-*\s]+/, "").trim())
    .filter((line) => line.length > 0);
  const mentions = [];
  for (const line of lines) {
    if (!isCandidateLine(line)) continue;
    const { parsedPriceMinor, parsedCurrency } = parsePriceToken(line);
    mentions.push({
      rawLine: line,
      parsedName: line.slice(0, PARSED_NAME_MAX),
      parsedSku: parseSkuToken(line),
      parsedPriceMinor,
      parsedCurrency,
    });
  }
  return mentions;
}

/**
 * Conservative match for one parsed mention. SKU first (exact
 * match on supplier_products.supplier_sku or a product variant
 * sku, case-insensitive, no wildcards), then name (exact
 * case-insensitive name equality only). Anything else -> none.
 */
export async function matchMention(client, orgId, { parsedName = null, parsedSku = null } = {}) {
  if (parsedSku) {
    const { rows: [sp] } = await client.query(
      `SELECT sp.id, sp.supplier_id FROM supplier_products sp
         JOIN suppliers s ON s.id = sp.supplier_id
        WHERE s.org_id = $1 AND sp.supplier_sku ILIKE $2
        ORDER BY sp.created_at LIMIT 1`,
      [orgId, parsedSku],
    );
    if (sp) {
      return { matchKind: "sku", matchConfidence: 1, matchedProductId: null, matchedSupplierProductId: sp.id };
    }
    const { rows: [variant] } = await client.query(
      `SELECT v.product_id FROM product_variants v
         JOIN products p ON p.id = v.product_id
         JOIN stores s ON s.id = p.store_id
        WHERE s.org_id = $1 AND v.sku ILIKE $2
        ORDER BY v.created_at LIMIT 1`,
      [orgId, parsedSku],
    );
    if (variant) {
      return { matchKind: "sku", matchConfidence: 1, matchedProductId: variant.product_id, matchedSupplierProductId: null };
    }
  }
  if (parsedName) {
    const { rows: [product] } = await client.query(
      `SELECT p.id FROM products p JOIN stores s ON s.id = p.store_id
        WHERE s.org_id = $1 AND p.name ILIKE $2
        ORDER BY p.created_at LIMIT 1`,
      [orgId, parsedName],
    );
    if (product) {
      return { matchKind: "name", matchConfidence: 1, matchedProductId: product.id, matchedSupplierProductId: null };
    }
  }
  return { matchKind: "none", matchConfidence: null, matchedProductId: null, matchedSupplierProductId: null };
}

// ---- Monitored channels ----

/**
 * Ensure a monitored-channel row exists (admin adds the bot to
 * the channel, then marks it active). A fresh row is
 * 'not_added'; an existing row walks not_added -> active (or
 * disabled -> active). The bot must be admin of the channel
 * before it can be active — this function records the owner's
 * claim, it cannot verify Telegram-side admin status.
 */
export async function ensureMonitoredChannel(client, orgId, { channelId, title = null, active = true }) {
  const parsed = z.object({
    channelId: z.string().trim().min(1).max(200),
    title: z.string().trim().max(200).nullable().optional(),
    active: z.boolean().default(true),
  }).parse({ channelId, title, active });
  const { rows: [existing] } = await client.query(
    "SELECT * FROM telegram_monitored_channels WHERE org_id = $1 AND channel_id = $2",
    [orgId, parsed.channelId],
  );
  if (existing) {
    const { rows: [updated] } = await client.query(
      "UPDATE telegram_monitored_channels SET title = COALESCE($1, title), updated_at = now() WHERE id = $2 RETURNING *",
      [parsed.title, existing.id],
    );
    if (parsed.active && updated.status !== "active") {
      await walkMachine(client, "telegram_monitored_channels", "telegram_monitored_channels", updated.id, "active");
      await client.query("UPDATE telegram_monitored_channels SET added_at = COALESCE(added_at, now()) WHERE id = $1", [updated.id]);
      const { rows: [walked] } = await client.query("SELECT * FROM telegram_monitored_channels WHERE id = $1", [updated.id]);
      return walked;
    }
    return updated;
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO telegram_monitored_channels (org_id, channel_id, title, status, added_at)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [orgId, parsed.channelId, parsed.title, parsed.active ? "active" : "not_added", parsed.active ? new Date().toISOString() : null],
  );
  return row;
}

/** Disable one monitored channel (active -> disabled). */
export async function disableMonitoredChannel(client, orgId, channelRowId) {
  const { rows: [channel] } = await client.query(
    "SELECT * FROM telegram_monitored_channels WHERE id = $1 AND org_id = $2",
    [channelRowId, orgId],
  );
  if (!channel) throw monitorError("telegram_channel_not_found", "no such monitored channel for this org");
  if (channel.status === "disabled") return channel;
  await walkMachine(client, "telegram_monitored_channels", "telegram_monitored_channels", channel.id, "disabled");
  const { rows: [walked] } = await client.query("SELECT * FROM telegram_monitored_channels WHERE id = $1", [channel.id]);
  return walked;
}

// ---- Ingest ----

/**
 * Ingest one channel post. Unknown channel -> auto-create a
 * 'not_added' row and return without monitoring (reason
 * telegram_channel_not_added). A row that is not 'active' is
 * likewise never monitored (reason telegram_channel_<status>).
 * An active channel: parse the post, match the first candidate
 * line, check stock from real rows only, and store one mention
 * row (dedupe on (org, channel, message_id) — a re-delivered
 * post returns already_seen and stores nothing twice).
 */
export async function ingestChannelPost(client, orgId, { channelId, channelTitle = null, messageId, text }) {
  const parsed = z.object({
    channelId: z.string().trim().min(1).max(200),
    channelTitle: z.string().trim().max(200).nullable().optional(),
    messageId: z.number().int(),
    text: z.string().max(10000),
  }).parse({ channelId, channelTitle, messageId, text });
  let { rows: [channel] } = await client.query(
    "SELECT * FROM telegram_monitored_channels WHERE org_id = $1 AND channel_id = $2",
    [orgId, parsed.channelId],
  );
  if (!channel) {
    const { rows: [created] } = await client.query(
      `INSERT INTO telegram_monitored_channels (org_id, channel_id, title, status)
       VALUES ($1, $2, $3, 'not_added') RETURNING *`,
      [orgId, parsed.channelId, parsed.channelTitle],
    );
    return { monitored: false, reason: "telegram_channel_not_added", channel: created, mention: null };
  }
  if (channel.status !== "active") {
    return { monitored: false, reason: `telegram_channel_${channel.status}`, channel, mention: null };
  }
  const candidates = parseChannelPost(parsed.text);
  if (candidates.length === 0) {
    return { monitored: true, reason: "telegram_post_no_candidate_lines", channel, mention: null, candidates: 0 };
  }
  const first = candidates[0];
  const match = await matchMention(client, orgId, { parsedName: first.parsedName, parsedSku: first.parsedSku });
  const stock = await checkProductStock(client, orgId, {
    productId: match.matchedProductId,
    supplierProductId: match.matchedSupplierProductId,
  });
  const { rows: [mention] } = await client.query(
    `INSERT INTO telegram_product_mentions
       (org_id, channel_id, message_id, raw_text, parsed_name, parsed_sku,
        parsed_price_minor, parsed_currency, matched_product_id,
        matched_supplier_product_id, match_kind, match_confidence,
        stock_status, stock_checked_at, stock_source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now(), $14)
     ON CONFLICT (org_id, channel_id, message_id) DO NOTHING
     RETURNING *`,
    [
      orgId, channel.id, parsed.messageId, parsed.text.slice(0, 10000),
      first.parsedName, first.parsedSku, first.parsedPriceMinor, first.parsedCurrency,
      match.matchedProductId, match.matchedSupplierProductId, match.matchKind,
      match.matchConfidence, stock.stockStatus, stock.stockSource,
    ],
  );
  if (!mention) {
    return { monitored: true, reason: "telegram_mention_already_seen", channel, mention: null, alreadySeen: true, candidates: candidates.length };
  }
  return {
    monitored: true,
    reason: null,
    channel,
    mention,
    match,
    stock: { stockStatus: stock.stockStatus, stockSource: stock.stockSource, reason: stock.reason ?? null },
    candidates: candidates.length,
  };
}

// ---- Import drafts ----

function slugify(text) {
  const slug = String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return slug || "telegram-import";
}

/**
 * Create a DRAFT catalog product from a mention, on the
 * owner-chosen store (storeId required). The product is
 * status='draft' — never auto-listed, never auto-ordered. A
 * variant is created ONLY when the mention parsed both a SKU
 * and a price (both real parsed data); otherwise the product
 * has no variant yet. The draft is linked to the mention via
 * matched_product_id (match_kind stays 'none' — the kind
 * records that no match was found; the id records the draft
 * created from it). Going live still needs the publish
 * approval flow.
 */
export async function createImportDraft(client, orgId, { mentionId, storeId }) {
  const parsed = z.object({
    mentionId: z.string().uuid(),
    storeId: z.string().uuid(),
  }).parse({ mentionId, storeId });
  const { rows: [store] } = await client.query(
    "SELECT id, brand_id, name FROM stores WHERE id = $1 AND org_id = $2",
    [parsed.storeId, orgId],
  );
  if (!store) throw monitorError("telegram_store_not_found", "no such store for this org");
  const { rows: [mention] } = await client.query(
    "SELECT * FROM telegram_product_mentions WHERE id = $1 AND org_id = $2",
    [parsed.mentionId, orgId],
  );
  if (!mention) throw monitorError("telegram_mention_not_found", "no such product mention for this org");
  if (!mention.parsed_name) {
    throw monitorError("telegram_mention_no_name", "this mention parsed no product name to import");
  }
  if (mention.matched_product_id) {
    // A matched_product_id alone does NOT mean "already imported":
    // ingest matching also sets it (e.g. a second mention of the
    // same name matches the first import's draft product, and that
    // mention must still be importable as its own draft). The
    // import's own footprint is its approval row.
    const { rows: [priorApproval] } = await client.query(
      "SELECT id FROM ai_approvals WHERE org_id = $1 AND action = $2",
      [orgId, `telegram_import_draft:${mention.id}`],
    );
    if (priorApproval) {
      throw monitorError("telegram_mention_already_imported", "that mention was already imported as a draft product");
    }
  }
  const name = mention.parsed_name.slice(0, 200);
  const baseSlug = slugify(mention.parsed_name);
  let slug = baseSlug;
  let suffix = 2;
  for (;;) {
    const { rows: [clash] } = await client.query(
      "SELECT id FROM products WHERE store_id = $1 AND slug = $2",
      [store.id, slug],
    );
    if (!clash) break;
    slug = `${baseSlug}-${suffix}`;
    suffix += 1;
  }
  const { rows: [product] } = await client.query(
    `INSERT INTO products (store_id, brand_id, slug, name, status)
     VALUES ($1, $2, $3, $4, 'draft') RETURNING *`,
    [store.id, store.brand_id ?? null, slug, name],
  );
  let variant = null;
  if (mention.parsed_sku && mention.parsed_price_minor !== null && mention.parsed_currency) {
    const { rows: [created] } = await client.query(
      `INSERT INTO product_variants (product_id, sku, price_minor, currency, status)
       VALUES ($1, $2, $3, $4, 'draft') RETURNING *`,
      [product.id, mention.parsed_sku, mention.parsed_price_minor, mention.parsed_currency],
    );
    variant = created;
  }
  await client.query(
    "UPDATE telegram_product_mentions SET matched_product_id = $1 WHERE id = $2",
    [product.id, mention.id],
  );
  const { rows: [updated] } = await client.query(
    "SELECT * FROM telegram_product_mentions WHERE id = $1",
    [mention.id],
  );
  // Approval-gated (wave brief): the draft exists, but it stays
  // draft until the owner reviews it — the pending approval is
  // the review gate, and publishing needs its own separate
  // approval through the publish flow.
  const { rows: [channel] } = await client.query(
    "SELECT channel_id FROM telegram_monitored_channels WHERE id = $1",
    [mention.channel_id],
  );
  const approval = await requestApproval(client, orgId, {
    action: `telegram_import_draft:${mention.id}`,
    risk: "medium",
    summary: `Draft product "${name}" imported from a Telegram mention in channel ${channel?.channel_id ?? "unknown"} on store ${store.name} — draft only; publishing it needs a separate approval.`,
  });
  return { product, variant, mention: updated, approval };
}

// ---- Read helpers ----

/** Product mentions for the org, newest first. */
export async function listTelegramMentions(client, orgId, { channelRowId = null, limit = 50, offset = 0 } = {}) {
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (channelRowId) { params.push(channelRowId); conditions.push(`channel_id = $${params.length}`); }
  params.push(limit);
  const limitParam = params.length;
  params.push(offset);
  const { rows } = await client.query(
    `SELECT id, org_id, channel_id, message_id, raw_text, parsed_name, parsed_sku,
            parsed_price_minor, parsed_currency, matched_product_id,
            matched_supplier_product_id, match_kind, match_confidence,
            stock_status, stock_checked_at, stock_source, created_at
       FROM telegram_product_mentions WHERE ${conditions.join(" AND ")}
      ORDER BY created_at DESC LIMIT $${limitParam} OFFSET $${params.length}`,
    params,
  );
  return rows;
}

/** Monitored channels for the org. */
export async function listTelegramChannels(client, orgId) {
  const { rows } = await client.query(
    "SELECT * FROM telegram_monitored_channels WHERE org_id = $1 ORDER BY created_at",
    [orgId],
  );
  return rows;
}
