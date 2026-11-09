// Real-Postgres tests for the Wave 0067 (Builder B) live
// commerce engine: event lifecycle, provider refusal
// (BLOCKED_BY_PROVIDER), product pins, and the public
// shoppable feed.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_67b
import test from "node:test";
import assert from "node:assert/strict";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  createEvent,
  getEvent,
  goLive,
  endEvent,
  replayEvent,
  cancelEvent,
  pinProduct,
  unpinProduct,
  listEvents,
  listEventPins,
  getShoppableFeed,
} from "./live-commerce.mjs";

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

async function seedStore(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, `${slug}-org`, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { brand, store };
  });
}

async function seedProduct(orgId, storeId, brandId, slug, { price = 1999 } = {}) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [storeId, brandId, `${slug}-widget`, `${slug} Widget`],
    );
    let variant = null;
    if (price !== null) {
      ({ rows: [variant] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
        [product.id, `${slug}-SKU`, price],
      ));
    }
    return { product, variant };
  });
}

const WHEN = new Date(Date.now() + 3600e3).toISOString();

test("live commerce: migration 0067 tables exist and state total is 806", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(rows[0].n, 806);
  const { rows: tables } = await ctx.app.query(
    "SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ('live_events', 'live_event_pins') GROUP BY table_name",
  );
  assert.equal(tables.length, 2);
});

test("live commerce: create defaults to scheduled + provider none; external providers refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = "11111111-1111-4111-8111-111111111111";
  const { store } = await seedStore(orgId, "live-a");
  const event = await runAsOrg(orgId, (c) => createEvent(c, orgId, { storeId: store.id, title: "Launch live", scheduledAt: WHEN }));
  assert.equal(event.status, "scheduled");
  assert.equal(event.provider, "none");
  assert.equal(event.providerRef, null);
  for (const provider of ["meta", "tiktok", "instagram", "youtube"]) {
    await assert.rejects(
      runAsOrg(orgId, (c) => createEvent(c, orgId, { storeId: store.id, title: `Sync ${provider}`, scheduledAt: WHEN, provider })),
      (err) => err.code === "live_provider_not_verified",
    );
  }
  await assert.rejects(
    runAsOrg(orgId, (c) => createEvent(c, orgId, { storeId: store.id, title: "Ref", scheduledAt: WHEN, providerRef: "abc" })),
    (err) => err.code === "live_provider_ref_requires_provider",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createEvent(c, orgId, { storeId: store.id, title: "Bad date", scheduledAt: "not-a-date" })),
    (err) => err.code === "invalid_scheduled_at",
  );
});

test("live commerce: scheduled -> live -> ended -> replay; cancelled is terminal", { skip: !hasDb && skipReason }, async () => {
  const orgId = "22222222-2222-4222-8222-222222222222";
  const { store } = await seedStore(orgId, "live-b");
  const event = await runAsOrg(orgId, (c) => createEvent(c, orgId, { storeId: store.id, title: "Show", scheduledAt: WHEN }));
  await assert.rejects(
    runAsOrg(orgId, (c) => endEvent(c, orgId, event.id)),
    (err) => err.code === "invalid_transition",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => replayEvent(c, orgId, event.id)),
    (err) => err.code === "invalid_transition",
  );
  const live = await runAsOrg(orgId, (c) => goLive(c, orgId, event.id));
  assert.equal(live.status, "live");
  assert.notEqual(live.startedAt, null);
  assert.equal((await runAsOrg(orgId, (c) => goLive(c, orgId, event.id))).status, "live");
  const ended = await runAsOrg(orgId, (c) => endEvent(c, orgId, event.id));
  assert.equal(ended.status, "ended");
  assert.notEqual(ended.endedAt, null);
  await assert.rejects(
    runAsOrg(orgId, (c) => goLive(c, orgId, event.id)),
    (err) => err.code === "invalid_transition",
  );
  assert.equal((await runAsOrg(orgId, (c) => replayEvent(c, orgId, event.id))).status, "replay");
  const cancelled = await runAsOrg(orgId, (c) => createEvent(c, orgId, { storeId: store.id, title: "Cancelled show", scheduledAt: WHEN }));
  assert.equal((await runAsOrg(orgId, (c) => cancelEvent(c, orgId, cancelled.id))).status, "cancelled");
  await assert.rejects(
    runAsOrg(orgId, (c) => goLive(c, orgId, cancelled.id)),
    (err) => err.code === "invalid_transition",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => cancelEvent(c, orgId, event.id)),
    (err) => err.code === "invalid_transition",
  );
});

test("live commerce: pins only while scheduled/live, unique per product, ordered by position", { skip: !hasDb && skipReason }, async () => {
  const orgId = "33333333-3333-4333-8333-333333333333";
  const { brand, store } = await seedStore(orgId, "live-c");
  const a = await seedProduct(orgId, store.id, brand.id, "live-c-one", { price: 1500 });
  const b = await seedProduct(orgId, store.id, brand.id, "live-c-two", { price: 2500 });
  const otherStore = await seedStore("44444444-4444-4444-8444-444444444444", "live-c-other");
  const foreign = await seedProduct("44444444-4444-4444-8444-444444444444", otherStore.store.id, otherStore.brand.id, "live-c-foreign");
  const event = await runAsOrg(orgId, (c) => createEvent(c, orgId, { storeId: store.id, title: "Pin show", scheduledAt: WHEN }));
  const pinB = await runAsOrg(orgId, (c) => pinProduct(c, orgId, event.id, b.product.id, { position: 1 }));
  assert.equal(pinB.position, 1);
  await runAsOrg(orgId, (c) => pinProduct(c, orgId, event.id, a.product.id, { position: 0 }));
  await assert.rejects(
    runAsOrg(orgId, (c) => pinProduct(c, orgId, event.id, a.product.id)),
    (err) => err.code === "live_pin_duplicate",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => pinProduct(c, orgId, event.id, foreign.product.id)),
    (err) => err.code === "live_pin_product_not_found",
  );
  const pins = await runAsOrg(orgId, (c) => listEventPins(c, orgId, event.id));
  assert.deepEqual(pins.map((p) => p.productId), [a.product.id, b.product.id]);
  assert.deepEqual(pins.map((p) => p.priceMinor), [1500, 2500]);
  await runAsOrg(orgId, (c) => goLive(c, orgId, event.id));
  await runAsOrg(orgId, (c) => unpinProduct(c, orgId, event.id, b.product.id));
  assert.deepEqual((await runAsOrg(orgId, (c) => listEventPins(c, orgId, event.id))).map((p) => p.productId), [a.product.id]);
  await assert.rejects(
    runAsOrg(orgId, (c) => unpinProduct(c, orgId, event.id, b.product.id)),
    (err) => err.code === "live_pin_not_found",
  );
  await runAsOrg(orgId, (c) => endEvent(c, orgId, event.id));
  await assert.rejects(
    runAsOrg(orgId, (c) => pinProduct(c, orgId, event.id, b.product.id)),
    (err) => err.code === "live_event_not_pinnable",
  );
});

test("live commerce: shoppable feed shows scheduled/live/replay with pins, hides cancelled", { skip: !hasDb && skipReason }, async () => {
  const orgId = "55555555-5555-4555-8555-555555555555";
  const { brand, store } = await seedStore(orgId, "live-d");
  const priced = await seedProduct(orgId, store.id, brand.id, "live-d-priced", { price: 1999 });
  const priceless = await seedProduct(orgId, store.id, brand.id, "live-d-noprice", { price: null });
  const scheduled = await runAsOrg(orgId, (c) => createEvent(c, orgId, { storeId: store.id, title: "Soon", scheduledAt: WHEN }));
  const live = await runAsOrg(orgId, (c) => createEvent(c, orgId, { storeId: store.id, title: "Now", scheduledAt: WHEN }));
  const cancelled = await runAsOrg(orgId, (c) => createEvent(c, orgId, { storeId: store.id, title: "Off", scheduledAt: WHEN }));
  const replayed = await runAsOrg(orgId, (c) => createEvent(c, orgId, { storeId: store.id, title: "Again", scheduledAt: WHEN }));
  await runAsOrg(orgId, (c) => pinProduct(c, orgId, scheduled.id, priced.product.id));
  await runAsOrg(orgId, (c) => pinProduct(c, orgId, live.id, priceless.product.id));
  await runAsOrg(orgId, (c) => pinProduct(c, orgId, replayed.id, priced.product.id));
  await runAsOrg(orgId, (c) => goLive(c, orgId, live.id));
  await runAsOrg(orgId, (c) => cancelEvent(c, orgId, cancelled.id));
  await runAsOrg(orgId, (c) => goLive(c, orgId, replayed.id));
  await runAsOrg(orgId, (c) => endEvent(c, orgId, replayed.id));
  await runAsOrg(orgId, (c) => replayEvent(c, orgId, replayed.id));
  const feed = await runAsOrg(orgId, (c) => getShoppableFeed(c, orgId, store.id));
  assert.deepEqual(feed.map((e) => e.status), ["scheduled", "live", "replay"]);
  assert.equal(feed[0].pins[0].productName, "live-d-priced Widget");
  assert.equal(feed[0].pins[0].priceMinor, 1999);
  assert.equal(feed[1].pins[0].priceMinor, null);
  assert.equal(feed[1].priceUnknownReason, "a pinned product has no variant price");
  assert.equal((await runAsOrg(orgId, (c) => listEvents(c, orgId, store.id, { status: "cancelled" }))).length, 1);
  await assert.rejects(
    runAsOrg("66666666-6666-4666-8666-666666666666", (c) => getEvent(c, "66666666-6666-4666-8666-666666666666", scheduled.id)),
    (err) => err.code === "live_event_not_found",
  );
});
