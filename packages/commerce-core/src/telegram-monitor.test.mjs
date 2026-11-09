// @botsteam-commerce/commerce-core — Telegram Channel Monitoring tests (Wave 0075).
// Real-Postgres tests. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=<redacted>
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  parseChannelPost,
  matchMention,
  ingestChannelPost,
  createImportDraft,
  ensureMonitoredChannel,
  disableMonitoredChannel,
  listTelegramMentions,
  listTelegramChannels,
} from "./telegram-monitor.mjs";
import { registerSupplier } from "./supplier-capabilities.mjs";

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function seedOrg(orgId, slug) {
  return asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { store, brand };
  });
}

async function seedProduct(orgId, store, brand, { slug, name, sku, priceMinor = 1999, status = "active", available = null, reserved = 0 }) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, $5) RETURNING id",
      [store.id, brand.id, slug, name, status],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
      [product.id, sku, priceMinor],
    );
    if (available !== null) {
      await c.query(
        "INSERT INTO inventory_records (org_id, variant_id, available_quantity, reserved_quantity) VALUES ($1, $2, $3, $4)",
        [orgId, variant.id, available, reserved],
      );
    }
    return { product, variant };
  });
}

async function countRows(table, orgId) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]);
    return row.n;
  });
}

test("telegram-monitor: parser extracts price, currency and SKU deterministically; long lines without a signal are not candidates", { skip: !hasDb && skipReason }, async () => {
  const parsed = parseChannelPost("New launch!\n• Red Tee ₹1,299\n• Blue Mug $12.50\n• Rs. 499 sticker pack");
  assert.equal(parsed.length, 4, "the short 'New launch!' line is a candidate too (<= 120 chars)");
  assert.deepEqual(
    parsed.map((p) => [p.parsedName, p.parsedSku, p.parsedPriceMinor, p.parsedCurrency]),
    [
      ["New launch!", null, null, null],
      ["Red Tee ₹1,299", null, 129900, "INR"],
      ["Blue Mug $12.50", null, 1250, "USD"],
      ["Rs. 499 sticker pack", null, 49900, "INR"],
    ],
  );
  const withSku = parseChannelPost("RED-TEE-001 ₹1,299");
  assert.equal(withSku.length, 1);
  assert.equal(withSku[0].parsedSku, "RED-TEE-001");
  assert.equal(withSku[0].parsedPriceMinor, 129900);
  assert.equal(withSku[0].parsedCurrency, "INR");

  // A long line with no price and no SKU token is not a mention.
  const longLine = `This is a very long announcement paragraph about our upcoming festive season sale event with lots of details and no price or sku anywhere in it at all`;
  assert.equal(parseChannelPost(longLine).length, 0);
  // parsed_name is capped at 200 chars.
  const longCandidate = `A ${"x".repeat(300)} ₹99`;
  assert.equal(parseChannelPost(longCandidate)[0].parsedName.length, 200);
  assert.equal(parseChannelPost("").length, 0);
});

test("telegram-monitor: matching is conservative — exact SKU, exact name, nothing else", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedOrg(orgId, "tg-match");
  const red = await seedProduct(orgId, store, brand, { slug: "red-tee", name: "Red Tee", sku: "RED-TEE-001", available: 5 });
  const { supplierProduct } = await asOrg(ctx.app, orgId, async (c) => {
    const supplier = await registerSupplier(c, orgId, { name: "Test Supplier", adapter: "test" });
    const { rows: [sp] } = await c.query(
      "INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id",
      [supplier.id, "TEST-TEE-001-S", "[TEST] Test T-Shirt"],
    );
    return { supplierProduct: sp };
  });

  // Exact variant SKU (case-insensitive) matches the product.
  const byVariantSku = await asOrg(ctx.app, orgId, (c) => matchMention(c, orgId, { parsedName: "something else", parsedSku: "red-tee-001" }));
  assert.equal(byVariantSku.matchKind, "sku");
  assert.equal(byVariantSku.matchedProductId, red.product.id);
  assert.equal(byVariantSku.matchConfidence, 1);

  // Exact supplier SKU matches the supplier product.
  const bySupplierSku = await asOrg(ctx.app, orgId, (c) => matchMention(c, orgId, { parsedName: "whatever", parsedSku: "TEST-TEE-001-S" }));
  assert.equal(bySupplierSku.matchKind, "sku");
  assert.equal(bySupplierSku.matchedSupplierProductId, supplierProduct.id);
  assert.equal(bySupplierSku.matchedProductId, null);

  // Exact name (case-insensitive) matches.
  const byName = await asOrg(ctx.app, orgId, (c) => matchMention(c, orgId, { parsedName: "red tee", parsedSku: null }));
  assert.equal(byName.matchKind, "name");
  assert.equal(byName.matchedProductId, red.product.id);

  // Near-names, partial names and unknown SKUs never match.
  const near = await asOrg(ctx.app, orgId, (c) => matchMention(c, orgId, { parsedName: "Red Tees", parsedSku: null }));
  assert.equal(near.matchKind, "none");
  const partial = await asOrg(ctx.app, orgId, (c) => matchMention(c, orgId, { parsedName: "Red", parsedSku: null }));
  assert.equal(partial.matchKind, "none");
  // An unknown SKU falls through to the name check: SKU first,
  // then name — the design's two rules are independent. Only
  // when neither matches is the kind 'none'.
  const unknownSkuKnownName = await asOrg(ctx.app, orgId, (c) => matchMention(c, orgId, { parsedName: "Red Tee", parsedSku: "NOPE-999" }));
  assert.equal(unknownSkuKnownName.matchKind, "name");
  const unknownBoth = await asOrg(ctx.app, orgId, (c) => matchMention(c, orgId, { parsedName: "No Such Product", parsedSku: "NOPE-999" }));
  assert.equal(unknownBoth.matchKind, "none");
  const empty = await asOrg(ctx.app, orgId, (c) => matchMention(c, orgId, { parsedName: null, parsedSku: null }));
  assert.equal(empty.matchKind, "none");
});

test("telegram-monitor: unknown channel auto-creates a not_added row and is never monitored", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "tg-chan");
  const first = await asOrg(ctx.app, orgId, (c) => ingestChannelPost(c, orgId, {
    channelId: "-100111222333", channelTitle: "Launch Channel", messageId: 7, text: "Red Tee ₹1,299",
  }));
  assert.equal(first.monitored, false);
  assert.equal(first.reason, "telegram_channel_not_added");
  assert.equal(first.channel.status, "not_added");
  assert.equal(first.mention, null);
  assert.equal(await countRows("telegram_product_mentions", orgId), 0, "nothing was ingested from an unmonitored channel");

  // The owner adds the bot as admin, then marks the channel active.
  const activated = await asOrg(ctx.app, orgId, (c) => ensureMonitoredChannel(c, orgId, { channelId: "-100111222333", title: "Launch Channel", active: true }));
  assert.equal(activated.status, "active");
  assert.ok(activated.added_at, "activation stamps added_at");

  // Disabling stops monitoring again.
  const disabled = await asOrg(ctx.app, orgId, (c) => disableMonitoredChannel(c, orgId, activated.id));
  assert.equal(disabled.status, "disabled");
  const whileDisabled = await asOrg(ctx.app, orgId, (c) => ingestChannelPost(c, orgId, {
    channelId: "-100111222333", messageId: 8, text: "Red Tee",
  }));
  assert.equal(whileDisabled.monitored, false);
  assert.equal(whileDisabled.reason, "telegram_channel_disabled");
  assert.equal(await countRows("telegram_product_mentions", orgId), 0);
  const channels = await asOrg(ctx.app, orgId, (c) => listTelegramChannels(c, orgId));
  assert.equal(channels.length, 1);
});

test("telegram-monitor: active channel ingest matches, checks real stock, dedupes on message_id", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedOrg(orgId, "tg-ingest");
  const red = await seedProduct(orgId, store, brand, { slug: "red-tee", name: "Red Tee", sku: "RED-TEE-001", available: 5, reserved: 0 });
  const zero = await seedProduct(orgId, store, brand, { slug: "zero-tee", name: "Zero Tee", sku: "ZERO-TEE-001", available: 3, reserved: 3 });
  const untracked = await seedProduct(orgId, store, brand, { slug: "blue-mug", name: "Blue Mug", sku: "BLUE-MUG-001", available: null });
  await asOrg(ctx.app, orgId, (c) => ensureMonitoredChannel(c, orgId, { channelId: "-100999888777", title: "Launches", active: true }));

  // SKU line: matches the variant SKU, stock from real inventory.
  const skuPost = await asOrg(ctx.app, orgId, (c) => ingestChannelPost(c, orgId, {
    channelId: "-100999888777", messageId: 11, text: "RED-TEE-001 ₹1,299",
  }));
  assert.equal(skuPost.monitored, true);
  assert.equal(skuPost.mention.match_kind, "sku");
  assert.equal(skuPost.mention.matched_product_id, red.product.id);
  assert.equal(skuPost.mention.parsed_sku, "RED-TEE-001");
  assert.equal(skuPost.mention.parsed_price_minor, 129900);
  assert.equal(skuPost.mention.parsed_currency, "INR");
  assert.equal(skuPost.mention.stock_status, "in_stock");
  assert.equal(skuPost.mention.stock_source, "catalog_inventory");
  assert.ok(skuPost.mention.stock_checked_at, "stock was checked at ingest");

  // Re-delivery of the same message is a dedupe, never a second row.
  const redelivery = await asOrg(ctx.app, orgId, (c) => ingestChannelPost(c, orgId, {
    channelId: "-100999888777", messageId: 11, text: "RED-TEE-001 ₹1,299",
  }));
  assert.equal(redelivery.alreadySeen, true);
  assert.equal(redelivery.mention, null);
  assert.equal(await countRows("telegram_product_mentions", orgId), 1);

  // Short standalone line: exact name match, out of stock from real rows.
  const namePost = await asOrg(ctx.app, orgId, (c) => ingestChannelPost(c, orgId, {
    channelId: "-100999888777", messageId: 12, text: "Zero Tee",
  }));
  assert.equal(namePost.mention.match_kind, "name");
  assert.equal(namePost.mention.matched_product_id, zero.product.id);
  assert.equal(namePost.mention.stock_status, "out_of_stock");

  // Matched but untracked: unknown, never guessed.
  const untrackedPost = await asOrg(ctx.app, orgId, (c) => ingestChannelPost(c, orgId, {
    channelId: "-100999888777", messageId: 13, text: "Blue Mug",
  }));
  assert.equal(untrackedPost.mention.match_kind, "name");
  assert.equal(untrackedPost.mention.matched_product_id, untracked.product.id);
  assert.equal(untrackedPost.mention.stock_status, "unknown");
  assert.equal(untrackedPost.stock.reason, "stock_untracked");

  // Unknown product: no match, unknown stock — a lead, never a stock fact.
  const unknownPost = await asOrg(ctx.app, orgId, (c) => ingestChannelPost(c, orgId, {
    channelId: "-100999888777", messageId: 14, text: "Mystery Gadget ₹999",
  }));
  assert.equal(unknownPost.mention.match_kind, "none");
  assert.equal(unknownPost.mention.matched_product_id, null);
  assert.equal(unknownPost.mention.stock_status, "unknown");
  assert.equal(unknownPost.stock.reason, "stock_no_product");

  const mentions = await asOrg(ctx.app, orgId, (c) => listTelegramMentions(c, orgId, { limit: 50 }));
  assert.equal(mentions.length, 4);
});

test("telegram-monitor: import draft creates a DRAFT product on the chosen store — never active, never ordered", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedOrg(orgId, "tg-import");
  void brand;
  await asOrg(ctx.app, orgId, (c) => ensureMonitoredChannel(c, orgId, { channelId: "-100555444333", title: "Launches", active: true }));
  const posted = await asOrg(ctx.app, orgId, (c) => ingestChannelPost(c, orgId, {
    channelId: "-100555444333", messageId: 21, text: "NEW-SHOE-42 ₹2,499",
  }));
  assert.equal(posted.mention.match_kind, "none");
  const mentionId = posted.mention.id;

  const { product, variant, mention } = await asOrg(ctx.app, orgId, (c) => createImportDraft(c, orgId, { mentionId, storeId: store.id }));
  assert.equal(product.status, "draft", "the import is a draft, never auto-listed");
  assert.equal(product.store_id, store.id);
  assert.equal(product.name, "NEW-SHOE-42 ₹2,499");
  assert.ok(variant, "parsed SKU + price produce a variant from real parsed data");
  assert.equal(variant.sku, "NEW-SHOE-42");
  assert.equal(variant.price_minor, 249900);
  assert.equal(variant.currency, "INR");
  assert.equal(mention.matched_product_id, product.id, "the draft is linked to the mention");
  assert.equal(mention.match_kind, "none", "the kind still records that no match was found");

  // A name-only mention imports a draft product with no variant.
  const posted2 = await asOrg(ctx.app, orgId, (c) => ingestChannelPost(c, orgId, {
    channelId: "-100555444333", messageId: 22, text: "Handloom Scarf",
  }));
  const draft2 = await asOrg(ctx.app, orgId, (c) => createImportDraft(c, orgId, { mentionId: posted2.mention.id, storeId: store.id }));
  assert.equal(draft2.product.status, "draft");
  assert.equal(draft2.variant, null, "no parsed SKU/price means no invented variant");

  // Guards: unknown store, unknown mention.
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => createImportDraft(c, orgId, { mentionId, storeId: randomUUID() })),
    (err) => err.code === "telegram_store_not_found",
  );
  await assert.rejects(
    asOrg(ctx.app, orgId, (c) => createImportDraft(c, orgId, { mentionId: randomUUID(), storeId: store.id })),
    (err) => err.code === "telegram_mention_not_found",
  );
  // Two drafts from the same name get distinct slugs.
  const posted3 = await asOrg(ctx.app, orgId, (c) => ingestChannelPost(c, orgId, {
    channelId: "-100555444333", messageId: 23, text: "Handloom Scarf",
  }));
  const draft3 = await asOrg(ctx.app, orgId, (c) => createImportDraft(c, orgId, { mentionId: posted3.mention.id, storeId: store.id }));
  assert.notEqual(draft3.product.slug, draft2.product.slug);
});
