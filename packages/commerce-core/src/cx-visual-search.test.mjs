// Real-Postgres tests for the Wave 0063 visual search engine.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_0063_visual npx node --test packages/commerce-core/src/cx-visual-search.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
//
// Test PNGs are generated IN this file (deflate raw RGB scanlines +
// PNG chunk framing) — no fixture file is needed. Candidate media
// fetches are stubbed with an injectable fetcher, so no test does
// any network I/O.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  decodePng,
  computeImageSignature,
  scoreSignatures,
  searchByImage,
  listVisualSearchQueries,
  clearVisualSearchCache,
  visualSearchCacheSize,
  VISUAL_SEARCH_METHOD,
  VISUAL_SEARCH_WEIGHTS,
} from "./cx-visual-search.mjs";

let ctx;
const orgA = randomUUID();
let storeA;
let brandA;

function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

// ---- minimal PNG writer (test-side only) ----

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "latin1"), data])), 8 + data.length);
  return out;
}

// pixelFn(x, y) -> [r, g, b] (colorType 2) or [r, g, b, a] (type 6)
// or [gray] (type 0). Scanlines use filter 0 (None).
function makePng(width, height, pixelFn, colorType = 2) {
  const channels = colorType === 2 ? 3 : colorType === 6 ? 4 : 1;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  const raw = Buffer.alloc((width * channels + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * channels + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const px = pixelFn(x, y);
      for (let c = 0; c < channels; c++) raw[rowStart + 1 + x * channels + c] = px[c];
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const solid = (r, g, b) => () => [r, g, b];
const redPng = () => makePng(16, 16, solid(255, 0, 0));
const bluePng = () => makePng(16, 16, solid(0, 0, 255));
const greenPng = () => makePng(16, 16, solid(0, 200, 0));

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  clearVisualSearchCache();
  await runAsOrg(orgA, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgA, "cx-visual-a", "cx-visual-a Org"]);
    const { rows: [brand] } = await c.query(
      "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
      [orgA, "cx-visual-a-brand", "cx-visual-a Brand"],
    );
    brandA = brand.id;
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgA, brand.id, "cx-visual-a-store", "cx-visual-a Store"],
    );
    storeA = store.id;
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function seedProductWithMedia(slug, mediaUrls) {
  return runAsOrg(orgA, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [storeA, brandA, `${slug}-product`, `${slug} Product`],
    );
    for (let i = 0; i < mediaUrls.length; i++) {
      await c.query(
        "INSERT INTO product_media (org_id, product_id, source_url, media_type, is_primary, position) VALUES ($1, $2, $3, 'image', $4, $5)",
        [orgA, product.id, mediaUrls[i], i === 0, i],
      );
    }
    return product.id;
  });
}

async function eventCount() {
  return runAsOrg(orgA, async (c) => {
    const { rows: [row] } = await c.query(
      "SELECT count(*)::int AS n FROM analytics_facts WHERE org_id = $1 AND event_type = 'visual_search_submitted'",
      [orgA],
    );
    return row.n;
  });
}

async function queryRow(queryId) {
  return runAsOrg(orgA, async (c) => {
    const { rows: [row] } = await c.query(
      `SELECT id, org_id AS "orgId", store_id AS "storeId", color_histogram AS "colorHistogram",
              phash, top_matches AS "topMatches", result_count AS "resultCount"
         FROM visual_search_queries WHERE id = $1`,
      [queryId],
    );
    return row;
  });
}

test("PNG decoder: RGB, RGBA and grayscale pixels decode to the right values", { skip: !hasDb && skipReason }, () => {
  const rgb = decodePng(makePng(2, 1, (x) => (x === 0 ? [255, 0, 0] : [0, 0, 255]), 2));
  assert.equal(rgb.width, 2);
  assert.equal(rgb.height, 1);
  assert.deepEqual([...rgb.data.subarray(0, 4)], [255, 0, 0, 255]);
  assert.deepEqual([...rgb.data.subarray(4, 8)], [0, 0, 255, 255]);
  const rgba = decodePng(makePng(1, 1, () => [10, 20, 30, 40], 6));
  assert.deepEqual([...rgba.data], [10, 20, 30, 40]);
  const gray = decodePng(makePng(1, 1, () => [128], 0));
  assert.deepEqual([...gray.data], [128, 128, 128, 255]);
});

test("solid-red signature: histogram is a single bucket summing to 1, phash is 16 hex chars", { skip: !hasDb && skipReason }, () => {
  const sig = computeImageSignature(redPng());
  assert.deepEqual(sig.colorHistogram, { "3-0-0": 1 });
  assert.match(sig.phash, /^[0-9a-f]{16}$/);
  const total = Object.values(sig.colorHistogram).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - 1) < 1e-9, "histogram is normalised");
});

test("solid-red vs solid-red scores ~1.0; red vs blue scores low", { skip: !hasDb && skipReason }, () => {
  const red = computeImageSignature(redPng());
  const red2 = computeImageSignature(redPng());
  const blue = computeImageSignature(bluePng());
  const same = scoreSignatures(red, red2);
  assert.ok(same.score > 0.99, `identical red scores ${same.score}, expected ~1.0`);
  assert.equal(same.breakdown.histogram, 1);
  assert.equal(same.breakdown.ahash, 1);
  const diff = scoreSignatures(red, blue);
  // Histogram intersection is 0; aHash degenerates on uniform
  // images (both hash to all-zero), so the score is exactly the
  // aHash weight — low, and documented in the module.
  assert.ok(diff.score < 0.5, `red vs blue scores ${diff.score}, expected < 0.5`);
  assert.equal(diff.breakdown.histogram, 0);
  assert.equal(diff.score, VISUAL_SEARCH_WEIGHTS.ahash);
});

test("identical image matches itself top with score ~1.0", { skip: !hasDb && skipReason }, async () => {
  const redId = await seedProductWithMedia("vs-red", ["https://cdn.example.test/vs-red.png"]);
  const blueId = await seedProductWithMedia("vs-blue", ["https://cdn.example.test/vs-blue.png"]);
  const fetchImage = async (url) => {
    if (url.endsWith("vs-red.png")) return redPng();
    if (url.endsWith("vs-blue.png")) return bluePng();
    throw new Error(`unexpected url ${url}`);
  };
  const out = await runAsOrg(orgA, (c) => searchByImage(c, orgA, storeA, redPng(), { fetchImage }));
  assert.equal(out.results[0].product_id, redId);
  assert.ok(out.results[0].score > 0.99, `top score ${out.results[0].score}`);
  assert.equal(out.results[0].method, VISUAL_SEARCH_METHOD);
  assert.deepEqual(Object.keys(out.results[0].breakdown).sort(), ["ahash", "histogram"]);
  assert.equal(out.results[1].product_id, blueId);
  assert.ok(out.results[1].score < out.results[0].score);
  assert.equal(out.skipped, 0);
  assert.equal(out.candidates, 2);
  assert.ok(out.queryId);
});

test("JPEG bytes are refused with visual_search_unsupported_format", { skip: !hasDb && skipReason }, async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  await assert.rejects(
    runAsOrg(orgA, (c) => searchByImage(c, orgA, storeA, jpeg, {})),
    (err) => err.code === "visual_search_unsupported_format",
  );
  await assert.rejects(
    async () => computeImageSignature(jpeg),
    (err) => err.code === "visual_search_unsupported_format",
  );
});

test("garbage buffer is refused, oversized buffer is refused with a named code", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    async () => computeImageSignature(Buffer.from("not an image at all")),
    (err) => err.code === "visual_search_unsupported_format",
  );
  await assert.rejects(
    async () => computeImageSignature(Buffer.alloc(10 * 1024 * 1024 + 1)),
    (err) => err.code === "visual_search_too_large",
  );
  const truncated = redPng().subarray(0, 20);
  await assert.rejects(
    async () => computeImageSignature(truncated),
    (err) => err.code === "visual_search_invalid_image",
  );
});

test("a query with no decodable media returns empty results and counts the skip", { skip: !hasDb && skipReason }, async () => {
  clearVisualSearchCache();
  const brokenId = await seedProductWithMedia("vs-broken", ["https://cdn.example.test/vs-broken.png"]);
  assert.ok(brokenId);
  const fetchImage = async () => {
    throw new Error("fetch failed: 404");
  };
  const out = await runAsOrg(orgA, (c) => searchByImage(c, orgA, storeA, greenPng(), { fetchImage }));
  // The red/blue products from the earlier test are also candidates
  // here, and their fetches fail too — every candidate is skipped,
  // none is zero-filled or invented.
  assert.deepEqual(out.results, []);
  assert.ok(out.skipped >= 1, `skipped ${out.skipped}`);
  assert.equal(out.candidates, out.skipped);
});

test("the query row is recorded with the right shape and the analytics event is recorded", { skip: !hasDb && skipReason }, async () => {
  const before = await eventCount();
  const fetchImage = async (url) => (url.endsWith("vs-red.png") ? redPng() : bluePng());
  const out = await runAsOrg(orgA, (c) => searchByImage(c, orgA, storeA, redPng(), { fetchImage, limit: 5 }));
  const row = await queryRow(out.queryId);
  assert.ok(row, "query row exists");
  assert.equal(row.orgId, orgA);
  assert.equal(row.storeId, storeA);
  assert.deepEqual(row.colorHistogram, { "3-0-0": 1 });
  assert.match(row.phash, /^[0-9a-f]{16}$/);
  assert.equal(row.resultCount, out.results.length);
  assert.equal(row.topMatches.length, out.results.length);
  for (const match of row.topMatches) {
    assert.equal(match.method, VISUAL_SEARCH_METHOD);
    assert.equal(typeof match.score, "number");
    assert.ok(match.score >= 0 && match.score <= 1);
    assert.ok(typeof match.product_id === "string");
  }
  assert.equal(await eventCount(), before + 1, "one visual_search_submitted event recorded");
  const listed = await runAsOrg(orgA, (c) => listVisualSearchQueries(c, orgA, storeA, { limit: 5 }));
  assert.ok(listed.some((r) => r.id === out.queryId), "listVisualSearchQueries returns the query");
});

test("candidate signatures are cached in-process only (no pixels persisted)", { skip: !hasDb && skipReason }, async () => {
  clearVisualSearchCache();
  assert.equal(visualSearchCacheSize(), 0);
  const fetchImage = async (url) => (url.endsWith("vs-red.png") ? redPng() : bluePng());
  await runAsOrg(orgA, (c) => searchByImage(c, orgA, storeA, redPng(), { fetchImage }));
  assert.ok(visualSearchCacheSize() >= 1, "at least one candidate signature cached");
  clearVisualSearchCache();
  assert.equal(visualSearchCacheSize(), 0);
});

test("invalid options fail Zod validation with the option path", { skip: !hasDb && skipReason }, async () => {
  await assert.rejects(
    runAsOrg(orgA, (c) => searchByImage(c, orgA, storeA, redPng(), { limit: 0 })),
    (err) => {
      assert.deepEqual(err.issues[0].path, ["limit"]);
      return true;
    },
  );
});
